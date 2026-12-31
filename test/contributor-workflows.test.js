import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { runPipeline } from '../src/pipeline.js';
import { mergeConfig, defaultConfig } from '../src/config.js';
import { normalizeJobFiles, jobInput, detectFileRole } from '../web/public/job-files.js';
import { buildFabricationSteps, placementForSide } from '../web/public/fabrication-steps.js';
import { toolFitsOperation, validToolAssignments } from '../web/public/tool-assignment.js';

const copper = '%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.5*%\nD10*\nX10000000Y10000000D03*\nX20000000Y10000000D03*\nM02*\n';
const edge = '%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.15*%\nD10*\nX0Y0D02*\nX30000000Y0D01*\nX30000000Y20000000D01*\nX0Y20000000D01*\nX0Y0D01*\nM02*\n';
const silk = '%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.15*%\nD10*\nX5000000Y8000000D02*\nX12000000Y8000000D01*\nM02*\n';
const holes = (diameter, x = 10) => `M48\nMETRIC\nT1C${diameter}\n%\nT1\nX${x}.0Y10.0\nM30\n`;
const slot = 'M48\nMETRIC\nT1C1.000\n%\nG90\nT1\nG00X10.0Y10.0\nM15\nG01X13.0Y10.0\nM16\nM30\n';
const ui = { t: (key) => key, toolLabelFor: (id) => id, maskToolLabel: 'mask' };

test('a 2 mm library tool cannot run a 0.8 mm slot or helical toolpath', () => {
  const tool = { number: 4, type: 'endmill', diameter: 2 };
  assert.equal(toolFitsOperation(tool, { id: 'slots', toolType: 'endmill', diameter: 0.8 }), false);
  assert.deepEqual(validToolAssignments({ tools: [tool], drill: { strategy: 'mill', millDiameter: 0.8 },
    toolAssignment: { slots: 4, 'drill:0.80': 4, clearing: 4 } }), { clearing: 4 });
  assert.throws(() => runPipeline({ copper, edge, drill: slot,
    config: { tools: [tool], toolAssignment: { slots: 4 } } }), /Assigned tool T4 does not match slots/);
  assert.throws(() => runPipeline({ copper, edge, drill: holes(1),
    config: { drill: { strategy: 'mill', millDiameter: 0.8 }, tools: [tool], toolAssignment: { 'drill:0.80': 4 } } }), /Assigned tool T4 does not match drill/);
});

test('browser project restore preserves all drill files, both silkscreens and bottom copper', () => {
  const saved = { copper: { name: 'board.gbl', content: copper }, edge: { name: 'edge.gm1', content: edge },
    drill: [{ name: 'NPTH.drl', content: holes(2, 20) }, { name: 'PTH.drl', content: holes(1) }, { name: 'Via.DRD', content: holes(1, 15) }],
    silk: { name: 'silk.gto', content: silk }, bottomSilk: { name: 'silk.gbo', content: silk } };
  const restored = normalizeJobFiles(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(restored.drill.map((f) => f.name), ['PTH.drl', 'Via.DRD', 'NPTH.drl']);
  assert.equal(detectFileRole('board.GBL'), 'bottomCopper');
  assert.equal(detectFileRole('board.DRD'), 'drill');
  const config = mergeConfig(defaultConfig, { stock: { copperSide: 'bottom' }, laser: { enable: true } });
  const result = runPipeline(jobInput(restored, config));
  assert.equal(result.stats.drillGroups.reduce((sum, g) => sum + g.holes, 0), 3);
  assert.ok(result.fileNames.laser && result.fileNames.bottomLaser);
  const legacy = normalizeJobFiles({ drill: { name: 'old.drl', content: holes(1) } });
  assert.equal(legacy.drill.length, 1);
});

test('fabrication includes helical milling, slots, dowels and both faces with real program files', () => {
  const config = mergeConfig(defaultConfig, { drill: { strategy: 'mill', millDiameter: 0.8 },
    dowels: { enable: true }, stock: { copperSide: 'bottom' }, laser: { enable: true } });
  const result = runPipeline({ copper, edge, drill: [holes(1), slot], silk, bottomSilk: silk, config });
  const steps = buildFabricationSteps(result, config, ui);
  const executable = steps.filter((s) => s.kind === 'mill');
  assert.deepEqual(new Set(executable.map((s) => s.operationId)), new Set(result.operations.map((o) => o.id)));
  for (const step of executable) assert.ok(result.files[step.file], `${step.id} must execute its generated file`);
  assert.match(executable.find((s) => s.id.startsWith('drill:')).file, /mill_holes/);
  const ids = steps.map((s) => s.id);
  assert.ok(ids.indexOf('dowels') < ids.indexOf('insertPins'));
  assert.ok(ids.indexOf('laser') < ids.indexOf('flipBottom'));
  assert.ok(ids.indexOf('flipBottom') < ids.indexOf('autoSetupBottom'));
  assert.ok(ids.indexOf('autoSetupBottom') < ids.indexOf('isolation'));
  assert.ok(ids.indexOf('slots') < ids.indexOf('outline'));
  assert.ok(ids.indexOf('bottomLaser') < ids.indexOf('outline'));
  assert.equal(steps.find((s) => s.id === 'autoSetupBottom').side, 'bottom');
});

test('top copper probes each opposite-face transition before returning to the final outline', () => {
  const config = mergeConfig(defaultConfig, { laser: { enable: true } });
  const result = runPipeline({ copper, edge, bottomSilk: silk, config });
  const ids = buildFabricationSteps(result, config, ui).map((s) => s.id);
  assert.ok(ids.indexOf('autoSetupBottom') < ids.indexOf('bottomLaser'));
  assert.ok(ids.indexOf('bottomLaser') < ids.indexOf('autoSetupTop'));
  assert.ok(ids.indexOf('autoSetupTop') < ids.indexOf('outline'));
});

test('setup placement follows the same stock mirror as bottom-side cutting', () => {
  const cfg = mergeConfig(defaultConfig, { placement: { offsetX: 10, offsetY: 7 }, dowels: { enable: true } });
  assert.deepEqual(placementForSide({ width: 30 }, cfg, 'top'), { x: 10, y: 7 });
  assert.deepEqual(placementForSide({ width: 30 }, cfg, 'bottom'), { x: 110, y: 7 });
  cfg.stock.mirrorAxis = 'board';
  assert.deepEqual(placementForSide({ width: 30 }, cfg, 'bottom'), { x: 10, y: 7 });
});

test('MKR headers, dialect, laser blanking and mirroring compose with slots and dowels', () => {
  const config = mergeConfig(defaultConfig, { stock: { copperSide: 'bottom' }, dowels: { enable: true },
    gcode: { dialect: 'makera', makeraHeaders: true }, laser: { enable: true } });
  const result = runPipeline({ copper, edge, drill: slot, bottomSilk: silk, config });
  for (const file of Object.values(result.files)) assert.ok(file.startsWith(';@MKR|BEGIN\n'));
  const code = result.files[result.fileNames.slots];
  assert.match(code, /mirrored in X/);
  assert.match(code, /T\d+ M6/);
  assert.match(code, /S12000 M3/);
  const laser = result.files[result.fileNames.bottomLaser];
  assert.match(laser, /\nM3\n/);
  assert.match(laser, /\nG1 S0\nM05\nM322\nM05\n/);
});

test('real HTTP endpoint retains bottom silkscreen and every drill file and rejects oversized milling', async () => {
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  const server = spawn(process.execPath, ['src/server.js'], { cwd: new URL('../', import.meta.url), env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('HTTP server startup timed out')), 10000);
      server.once('error', (e) => { clearTimeout(timer); reject(e); });
      server.once('exit', () => { clearTimeout(timer); reject(new Error('HTTP server exited')); });
      server.stdout.on('data', (data) => { if (data.toString().includes('UI running')) { clearTimeout(timer); resolve(); } });
    });
    const request = (body) => fetch(`http://127.0.0.1:${port}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const response = await request({ copper, edge, drill: [holes(1), holes(2, 20)], bottomSilk: silk, config: { laser: { enable: true } } });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.stats.drillGroups.reduce((sum, g) => sum + g.holes, 0), 2);
    assert.ok(result.files[result.fileNames.bottomLaser]);
    const invalid = await request({ copper, edge, drill: holes(0.4), config: { drill: { strategy: 'mill', millDiameter: 0.8 } } });
    assert.equal(invalid.status, 400);
    const error = await invalid.json(); assert.match(error.error, /smaller/); assert.equal(error.files, undefined);
  } finally { server.kill('SIGTERM'); await once(server, 'exit'); }
});
