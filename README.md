# scrap-quilt — Scrapcraft's quilt backend

**Worker:** https://scrap-quilt.casey-digennaro.workers.dev
The whole Scrapcraft game state as a live **quilt sheet**: cells that talk to each other, a DAW-style history tape, ghost racers, Spark the explainer, and the hardware flash log — all on one Cloudflare Worker (Durable Object + D1 + KV + Workers AI).

Pattern lineage: **mist-quilt** (GameRoom DO: live ticks, tape, `/predict`, pincher `/chat`) + **fleet-static-host** (D1-backed quilt content, safe-arithmetic shim for Workers' eval restriction — vendored and extended in `src/sheet.ts`).

## The Yard Sheet

55 cells in 7 groups. Input cells are written by the game; **formula cells** are computed server-side on every tick by the quilt cascade (no `eval`/`new Function` — pure recursive-descent parser + native fns).

| Group | Cells |
|---|---|
| 👷 player | `x`, `z`, `biome`, `scrap`, `inventoryCount` |
| 🤖 robot | `x`, `z`, `heading`, `batteryV`, `dutyL`, `dutyR`, `drivePower`, `turnPower`, sensors (`ultrasonic`, `ir`, `encoder`), `gripper` |
| 🧩 program | `currentTile`, `ip`, `length`, `loopDepth`, `tilesRun`, `state` |
| 🏁 race | `lap`, `splitMs`, `bestLapMs`, `position` |
| 🔧 build | `partsCount`, `chassisIntegrity`, `maxIntegrity`, `motorTier` |
| ✨ spark | `lastQuestion`, `cacheHit`, `lastTookMs`, `hits`, `misses` |
| ⚡ flash | `hexHash`, `board`, `size`, `at`, `count` |

### Real formulas (computed every tick, server-side)

| Cell | Formula | Notes |
|---|---|---|
| `robot.motorL.volts` | `batteryV × dutyL` | real motor math: terminal voltage = battery × PWM duty |
| `robot.motorR.volts` | `batteryV × dutyR` | same, right side |
| `robot.power.draw` | `abs(dutyL) + abs(dutyR)` | normalized draw, 0–2 |
| `robot.battery.pct` | `batteryV / 8.4 × 100` | 2S LiPo gauge |
| `robot.speed` | `drivePower × 3.0` | **DRIVE_SPEED from the game's `kinematics.js`** |
| `robot.turnRate` | `turnPower × 180` | **TURN_RATE from the game's `kinematics.js`** |
| `robot.distTraveled` | `encoder / 20` | odometry from encoder ticks (20 ticks/block) |
| `robot.sensor.sonarNorm` | `ultrasonic / 6.0` | SONAR_RANGE normalization |
| `robot.think` | sonar < 1.5 → `avoid`; ir > 0.6 → `follow`; else `cruise` | the logic cell — **sensor → logic arrow** |
| `program.progressPct` | `ip / max(length,1) × 100` | |
| `race.lapFrac` | `atan2(z − cz, x − cx) / 2π` | position around the oval — **position → lap arrow** |
| `race.onLine` | `lapFrac < 0.08 && speed > 0` | lap-counter gate |
| `build.integrityPct` | `chassisIntegrity / max(maxIntegrity,1) × 100` | |
| `spark.cacheHitRate` | `hits / max(hits+misses,1) × 100` | pincher doctrine, visible |

**Lap detection is real:** the DO watches `race.lapFrac` (computed from posted `robot.x`/`robot.z`); when it wraps 0.9+ → <0.1 while moving, the yard itself increments `race.lap`, stamps `race.splitMs`, and updates `race.bestLapMs` (broadcast as `lapEvents`).

**Dependency arrows:** `GET /` returns `edges` (dep → dependent) — the overlay renders sensor→logic→motor flows that light up as the program runs. Key chains:
`ultrasonic, ir → robot.think` · `batteryV, dutyL/R → motorL/R.volts → power.draw` · `drivePower → speed` · `encoder → distTraveled` · `x, z → lapFrac → onLine` · `batteryV → battery.pct`.

## Endpoint contract (all CORS `*`)

### POST /tick — game → sheet (≤ 2/sec)
```json
{ "cells": { "robot.x": 29.8, "robot.batteryV": 7.9, "robot.dutyL": 0.8, "program.currentTile": "drive" } }
```
→ `{ ok, t, tickCount, lapEvents, cells: { id: { v, t, ch } } }` — `ch` = changed this tick (drives the amber flash). Formula cells included, computed server-side. Broadcast to all WS subscribers as `{"type":"tick",...}`. Changed cells append to the D1 tape (`history`, authors: `game`/`yard`/`flash`).

### GET /state
Full snapshot `{ sheetId, t, tickCount, cells }`. `GET /` returns `layout` (cell metadata + `feeds`) and `edges` for rendering.

### GET /ws — WebSocket (Durable Object `YardRoom`)
On connect: `{"type":"snapshot", t, cells}`. Then every tick as `{"type":"tick", t, cells, events}` and flashes as `{"type":"flash", ...}`. Client may send `{"type":"ping"}` → `pong`.

### GET /history?cells=a,b&limit=120
Aligned, forward-filled tape: `{ t: [...], series: { cell: [v,...] } }` (oldest→newest). Default cells = all live cells.

### GET /dashboard?cells=&limit=60
Sparkline shape: `{ series: { cell: [{t, v}] } }`.

### POST /predict — ghost racers
```json
{ "ticks": 20 }   // 5–60, each tick = 500 ms
```
→ `{ base_t, dt_ms, ghosts: [{ tick, dt_ms, lapCrossings, cells }] }`
Forward-sim with the **game's exact kinematics** (rotation first, then translation along heading; DRIVE_SPEED 3.0, TURN_RATE 180), plus battery sag (brownout below 6.0 V slows the ghost), encoder accumulation, and lapFrac crossing detection. Verified: ghost positions match `VirtualRobot.tick()` step-for-step (1.2 blocks per tick at drive 0.8).

### POST /chat — Spark, the explainer (pincher-cached)
```json
{ "question": "why is my motor voltage lower than my battery?" }
```
→ `{ answer, cached, model, took_ms, hash }`
Cache key = SHA-256(question + quantized live-sheet digest) → same question in a similar state answers instantly (verified: miss 3.7 s → hit 9 ms). Answers cite live cells by id (`robot.motorL.volts`…) so the UI can draw sparkline chips. Ledger: `GET /chat/stats`.
**AI seam:** `chat.ts → runModel()` is the single model entry point. When the scrap-spark lane ships its own explainer, swap that one function for a fetch; the cell-context injection (live sheet + tape into the prompt) lives here and stays.

### POST /flash-log — the hardware bridge becomes part of the sheet
```json
{ "hexHash": "a3f8c91d77e0b2", "board": "uno", "size": 9832, "source": "webserial" }
```
→ flash lands as quilt cells (`flash.hexHash`, `flash.board`, `flash.size`, `flash.at`, `flash.count`), broadcasts `{"type":"flash"}`, and writes one durable row to the `flash_log` tape (the tapestry record). `GET /flash-log` → last 50 flashes + cells. Post this from the WebSerial flash pipeline (Milestone 2 lane).

### GET /health
`{ ok: true, service: "scrap-quilt" }`

## How the game connects (Scrapcraft → scrap-quilt)

1. One config point: `QUILT_URL = https://scrap-quilt.casey-digennaro.workers.dev`, `TICK_MS = 500`.
2. Each game tick (2 Hz), POST `/tick` with whatever changed (see cell list above — mirror `VirtualRobot` pose/actuators, `TileVM` program state, race state, build state).
3. Overlay opens `/ws`, renders cells from the `snapshot`, flashes `ch` cells on `tick`, draws `edges` arrows (light up the sensor→logic→motor chain while the program runs).
4. DAW tab: `/history`; ghosts: `/predict` (refresh ~5 s while visible); Spark panel: `/chat`; flash events: `/flash-log` from the WebSerial bridge.

## Architecture

- `src/sheet.ts` — cell inventory, groups, edges, **safeEvalArithmetic** (vendored from fleet-static-host/quilt-cloudflare, extended: unary ±, whitelisted fns, comparisons, ternary), native fns for string/geometry cells. Kinematics constants mirror `Scrapcraft/src/maker/kinematics.js`.
- `src/room.ts` — `YardRoom` Durable Object (mist-quilt's GameRoom pattern): ticks → cascade → tape (in-memory 480 + DO storage snapshot) → D1 checkpoint every ~5 s → WS broadcast; **server-side lap detection**; flash-log.
- `src/predict.ts` — ghost forward-sim (real kinematics + battery sag + brownout).
- `src/chat.ts` — Spark pincher-cached explainer (KV 6 h TTL + D1 ledger), `runModel()` seam.
- D1 `scrap-quilt-db`: `cells`, `history` (the tape), `sheet_meta`, `flash_log`, `chat_ledger`.

## Ops

```bash
npm run deploy     # wrangler deploy
npm run typecheck
npx wrangler d1 execute scrap-quilt-db --remote --command "SELECT * FROM history ORDER BY t DESC LIMIT 5"
```

## The Arsenal (quilt ecosystem ports) — docs/ARSENAL.md

Four enhancement patterns ported from the quilt spearhead (read + port, never modified):

- **POST /reflex** `{sensorSnapshot}` → `{reflex, action, ms}` — robot reflexes as vector-matched reflex cells (quilt-pincher: obstacle-dodge, line-follow, brownout-guard, stall-detect). Sub-50ms, no LLM per tick. `GET /reflexes` → reflex DB + the `.nail` ESP32 bundle (`GET /reflexes/esp32`) with the documented flash path (quilt-pincher platform bridge → quilt-esp32 no_std runtime → WebSerial → `/flash-log`).
- **POST /ask** — same contract as `/chat`, with the quilt-ai router lane visible: cheap lane (deepseek-v4-flash) for casual, strong lane (glm-5.2) for code help. `/chat` routes underneath too — contract unchanged. `GET /ask/routes`.
- **POST /lore** `{question}` → grounded answer over scrapcraft-world's worldbible **with [file.md:lines] citations** (quilt-rag cell pattern: chunk→embed(bge-small-en-v1.5)→vector cell→retrieve→generate). `GET /lore/index` → corpus stats.
- **POST /ghost/evolve** `{generations:N}` → evolution report (quilt-evolve loop at ghost-racer scope): D1-tape-seeded racing-program genomes, judge = lapMs + crashes, winners replace the ghost pool (`GET /ghost/pool`).

Tests: `npm test` (19 tests: reflex latency & correctness, router lanes, chunker citations, evolve determinism & improvement).
