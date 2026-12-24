import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverFolder, loadFolder } from '../src/io.js';
import { runPipeline } from '../src/pipeline.js';

const SIMPLE_EDGE = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.100000*%
D10*
X0Y0D02*
X40000000Y0D01*
X40000000Y30000000D01*
X0Y30000000D01*
X0Y0D01*
M02*
`;

const SIMPLE_COPPER = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,1.500000*%
%ADD11C,0.500000*%
D10*
X10000000Y10000000D03*
X30000000Y20000000D03*
D11*
X10000000Y10000000D02*
X30000000Y20000000D01*
M02*
`;

const SIMPLE_SILK = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.150000*%
D10*
X5000000Y8000000D02*
X12000000Y8000000D01*
M02*
`;

const SIMPLE_DRILL = `M48
METRIC
T1C1.000
%
T1
X10.0Y10.0
X30.0Y20.0
M30
`;

function extractXY(gcode) {
  const pts = [];
  for (const raw of gcode.split('\n')) {
    const l = raw.split(';')[0].trim();
    if (l === 'M322') break;
    if (l === 'M5' && pts.length > 0) break;
    if (!l.startsWith('G0 ') && !l.startsWith('G1 ')) continue;
    const xm = l.match(/X(-?\d+(?:\.\d+)?)/);
    const ym = l.match(/Y(-?\d+(?:\.\d+)?)/);
    if (xm && ym) pts.push([Number(xm[1]), Number(ym[1])]);
  }
  return pts;
}

test('discoverFolder detects bottom_layer.gbl, B_Silkscreen.gbo, and prefers PTH.drl over NPTH.drl', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'makera-io-'));
  try {
    fs.writeFileSync(path.join(tmp, 'board-bottom_layer.gbl'), SIMPLE_COPPER);
    fs.writeFileSync(path.join(tmp, 'board-Edge_Cuts.gm1'), SIMPLE_EDGE);
    fs.writeFileSync(path.join(tmp, 'board-NPTH.drl'), SIMPLE_DRILL);
    fs.writeFileSync(path.join(tmp, 'board-PTH.drl'), SIMPLE_DRILL);
    fs.writeFileSync(path.join(tmp, 'board-F_Silkscreen.gto'), SIMPLE_SILK);
    fs.writeFileSync(path.join(tmp, 'board-B_Silkscreen.gbo'), SIMPLE_SILK);

    const paths = discoverFolder(tmp);
    assert.equal(paths.copperSide, 'bottom');
    assert.ok(paths.copper.endsWith('board-bottom_layer.gbl'));
    assert.ok(paths.drill.endsWith('board-PTH.drl'), 'PTH.drl preferred over NPTH.drl');
    assert.ok(paths.silk.endsWith('board-F_Silkscreen.gto'));
    assert.ok(paths.bottomSilk.endsWith('board-B_Silkscreen.gbo'));

    const loaded = loadFolder(tmp);
    assert.equal(loaded.copperSide, 'bottom');
    assert.ok(loaded.bottomSilk);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('copperSide=bottom with dowels mirrors around stock centerline while keeping F.SilkS unmirrored', () => {
  const baseCfg = {
    stock: { sizeX: 150, sizeY: 100, copperSide: 'top' },
    placement: { offsetX: 20, offsetY: 15 },
    dowels: { enable: true, diameter: 2.0, depth: 8.0, insetX: 5, insetY: 5 },
    laser: { enable: true, power: 0.025, feedXY: 80, passes: 1 },
  };
  const topRes = runPipeline({
    copper: SIMPLE_COPPER,
    edge: SIMPLE_EDGE,
    drill: SIMPLE_DRILL,
    silk: SIMPLE_SILK,
    bottomSilk: SIMPLE_SILK,
    config: baseCfg,
  });
  const botRes = runPipeline({
    copper: SIMPLE_COPPER,
    edge: SIMPLE_EDGE,
    drill: SIMPLE_DRILL,
    silk: SIMPLE_SILK,
    bottomSilk: SIMPLE_SILK,
    config: { ...baseCfg, stock: { ...baseCfg.stock, copperSide: 'bottom' } },
  });

  // Dowel pin file emitted with exact symmetric coordinates and depth
  assert.ok(botRes.fileNames.dowels);
  const dowelNc = botRes.files[botRes.fileNames.dowels];
  assert.deepEqual(extractXY(dowelNc), [[5, 5], [145, 5]]);
  assert.match(dowelNc, /Z-8\b/);

  // Every drill hole satisfies X_top + X_bot = stock.sizeX (150) and Y_top = Y_bot
  const topDrillFile = Object.values(topRes.fileNames.drill)[0];
  const botDrillFile = Object.values(botRes.fileNames.drill)[0];
  const topDrills = extractXY(topRes.files[topDrillFile]);
  const botDrills = extractXY(botRes.files[botDrillFile]);
  assert.equal(topDrills.length, botDrills.length);
  for (let i = 0; i < topDrills.length; i++) {
    assert.ok(Math.abs(topDrills[i][0] + botDrills[i][0] - 150) < 0.002, `drill ${i} X flip`);
    assert.ok(Math.abs(topDrills[i][1] - botDrills[i][1]) < 0.002, `drill ${i} Y match`);
  }

  // Every outline vertex satisfies X_top + X_bot = 150 and Y_top = Y_bot
  const topOut = extractXY(topRes.files[topRes.fileNames.outline]);
  const botOut = extractXY(botRes.files[botRes.fileNames.outline]);
  assert.equal(topOut.length, botOut.length);
  for (let i = 0; i < topOut.length; i++) {
    assert.ok(Math.abs(topOut[i][0] + botOut[i][0] - 150) < 0.002, `outline ${i} X flip`);
    assert.ok(Math.abs(topOut[i][1] - botOut[i][1]) < 0.002, `outline ${i} Y match`);
  }

  // F.SilkS stays unmirrored; B.SilkS is mirrored
  const fSilkTop = extractXY(topRes.files[topRes.fileNames.laser]);
  const fSilkBot = extractXY(botRes.files[botRes.fileNames.laser]);
  assert.deepEqual(fSilkBot, fSilkTop, 'F.SilkS remains unmirrored on top face');

  const bSilkBot = extractXY(botRes.files[botRes.fileNames.bottomLaser]);
  assert.equal(bSilkBot.length, fSilkTop.length);
  for (let i = 0; i < fSilkTop.length; i++) {
    assert.ok(Math.abs(fSilkTop[i][0] + bSilkBot[i][0] - 150) < 0.002, `bSilk ${i} X flip`);
    assert.ok(Math.abs(fSilkTop[i][1] - bSilkBot[i][1]) < 0.002, `bSilk ${i} Y match`);
  }

  // Mirrored files include explanatory header comment
  assert.match(botRes.files['1_isolation.nc'], /mirrored in X.*X = 75 mm/);
  assert.match(botRes.files[botRes.fileNames.bottomLaser], /mirrored in X.*X = 75 mm/);
  assert.doesNotMatch(botRes.files[botRes.fileNames.laser], /mirrored in X/);
});

test('copperSide=bottom without dowels mirrors in place around board centerline', () => {
  const res = runPipeline({
    copper: SIMPLE_COPPER,
    edge: SIMPLE_EDGE,
    drill: SIMPLE_DRILL,
    config: {
      stock: { sizeX: 150, sizeY: 100, copperSide: 'bottom' },
      placement: { offsetX: 10, offsetY: 15 },
      dowels: { enable: false },
    },
  });
  const drillFile = Object.values(res.fileNames.drill)[0];
  const pts = extractXY(res.files[drillFile]);
  // Board spans X: [10, 50]; holes at local 10 & 30 -> top [20, 40] -> mirrored in place [40, 20]
  assert.ok(pts.every(([x]) => x >= 10 && x <= 50), `holes stay within board bounds: ${JSON.stringify(pts)}`);
  assert.match(res.files['1_isolation.nc'], /mirrored in X.*X = 30 mm/);
});

test('dowel overlap warning triggers when placement overlaps (5, 5)', () => {
  const res = runPipeline({
    copper: SIMPLE_COPPER,
    edge: SIMPLE_EDGE,
    drill: SIMPLE_DRILL,
    config: {
      stock: { sizeX: 150, sizeY: 100, copperSide: 'bottom' },
      placement: { offsetX: 0, offsetY: 0 },
      dowels: { enable: true, diameter: 2.0, insetX: 5, insetY: 5 },
    },
  });
  assert.ok(
    res.checks.messages.some((m) => m.level === 'warn' && /Passstift/i.test(m.text)),
    `expected dowel overlap warning, got ${JSON.stringify(res.checks.messages)}`,
  );
});

test('discoverFolder loads all drill files (PTH, NPTH, Via, .DRD) in deterministic order', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'makera-drills-'));
  try {
    fs.writeFileSync(path.join(tmp, 'board-F_Cu.gbr'), SIMPLE_COPPER);
    fs.writeFileSync(path.join(tmp, 'board-Edge_Cuts.gbr'), SIMPLE_EDGE);
    fs.writeFileSync(path.join(tmp, 'board-NPTH.drl'), SIMPLE_DRILL);
    fs.writeFileSync(path.join(tmp, 'board-PTH.drl'), SIMPLE_DRILL);
    fs.writeFileSync(path.join(tmp, 'board-PTH_Via.DRL'), SIMPLE_DRILL);
    fs.writeFileSync(path.join(tmp, 'extra.DRD'), SIMPLE_DRILL);

    const paths = discoverFolder(tmp);
    assert.deepEqual(
      paths.drills.map((p) => path.basename(p)),
      ['board-PTH.drl', 'board-PTH_Via.DRL', 'board-NPTH.drl', 'extra.DRD'],
    );
    assert.ok(paths.drill.endsWith('board-PTH.drl'));
    const loaded = loadFolder(tmp);
    assert.equal(loaded.drills.length, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runPipeline merges multiple drill files and deduplicates same/near-identical diameters', () => {
  const pth = `M48
METRIC
T1C0.3048
T2C0.3050
T3C1.000
%
T1
X5.0Y5.0
T2
X10.0Y5.0
T3
X15.0Y10.0
M30
`;
  const npth = `M48
METRIC
T1C1.000
T2C3.200
%
T1
X20.0Y10.0
T2
X30.0Y20.0
M30
`;
  const res = runPipeline({
    copper: SIMPLE_COPPER,
    edge: SIMPLE_EDGE,
    drill: [pth, npth],
  });
  // Expect 3 unique groups: ~0.30 (2 holes), 1.00 (2 holes), 3.20 (1 hole)
  assert.equal(res.stats.drillGroups.length, 3);
  const counts = Object.fromEntries(
    res.stats.drillGroups.map((g) => [g.diameter.toFixed(2), g.holes]),
  );
  assert.deepEqual(counts, { '0.30': 2, '1.00': 2, '3.20': 1 });
  // Ensure unique tool keys in fileNames.drill
  const drillFiles = Object.values(res.fileNames.drill);
  assert.equal(drillFiles.length, 3);
  assert.equal(new Set(drillFiles).size, 3);
});
