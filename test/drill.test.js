import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDrill } from '../src/cam/drill.js';
import { drillGcode } from '../src/cam/gcode.js';
import { defaultConfig, mergeConfig } from '../src/config.js';

function parseXYMoves(gcode) {
  const moves = [];
  let x = 0;
  let y = 0;
  let z = 0;
  for (const raw of gcode.split('\n')) {
    const line = raw.split(';')[0].trim();
    if (!line.startsWith('G0') && !line.startsWith('G1')) continue;
    const xm = line.match(/X(-?\d+(?:\.\d+)?)/);
    const ym = line.match(/Y(-?\d+(?:\.\d+)?)/);
    const zm = line.match(/Z(-?\d+(?:\.\d+)?)/);
    if (xm) x = Number(xm[1]);
    if (ym) y = Number(ym[1]);
    if (zm) z = Number(zm[1]);
    moves.push({ cmd: line.slice(0, 2), x, y, z, line });
  }
  return moves;
}

test('drill.strategy=mill groups multi-diameter holes onto one milling tool', () => {
  const cfg = mergeConfig(defaultConfig, {
    drill: { strategy: 'mill', millDiameter: 0.6, millStepdown: 0.3, millFeedXY: 200 },
  });
  const drills = [
    { tool: 'T1', diameter: 1.0, holes: [{ x: 10, y: 10 }, { x: 20, y: 10 }] },
    { tool: 'T2', diameter: 3.2, holes: [{ x: 50, y: 20 }] },
  ];
  const res = generateDrill(drills, cfg);
  assert.equal(res.groups.length, 1, 'all holes combined into a single tool group');
  assert.equal(res.groups[0].strategy, 'mill');
  assert.equal(res.groups[0].bitDiameter, 0.6);
  assert.equal(res.groups[0].holes.length, 3);
  assert.deepEqual(res.groups[0].targetDiameters, [1, 3.2]);
  assert.equal(res.warnings.length, 0);
});

test('helical pocket reaches exact diameter for small hole (single ring)', () => {
  const cfg = mergeConfig(defaultConfig, {
    material: { thickness: 1.5 },
    drill: {
      strategy: 'mill',
      throughMargin: 0.3,
      millDiameter: 0.6,
      millStepdown: 0.3,
      millFeedXY: 200,
      millSegments: 24,
    },
  });
  const res = generateDrill([{ tool: 'T1', diameter: 1.0, holes: [{ x: 10, y: 15 }] }], cfg);
  const gcode = drillGcode(res.groups[0], cfg, { x: 0, y: 0 }, { number: 6, label: 'Corn 0.6mm', rpm: 12000 });
  const moves = parseXYMoves(gcode).filter((m) => m.cmd === 'G1');

  let maxR = 0;
  let minZ = Infinity;
  for (const m of moves) {
    maxR = Math.max(maxR, Math.hypot(m.x - 10, m.y - 15));
    minZ = Math.min(minZ, m.z);
  }
  const finishedDia = 2 * maxR + 0.6;
  assert.ok(Math.abs(finishedDia - 1.0) < 0.005, `finishedDia=${finishedDia} expected 1.0`);
  assert.ok(Math.abs(minZ - -1.8) < 0.005, `minZ=${minZ} expected -1.8`);
  // Verify flat bottom cleanup circle exists at Z = -1.8
  const bottomMoves = moves.filter((m) => Math.abs(m.z - -1.8) < 0.001);
  assert.ok(bottomMoves.length >= 24, `expected bottom cleanup pass, got ${bottomMoves.length} moves`);
});

test('helical pocket clears large hole with multiple concentric rings (no center plug)', () => {
  const cfg = mergeConfig(defaultConfig, {
    material: { thickness: 1.5 },
    drill: {
      strategy: 'mill',
      throughMargin: 0.3,
      millDiameter: 0.6,
      millStepdown: 0.45,
      millFeedXY: 200,
      millSegments: 24,
    },
  });
  const res = generateDrill([{ tool: 'T1', diameter: 3.2, holes: [{ x: 30, y: 40 }] }], cfg);
  const gcode = drillGcode(res.groups[0], cfg, { x: 0, y: 0 }, { number: 6, label: 'Corn 0.6mm', rpm: 12000 });
  const moves = parseXYMoves(gcode).filter((m) => m.cmd === 'G1' && m.z < 0);

  const radii = new Set(moves.map((m) => Math.round(Math.hypot(m.x - 30, m.y - 40) * 100) / 100));
  const maxR = Math.max(...radii);
  const minR = Math.min(...[...radii].filter((r) => r > 0));
  assert.ok(radii.size >= 4, `expected multiple concentric rings for 3.2mm hole, got radii=${[...radii]}`);
  assert.ok(minR <= 0.3, `inner ring radius ${minR} should clear center with 0.6mm bit`);
  assert.ok(Math.abs(2 * maxR + 0.6 - 3.2) < 0.005, `finished diameter ${2 * maxR + 0.6} expected 3.2`);
});

test('drill.strategy=mill warns and falls back to plunge when hole is smaller than bit', () => {
  const cfg = mergeConfig(defaultConfig, {
    drill: { strategy: 'mill', millDiameter: 0.8 },
  });
  const res = generateDrill([{ tool: 'T1', diameter: 0.5, holes: [{ x: 5, y: 5 }] }], cfg);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /smaller than drill\.millDiameter/i);
  const gcode = drillGcode(res.groups[0], cfg, { x: 0, y: 0 }, { number: 6, rpm: 12000 });
  assert.ok(!/helical pocket/.test(gcode), 'undersized hole falls back to peck plunge');
  assert.match(gcode, /Z-1\.8\b/);
});
