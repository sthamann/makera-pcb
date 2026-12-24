import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSlots } from '../src/cam/slots.js';
import { slotGcode } from '../src/cam/gcode.js';
import { defaultConfig, mergeConfig } from '../src/config.js';
import { runPipeline } from '../src/pipeline.js';

function parseCutMoves(gcode) {
  const moves = [];
  let hasCut = false;
  let x = 0;
  let y = 0;
  let z = 0;
  for (const raw of gcode.split('\n')) {
    const l = raw.split(';')[0].trim();
    if (l === 'M5' || l === 'M05') {
      if (hasCut) break;
      continue;
    }
    if (!l.startsWith('G0') && !l.startsWith('G1')) continue;
    const xm = l.match(/X(-?\d+(?:\.\d+)?)/);
    const ym = l.match(/Y(-?\d+(?:\.\d+)?)/);
    const zm = l.match(/Z(-?\d+(?:\.\d+)?)/);
    if (xm) x = Number(xm[1]);
    if (ym) y = Number(ym[1]);
    if (zm) z = Number(zm[1]);
    if (l.startsWith('G1')) hasCut = true;
    moves.push({ cmd: l.slice(0, 2), x, y, z, line: l });
  }
  return moves;
}

test('exact-width slot ramps along centerline to target depth with zero vertical plunge shocks', () => {
  const cfg = mergeConfig(defaultConfig, {
    material: { thickness: 1.5 },
    slots: { enable: true, cutterDiameter: 1.0, depthPerPass: 0.4, throughMargin: 0.3, feedXY: 150 },
  });
  const drills = [{ tool: 1, diameter: 1.0, holes: [], slots: [{ x1: 10, y1: 5, x2: 14, y2: 5 }] }];
  const res = generateSlots(drills, cfg);
  assert.equal(res.slots.length, 1);
  assert.equal(res.slots[0].mode, 'centerline');
  assert.equal(res.warnings.length, 0);

  const gcode = slotGcode(res, cfg, { x: 0, y: 0 }, { number: 5, label: 'Endmill 1mm', rpm: 12000 });
  const cuts = parseCutMoves(gcode).filter((m) => m.cmd === 'G1');
  const minZ = Math.min(...cuts.map((m) => m.z));
  assert.ok(Math.abs(minZ - -1.8) < 0.005, `minZ=${minZ} expected -1.8`);
  // Every descending cut below Z0 should move in X or Y as well (ramped, not plunged)
  for (let i = 1; i < cuts.length; i++) {
    if (cuts[i].z < cuts[i - 1].z && cuts[i].z < 0) {
      const dxy = Math.hypot(cuts[i].x - cuts[i - 1].x, cuts[i].y - cuts[i - 1].y);
      assert.ok(dxy > 1.0, `expected ramped descent, got dxy=${dxy}`);
    }
  }
});

test('wide oval slots (horizontal & diagonal) pocket to exact finished dimensions', () => {
  const cfg = mergeConfig(defaultConfig, {
    material: { thickness: 1.5 },
    slots: { enable: true, cutterDiameter: 0.6, depthPerPass: 0.45, throughMargin: 0.3, feedXY: 150 },
  });
  const horiz = { tool: 1, diameter: 1.3, holes: [], slots: [{ x1: 10, y1: 20, x2: 14, y2: 20 }] };
  const diag = { tool: 2, diameter: 1.3, holes: [], slots: [{ x1: 30, y1: 10, x2: 33, y2: 14 }] }; // length = 5 mm

  const resH = generateSlots([horiz], cfg);
  assert.equal(resH.slots[0].mode, 'pocket');
  const gH = slotGcode(resH, cfg, { x: 0, y: 0 }, { number: 5, rpm: 12000 });
  const cutsH = parseCutMoves(gH).filter((m) => m.cmd === 'G1' && Math.abs(m.z - -1.8) < 0.005);
  const xs = cutsH.map((m) => m.x);
  const ys = cutsH.map((m) => m.y);
  const finishedW = (Math.max(...ys) - Math.min(...ys)) + 0.6;
  const finishedL = (Math.max(...xs) - Math.min(...xs)) + 0.6;
  assert.ok(Math.abs(finishedW - 1.3) < 0.01, `finishedW=${finishedW} expected 1.3`);
  assert.ok(Math.abs(finishedL - 5.3) < 0.01, `finishedL=${finishedL} expected 5.3`);

  const resD = generateSlots([diag], cfg);
  assert.equal(resD.slots[0].mode, 'pocket');
  const gD = slotGcode(resD, cfg, { x: 0, y: 0 }, { number: 5, rpm: 12000 });
  assert.ok(!/NaN|Infinity/.test(gD));
  const cutsD = parseCutMoves(gD).filter((m) => m.cmd === 'G1' && Math.abs(m.z - -1.8) < 0.005);
  // Check max perpendicular distance from axis (30,10)->(33,14) equals orbitR (0.35 mm)
  let maxPerp = 0;
  for (const m of cutsD) {
    const perp = Math.abs((m.x - 30) * 4 - (m.y - 10) * 3) / 5;
    maxPerp = Math.max(maxPerp, perp);
  }
  assert.ok(Math.abs(2 * maxPerp + 0.6 - 1.3) < 0.01, `diagonal finishedW=${2 * maxPerp + 0.6} expected 1.3`);
});

test('undersized slot emits warning and is skipped safely', () => {
  const cfg = mergeConfig(defaultConfig, { slots: { enable: true, cutterDiameter: 0.8 } });
  const res = generateSlots([{ tool: 1, diameter: 0.5, holes: [], slots: [{ x1: 0, y1: 0, x2: 2, y2: 0 }] }], cfg);
  assert.equal(res.slots.length, 0);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /narrower than slots\.cutterDiameter/i);
});

test('M15/M16 routed slot flows end-to-end through runPipeline', () => {
  const copper = `%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.5*%\nD10*\nX10000000Y10000000D03*\nX20000000Y10000000D03*\nM02*\n`;
  const edge = `%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.15*%\nD10*\nX0Y0D02*\nX30000000Y0D01*\nX30000000Y20000000D01*\nX0Y20000000D01*\nX0Y0D01*\nM02*\n`;
  const drill = `M48\nMETRIC\nT1C1.000\n%\nG90\nT1\nG00X10.0Y10.0\nM15\nG01X13.0Y10.0\nM16\nM30\n`;
  const res = runPipeline({ copper, edge, drill });
  assert.ok(res.fileNames.slots, 'slots file emitted');
  assert.equal(res.stats.slots, 1);
  assert.match(res.files[res.fileNames.slots], /routed slots/);
  assert.match(res.files[res.fileNames.slots], /Z-1\.8\b/);
  assert.ok(res.preview.slots.length === 1);
});
