// scrap-quilt — src/evolve.ts
// /ghost/evolve — quilt-evolve's generator/judge self-improvement loop at
// ghost-racer scope. The D1 tape (past race runs) seeds a pool of racing
// programs (genomes). Each generation: every genome runs a simulated lap with
// the SAME kinematics as /predict (VirtualRobot semantics); the JUDGE scores
// lapMs + crashes; winners breed (mutate + crossover) and replace the pool.
// The midnight racer gets measurably better. No LLM — the judge is the track.

import { DRIVE_SPEED, TURN_RATE, TICK_MS } from './sheet';

export interface Genome {
  id: string;
  drivePower: number;      // 0.5..1 straight-line push
  cornerBrake: number;     // 0..0.7  how much to lift in corners
  steerGain: number;       // 0.5..4  proportional steering aggression
  lookahead: number;       // 0.1..1 rad — aim ahead on the oval
  crashRecover: number;    // 0.1..1  reverse authority after going off
  lineage: string[];       // ancestry trail
}

export interface RunResult {
  genome: Genome;
  lapMs: number;
  crashes: number;
  offTrackTicks: number;
  fitness: number;         // lower = better (lapMs + 5000/crash)
}

export interface Generation {
  gen: number;
  best: RunResult;
  median: number;          // median fitness
  meanLapMs: number;
  spread: { lapMs: number; crashes: number };  // best result of the gen
}

export interface EvolveReport {
  generations: Generation[];
  finalPool: RunResult[];   // sorted best-first
  improvedPct: number;      // gen1 best lapMs → final best lapMs
  seededFrom: string;       // 'd1-tape' | 'synthetic'
}

// ── deterministic RNG (mulberry32) so evolution is reproducible ─────────────
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomGenome(r: () => number, id: string): Genome {
  return {
    id,
    drivePower: 0.5 + r() * 0.5,
    cornerBrake: r() * 0.7,
    steerGain: 0.5 + r() * 3.5,
    lookahead: 0.1 + r() * 0.9,
    crashRecover: 0.1 + r() * 0.9,
    lineage: ['seed'],
  };
}

// ── the track: same oval as sheet.ts angleAroundTrack ───────────────────────
const R = 12;          // oval radius (blocks) — matches the yard's race oval
const TRACK_HALF_WIDTH = 2.0;
const DEG2RAD = Math.PI / 180;

/** Simulate one lap with VirtualRobot semantics (rotation-then-translation,
 *  battery sag, brownout knee at 6.0 V — same as /predict). */
export function runLap(g: Genome, seed = 42): RunResult {
  const r = rng(seed);
  const dt = TICK_MS / 1000;
  let x = R, z = 0;
  let headingDeg = 0;                 // tangent at (R,0) for CCW travel (θ increasing)
  let batteryV = 8.4;
  let crashes = 0, offTrackTicks = 0, recovering = 0;
  let prevTheta = 0, laps = 0;
  let passedFarSide = false;
  let ticks = 0;
  const MAX_TICKS = 1200;               // 10 min hard cap

  while (laps < 1 && ticks < MAX_TICKS) {
    ticks++;
    // where are we on the oval? (θ = track angle, CCW)
    const theta = Math.atan2(z, x);
    const rad = Math.hypot(x, z);
    const radialErr = rad - R;          // + = outside the line

    // tangent heading for CCW is −θ (deg). A positive heading offset steers
    // OUTWARD, so aim = tangent − lookahead·clamp(drift) pulls back to the line.
    const targetDeg = -theta / DEG2RAD - g.lookahead * 30 * Math.max(-2, Math.min(2, radialErr));
    const err = ((targetDeg - headingDeg + 540) % 360) - 180;   // wrap to −180..180

    let drive: number, turn: number;
    if (recovering > 0) {                // off the track: reverse + twist back
      recovering--;
      drive = -0.5 * g.crashRecover;
      turn = 0.8;
    } else {
      const cornering = Math.abs(err) > 20;
      drive = g.drivePower * (cornering ? 1 - g.cornerBrake : 1);
      turn = Math.max(-1, Math.min(1, g.steerGain * err / 60));
    }

    if (turn !== 0) headingDeg = ((headingDeg + turn * TURN_RATE * dt) % 360 + 360) % 360;
    const draw = Math.abs(drive) + Math.abs(turn) * 0.5;
    batteryV = Math.max(0, Math.min(8.4, batteryV - draw * 0.006 * dt * 10));
    const powerScale = batteryV > 6.0 ? 1 : batteryV / 6.0;
    const speed = drive * DRIVE_SPEED * powerScale;
    const heading = headingDeg * DEG2RAD;
    x += Math.sin(heading) * speed * dt;
    z += Math.cos(heading) * speed * dt;

    // off-track judge
    if (Math.abs(Math.hypot(x, z) - R) > TRACK_HALF_WIDTH) {
      offTrackTicks++;
      if (offTrackTicks % 12 === 1 && recovering === 0) { crashes++; recovering = 8; }
    }

    // lap crossing: θ passes 0° upward after having rounded the far side
    const t2 = Math.atan2(z, x);
    if (t2 < -2.5) passedFarSide = true;              // went past ±180°
    if (passedFarSide && prevTheta < -0.02 && t2 >= 0) laps++;
    prevTheta = t2;

    // tiny per-run noise so genomes can't exploit exact determinism
    if (r() < 0.002) headingDeg += (r() - 0.5) * 8;
  }

  const lapMs = ticks * TICK_MS;
  return { genome: g, lapMs, crashes, offTrackTicks, fitness: lapMs + crashes * 5000 + (ticks >= MAX_TICKS ? 60000 : 0) };
}

// ── mutation + crossover (quilt-evolve mutate.ts, parameter scope) ─────────

export function mutate(g: Genome, r: () => number, id: string): Genome {
  const jitter = (v: number, amt: number, lo: number, hi: number) =>
    Math.max(lo, Math.min(hi, v + (r() - 0.5) * amt));
  return {
    id,
    drivePower: jitter(g.drivePower, 0.2, 0.5, 1),
    cornerBrake: jitter(g.cornerBrake, 0.25, 0, 0.7),
    steerGain: jitter(g.steerGain, 0.8, 0.5, 4),
    lookahead: jitter(g.lookahead, 0.3, 0.1, 1),
    crashRecover: jitter(g.crashRecover, 0.3, 0.1, 1),
    lineage: [...g.lineage, `mut@${id}`].slice(-6),
  };
}

export function crossover(a: Genome, b: Genome, r: () => number, id: string): Genome {
  const pick = <T>(x: T, y: T): T => (r() < 0.5 ? x : y);
  return {
    id,
    drivePower: pick(a.drivePower, b.drivePower),
    cornerBrake: pick(a.cornerBrake, b.cornerBrake),
    steerGain: pick(a.steerGain, b.steerGain),
    lookahead: pick(a.lookahead, b.lookahead),
    crashRecover: pick(a.crashRecover, b.crashRecover),
    lineage: [...a.lineage.slice(-2), ...b.lineage.slice(-2), `x@${id}`].slice(-6),
  };
}

// ── the loop (quilt-evolve loop.ts: run → judge → select → breed) ───────────

export function evolve(
  seedRuns: Array<{ ticks?: number; lapMs?: number }> | null,
  generations: number,
  poolSize = 8,
  seed = 42,
): EvolveReport {
  const r = rng(seed);
  // Seed: if the D1 tape has real runs, derive drive bias from them; else synthetic.
  let seededFrom = 'synthetic';
  let pool: Genome[] = [];
  if (seedRuns && seedRuns.length >= 3) {
    seededFrom = 'd1-tape';
    const avgLap = seedRuns.reduce((n, s) => n + (s.lapMs ?? s.ticks ?? 0), 0) / seedRuns.length;
    const bias = Math.min(1, Math.max(0.5, 60000 / Math.max(avgLap, 1))); // faster tape → bolder genomes
    pool = Array.from({ length: poolSize }, (_, i) => ({
      ...randomGenome(r, `tape-${i}`),
      drivePower: Math.min(1, 0.5 + (randomGenome(rng(seed + i), 'x').drivePower - 0.5) * 0.3 + bias * 0.5),
    }));
  } else {
    pool = Array.from({ length: poolSize }, (_, i) => randomGenome(r, `seed-${i}`));
  }

  const gens: Generation[] = [];
  let results: RunResult[] = pool.map(g => runLap(g, seed));

  for (let gen = 1; gen <= generations; gen++) {
    results.sort((a, b) => a.fitness - b.fitness);
    const lapMss = results.map(x => x.lapMs).sort((a, b) => a - b);
    gens.push({
      gen,
      best: results[0]!,
      median: results[Math.floor(results.length / 2)]!.fitness,
      meanLapMs: Math.round(lapMss.reduce((n, v) => n + v, 0) / lapMss.length),
      spread: { lapMs: results[0]!.lapMs, crashes: results[0]!.crashes },
    });

    // breed the next pool (winners replace the ghosts) — except after the last gen
    if (gen < generations) {
      const next: Genome[] = [results[0]!.genome];              // elitism: champion survives
      while (next.length < poolSize) {
        const a = tournament(results, r), b = tournament(results, r);
        const child = r() < 0.6 ? crossover(a, b, r, `g${gen}-${next.length}`) : mutate(a, r, `g${gen}-${next.length}`);
        next.push(child);
      }
      results = next.map(g => runLap(g, seed + gen));            // fresh noise per gen
    }
  }

  results.sort((a, b) => a.fitness - b.fitness);
  const first = gens[0]?.best.lapMs ?? 0;
  const finalBest = results[0]!.lapMs;
  return {
    generations: gens,
    finalPool: results,
    improvedPct: first > 0 ? +(((first - finalBest) / first) * 100).toFixed(1) : 0,
    seededFrom,
  };
}

function tournament(results: RunResult[], r: () => number): Genome {
  const a = results[Math.floor(r() * results.length)]!;
  const b = results[Math.floor(r() * results.length)]!;
  return (a.fitness <= b.fitness ? a : b).genome;
}
