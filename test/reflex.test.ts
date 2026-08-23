// reflex tests — pincher pattern at robot scale
import test from 'node:test';
import assert from 'node:assert/strict';
import { runReflex, snapshotVector, serializeForEsp32, REFLEXES, type SensorSnapshot } from '../src/reflex';

const SNAP: SensorSnapshot = {
  ultrasonic: 6, ir: 0.2, batteryV: 8.4, encoder: 0, drivePower: 0.8, turnPower: 0,
};

test('reflex db has the four reflexes, two kinds', () => {
  assert.equal(REFLEXES.length, 4);
  assert.ok(REFLEXES.some(r => r.id === 'obstacle-dodge' && r.kind === 'program'));
  assert.ok(REFLEXES.some(r => r.id === 'line-follow' && r.kind === 'formula'));
  assert.ok(REFLEXES.some(r => r.id === 'brownout-guard'));
  assert.ok(REFLEXES.some(r => r.id === 'stall-detect'));
});

test('obstacle-dodge fires on close sonar', () => {
  const r = runReflex({ ...SNAP, ultrasonic: 0.8, drivePower: 0.8 });
  assert.equal(r.reflex, 'obstacle-dodge');
  assert.ok(r.action.drivePower < 0.8);
  assert.ok(r.action.turnPower < 0);
});

test('line-follow fires on strong ir with clear sonar', () => {
  const r = runReflex({ ...SNAP, ultrasonic: 4, ir: 0.9 });
  assert.equal(r.reflex, 'line-follow');
});

test('brownout-guard fires below 6.0 V', () => {
  const r = runReflex({ ...SNAP, batteryV: 5.5, drivePower: 0.9 });
  assert.equal(r.reflex, 'brownout-guard');
  assert.ok(r.action.drivePower < 0.5);
});

test('stall-detect fires when commanded but encoder flat', () => {
  const r = runReflex({ ...SNAP, ultrasonic: 4, encoder: 0, drivePower: 0.8 });
  assert.equal(r.reflex, 'stall-detect');
  assert.ok(r.action.drivePower < 0);
});

test('cruise when all clear', () => {
  const r = runReflex({ ...SNAP, ultrasonic: 5, ir: 0.1, encoder: 120, drivePower: 0.6 });
  assert.equal(r.reflex, 'cruise');
});

test('reflex latency is sub-50ms across 1000 pinches (FAST tier, no LLM)', () => {
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) {
    runReflex({ ...SNAP, ultrasonic: (i % 60) / 10, ir: (i % 100) / 100, batteryV: 5 + (i % 40) / 10, encoder: i });
  }
  const perPinch = (performance.now() - t0) / 1000;
  assert.ok(perPinch < 50, `per-pinch ${perPinch.toFixed(3)}ms should be < 50ms`);
});

test('snapshot vector is normalized-ish and deterministic', () => {
  const a = snapshotVector(SNAP);
  const b = snapshotVector(SNAP);
  assert.deepEqual(a, b);
  assert.equal(a.length, 6);
});

test('ESP32 .nail bundle serializes with flash path', () => {
  const nail = serializeForEsp32();
  assert.equal(nail.version, '1.0.0');
  assert.equal(nail.reflexes.length, 4);
  assert.ok(nail.flashPath.length >= 4);
  assert.ok(nail.flashPath.some(s => s.includes('flash-log')));
});
