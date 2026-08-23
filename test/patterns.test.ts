// router + lore + evolve tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeQuestion, MODELS } from '../src/router';
import { chunkCorpus, retrieve, parseCitations, type LoreChunk } from '../src/lore';
import { evolve, runLap, randomGenome, rng } from '../src/evolve';

// ── router (quilt-ai) ────────────────────────────────────────────────────────
test('router: casual → cheap lane', () => {
  const r = routeQuestion('hi spark! who are you?');
  assert.equal(r.route, 'cheap');
  assert.equal(r.model, MODELS.cheap);
});

test('router: code help → strong lane', () => {
  const r = routeQuestion('why does my tile program loop forever when I flash the hex?');
  assert.equal(r.route, 'strong');
  assert.ok(r.because.some(b => b.startsWith('code signal') || b.includes('reasoning')));
});

test('router: code-shaped input → strong', () => {
  assert.equal(routeQuestion('what does drive(0.8) do in my program?').route, 'strong');
});

// ── lore (quilt-rag) ────────────────────────────────────────────────────────
test('chunker keeps file + line ranges', () => {
  const chunks = chunkCorpus();
  assert.ok(chunks.length > 20, `got ${chunks.length} chunks`);
  for (const c of chunks) {
    assert.ok(c.file.endsWith('.md'));
    assert.ok(c.startLine >= 1 && c.endLine >= c.startLine);
    assert.ok(c.text.length > 20);
  }
  const yard = chunks.find(c => c.file.includes('yard-bible'));
  assert.ok(yard, 'yard-bible.md chunked');
});

test('retriever ranks by cosine (synthetic vectors)', () => {
  const mk = (id: string, vec: number[]): LoreChunk =>
    ({ id, file: 'x.md', startLine: 1, endLine: 2, text: id, vec });
  const chunks = [mk('a', [1, 0]), mk('b', [0, 1]), mk('c', [0.9, 0.1])];
  const hits = retrieve([1, 0], chunks as LoreChunk[], 2);
  assert.equal(hits[0]!.id, 'a');
  assert.ok(hits.length === 2);
});

test('citation parser extracts [file:lines]', () => {
  const ans = 'Mo is the ghost racer [characters/mo-the-ghost-racer.md:5-12] and the yard was founded on scrap [yard-bible.md:1-9].';
  const cites = parseCitations(ans);
  assert.equal(cites.length, 2);
  assert.equal(cites[0]!.file, 'characters/mo-the-ghost-racer.md');
  assert.equal(cites[1]!.lines, '1-9');
});

// ── evolve (quilt-evolve at ghost-racer scope) ───────────────────────────────
test('laps complete and are scored for well-seeded genomes', () => {
  let completed = 0;
  for (const s of [1, 2, 3, 5, 7, 9]) {
    const r = runLap(randomGenome(rng(s), 't'), s);
    assert.ok(r.lapMs > 0 && r.lapMs <= 600000);
    assert.ok(Number.isFinite(r.fitness));
    if (r.lapMs < 600000) completed++;
  }
  assert.ok(completed >= 2, `only ${completed}/6 genomes finished a lap`);
});

test('evolution is deterministic per seed', () => {
  const a = evolve(null, 3, 8, 42);
  const b = evolve(null, 3, 8, 42);
  assert.equal(a.finalPool[0]!.lapMs, b.finalPool[0]!.lapMs);
  assert.equal(a.seededFrom, 'synthetic');
});

test('3 generations: the ghost pool does not regress beyond noise', () => {
  const rep = evolve(null, 3, 8, 42);
  assert.equal(rep.generations.length, 3);
  const g1 = rep.generations[0]!.spread.lapMs;
  const g3 = rep.generations[2]!.spread.lapMs;
  assert.ok(g3 <= g1 * 1.05, `gen3 ${g3}ms vs gen1 ${g1}ms`);
});

test('evolution typically improves gen1 → gen3 over seeds', () => {
  let improved = 0;
  for (const seed of [1, 7, 42, 99, 123]) {
    const rep = evolve(null, 3, 8, seed);
    if (rep.generations[2]!.spread.lapMs <= rep.generations[0]!.spread.lapMs) improved++;
  }
  assert.ok(improved >= 3, `improved in ${improved}/5 seeds`);
});
