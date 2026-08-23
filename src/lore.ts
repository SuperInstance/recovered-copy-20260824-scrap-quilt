// scrap-quilt — src/lore.ts
// /lore — RAG over the world bible, ported from quilt-rag's cell pattern:
// loader → chunker → embedder → vector-store → retriever → generator.
// Chunks keep (file, startLine, endLine) so answers CITE the yard's own
// history with file + line. Embeddings: Workers AI bge-small-en-v1.5
// (384-d, free tier). Vector index cached in KV; rebuilt from the bundled
// corpus when missing.

import { CORPUS, type CorpusFile } from './corpus';

export const EMBED_MODEL = '@cf/baai/bge-small-en-v1.5';

export interface LoreChunk {
  id: string;            // "yard-bible.md#3"
  file: string;
  startLine: number;     // 1-based, inclusive
  endLine: number;       // inclusive
  text: string;
  vec?: number[];
}

export interface Citation {
  file: string;
  lines: string;         // "12-18"
  score: number;
  excerpt: string;
}

// ── loader + chunker (quilt-rag ParagraphChunker, line-tracked) ─────────────

export function chunkCorpus(files: CorpusFile[] = CORPUS): LoreChunk[] {
  const chunks: LoreChunk[] = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    let buf: string[] = [];
    let start = 1;
    const flush = (end: number) => {
      const text = buf.join('\n').trim();
      if (text.length > 20) {
        chunks.push({ id: `${f.path}#${chunks.filter(c => c.file === f.path).length}`, file: f.path, startLine: start, endLine: end, text });
      }
      buf = [];
    };
    for (let i = 0; i < lines.length; i++) {
      if (buf.length === 0) start = i + 1;
      buf.push(lines[i]!);
      // paragraph break OR ~40 lines OR heading starts a new section
      const nextIsHeading = lines[i + 1]?.startsWith('#');
      if ((lines[i]!.trim() === '' && buf.length >= 4) || buf.length >= 40 || (nextIsHeading && buf.length >= 6)) {
        flush(i + 1);
      }
    }
    flush(lines.length);
  }
  return chunks;
}

// ── embedder (Workers AI) ────────────────────────────────────────────────────

export async function embedBatch(ai: Ai, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 25) {
    const res: any = await ai.run(EMBED_MODEL as never, { text: texts.slice(i, i + 25) });
    const data = res?.data ?? res?.result?.data ?? res;
    if (!Array.isArray(data)) throw new Error(`embed failed: keys=[${Object.keys(res ?? {}).join(',')}]`);
    for (const d of data) out.push((d as number[]));
  }
  return out;
}

// ── vector store + retriever (quilt-rag MemoryVectorStore + CosineRetriever) ─

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / ((Math.sqrt(na) * Math.sqrt(nb)) || 1);
}

export async function getIndexedChunks(kv: KVNamespace, ai: Ai): Promise<LoreChunk[]> {
  const cached = await kv.get<{ chunks: LoreChunk[] }>('lore:index', 'json');
  if (cached?.chunks?.length && cached.chunks[0]?.vec) return cached.chunks;
  const chunks = chunkCorpus();
  const vecs = await embedBatch(ai, chunks.map(c => c.text.slice(0, 900)));
  chunks.forEach((c, i) => { c.vec = vecs[i]; });
  await kv.put('lore:index', JSON.stringify({ chunks, builtAt: Date.now() }));
  return chunks;
}

export function retrieve(queryVec: number[], chunks: LoreChunk[], k = 4): LoreChunk[] {
  return chunks
    .filter(c => c.vec)
    .map(c => ({ c, s: cosine(queryVec, c.vec!) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map(x => x.c);
}

// ── generator (grounded, cited) ──────────────────────────────────────────────

export function loreSystemPrompt(): string {
  return [
    'You are Spark — the scrapyard mentor of BRIGHTWORKS YARD, the world of Scrapcraft.',
    'Answer ONLY from the CONTEXT passages. Cite each claim inline as [file.md:Lstart-Lend].',
    'If the context does not answer it, say what the yard DOES say and admit the gap.',
    'Warm, concrete, 3-6 sentences. Audience: curious middle schoolers. No JSON talk.',
  ].join(' ');
}

export function buildLorePrompt(question: string, hits: LoreChunk[]): string {
  const ctx = hits.map((h, i) =>
    `--- PASSAGE ${i + 1} [${h.file}:${h.startLine}-${h.endLine}] ---\n${h.text}`).join('\n\n');
  return `CONTEXT (the yard bible — file:lines given):\n${ctx}\n\nQUESTION: ${question}\n\nAnswer as Spark, citing [file:lines] inline:`;
}

export function citationsFor(hits: LoreChunk[], queryVec: number[]): Citation[] {
  return hits.map(h => ({
    file: h.file,
    lines: `${h.startLine}-${h.endLine}`,
    score: +(h.vec ? cosine(queryVec, h.vec) : 0).toFixed(3),
    excerpt: h.text.split('\n').find(l => l.trim())?.slice(0, 120) ?? '',
  }));
}

/** Extract the [file:lines] citations the model actually used. */
export function parseCitations(answer: string): Array<{ file: string; lines: string }> {
  const out: Array<{ file: string; lines: string }> = [];
  const re = /\[([^\]:\s]+\.md):(\d+)-(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(answer))) out.push({ file: m[1]!, lines: `${m[2]}-${m[3]}` });
  return out;
}
