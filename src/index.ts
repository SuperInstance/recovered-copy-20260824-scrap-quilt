// scrap-quilt — Scrapcraft's quilt backend on Workers.
// The whole game as a live sheet of cells: D1 (cells + history tape + flash
// log + chat ledger), Durable Object YardRoom for live ticks over WebSocket,
// pincher-cached /chat (Spark), /predict ghost states with real kinematics.
// See README.md for the full endpoint contract.

import { cellMeta, groups, FEEDS, EDGES } from './sheet';
import { YardRoom, type Env as RoomEnv } from './room';
import { handleSparkChat, CHAT_MODEL, type ChatEnv } from './chat';

export interface Env extends RoomEnv, ChatEnv {
  ROOM: DurableObjectNamespace<YardRoom>;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const room = () => env.ROOM.get(env.ROOM.idFromName('yard'));

    try {
      // ---- game → sheet (DO passthroughs) -------------------------------
      if (url.pathname === '/tick' && request.method === 'POST') return room().fetch(request);
      if (url.pathname === '/flash-log') return room().fetch(request);

      // ---- live views ----------------------------------------------------
      if (url.pathname === '/state' && request.method === 'GET') return room().fetch(request);
      if (url.pathname === '/history' && request.method === 'GET') return room().fetch(request);
      if (url.pathname === '/ws') return room().fetch(request);
      if (url.pathname === '/predict' && request.method === 'POST') return room().fetch(request);

      if (url.pathname === '/dashboard' && request.method === 'GET') {
        const cells = url.searchParams.get('cells') ?? '';
        const limit = url.searchParams.get('limit') ?? '60';
        const target = new URL(request.url);
        target.pathname = '/history';
        target.searchParams.set('cells', cells);
        target.searchParams.set('limit', limit);
        const res = await room().fetch(new Request(target.toString()));
        const data = await res.json<{ t: number[]; series: Record<string, unknown[]> }>();
        const ts = data.t ?? [];
        const series: Record<string, Array<{ t: number; v: unknown }>> = {};
        for (const [id, vals] of Object.entries(data.series ?? {})) {
          series[id] = (vals ?? []).map((v, i) => ({ t: ts[i], v })).filter(p => p.v !== null && p.v !== undefined);
        }
        return json({ series });
      }

      // ---- Spark, the explainer, through THIS worker ----------------------
      // (AI seam lives in chat.ts → runModel(); delegate to scrap-spark there
      // when that lane ships. The cell-context injection is here to stay.)
      if (url.pathname === '/chat' && request.method === 'POST') {
        let body: { question?: string };
        try { body = await request.json(); } catch { return json({ error: 'invalid json body' }, 400); }
        const question = String(body.question ?? '').trim();
        if (!question) return json({ error: 'question is required' }, 400);
        if (question.length > 400) return json({ error: 'question too long (max 400 chars)' }, 400);

        const stateUrl = new URL(request.url); stateUrl.pathname = '/state';
        const histUrl = new URL(request.url); histUrl.pathname = '/history';
        histUrl.searchParams.set('limit', '12');
        const [stateRes, histRes] = await Promise.all([
          room().fetch(new Request(stateUrl.toString())),
          room().fetch(new Request(histUrl.toString())),
        ]);
        const sheetState = await stateRes.json<{ t: number; cells: Record<string, { v: unknown }> }>();
        const history = await histRes.json<{ t: number[]; series: Record<string, unknown[]> }>();

        const result = await handleSparkChat(env, question, sheetState, history);

        // fold spark.* cell updates back through the cascade + broadcast
        const hits = Number(sheetState.cells?.['spark.hits']?.v ?? 0) || 0;
        const misses = Number(sheetState.cells?.['spark.misses']?.v ?? 0) || 0;
        const tickUrl = new URL(request.url); tickUrl.pathname = '/tick';
        await room().fetch(new Request(tickUrl.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cells: {
              ...result.cells,
              'spark.hits': result.cached ? hits + 1 : hits,
              'spark.misses': result.cached ? misses : misses + 1,
            },
          }),
        })).catch(() => {});

        return json(result);
      }

      if (url.pathname === '/chat/stats' && request.method === 'GET') {
        const res = await env.DB.prepare(
          'SELECT COUNT(*) AS entries, SUM(hits) AS hits FROM chat_ledger',
        ).first();
        const recent = await env.DB.prepare(
          'SELECT substr(question,1,80) AS question, substr(answer,1,120) AS answer, hits, model, created_at FROM chat_ledger ORDER BY created_at DESC LIMIT 10',
        ).all();
        return json({ doctrine: 'model-call heavy at first, then more and more canned responses', totals: res, recent: recent.results });
      }

      // ---- meta ------------------------------------------------------------
      if (url.pathname === '/health') return json({ ok: true, service: 'scrap-quilt' });

      if ((url.pathname === '/' || url.pathname === '') && request.method === 'GET') {
        return json({
          service: 'scrap-quilt',
          tagline: 'the yard IS the sheet — Scrapcraft\'s whole game state as live quilt cells',
          sheet: 'scrap',
          layout: cellMeta().map(c => ({ ...c, feeds: FEEDS[c.id] ?? [] })),
          groups: groups(),
          edges: EDGES,
          chat_model: CHAT_MODEL,
          endpoints: {
            'POST /tick': 'game → sheet: {cells:{id:value}} (≤2/sec) → cascade + WS broadcast + tape',
            'GET /state': 'full live snapshot',
            'GET /ws': 'WebSocket: snapshot on join, then tick deltas',
            'GET /history?cells=&limit=': 'aligned tape (DAW + sparklines)',
            'GET /dashboard?cells=&limit=': 'sparkline series',
            'POST /predict': '{ticks:5..60} → ghost states (real-kinematics forward sim)',
            'POST /chat': '{question} → Spark, pincher-cached (cached flag)',
            'GET /chat/stats': 'pincher ledger',
            'POST /flash-log': '{hexHash,board,size,source} — real-board flash becomes quilt cells',
            'GET /flash-log': 'the tapestry record — last 50 flashes',
          },
        });
      }

      return json({ error: 'not found', path: url.pathname }, 404);
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  },
};

export { YardRoom };
