// End-to-end pipeline: gerber/drill text + config -> G-code files, report,
// checks and preview geometry.

import { parseGerber, toFilledPolygons } from './gerber/parser.js';
import { parseExcellon } from './excellon/parser.js';
import { generateIsolation } from './cam/isolation.js';
import { generateClearing } from './cam/clearing.js';
import { generateMaskRemoval } from './cam/mask.js';
import { generateDrill } from './cam/drill.js';
import { generateSlots } from './cam/slots.js';
import { generateOutline } from './cam/outline.js';
import { isolationGcode, clearingGcode, maskGcode, drillGcode, slotGcode, dowelGcode, outlineGcode, combinedGcode, laserGcode } from './cam/gcode.js';
import { runChecks } from './cam/checks.js';
import { buildReport } from './report.js';
import {
  defaultConfig, mergeConfig, isolationToolWidth, DEFAULT_TOOL_NUMBER,
  SOLDER_MASK_REMOVER_DIAMETER, SOLDER_MASK_REMOVER_RPM, LASER_SPOT_DIAMETER,
} from './config.js';
import { boundingBox } from './geometry/clipper.js';
import { requiresExactTool, toolFitsOperation } from '../web/public/tool-assignment.js';

export function runPipeline({ copper, edge, drill, silk, bottomSilk, config = {} } = {}) {
  const cfg = mergeConfig(defaultConfig, config);
  const warnings = [];

  if (!copper) throw new Error('No copper layer (F.Cu / B.Cu) provided.');

  const copperParsed = parseGerber(copper);
  warnings.push(...copperParsed.warnings.map((w) => `[copper] ${w}`));
  const copperPolys = toFilledPolygons(copperParsed);
  if (!copperPolys.length) throw new Error('Copper layer produced no geometry — check the file.');

  let silkPolys = [];
  let silkStrokes = [];
  if (silk) {
    try {
      const silkParsed = parseGerber(silk);
      warnings.push(...silkParsed.warnings.map((w) => `[silk] ${w}`));
      silkPolys = toFilledPolygons(silkParsed);
      // Laser engraving follows the stroke centre lines (plus region outlines).
      silkStrokes = silkParsed.strokes.map((s) => s.points);
      for (const r of silkParsed.regions) silkStrokes.push([...r.ring, r.ring[0]]);
    } catch (err) {
      warnings.push(`[silk] ${err.message}`);
    }
  }

  let bottomSilkPolys = [];
  let bottomSilkStrokes = [];
  if (bottomSilk) {
    try {
      const bSilkParsed = parseGerber(bottomSilk);
      warnings.push(...bSilkParsed.warnings.map((w) => `[bottomSilk] ${w}`));
      bottomSilkPolys = toFilledPolygons(bSilkParsed);
      bottomSilkStrokes = bSilkParsed.strokes.map((s) => s.points);
      for (const r of bSilkParsed.regions) bottomSilkStrokes.push([...r.ring, r.ring[0]]);
    } catch (err) {
      warnings.push(`[bottomSilk] ${err.message}`);
    }
  }

  let outlineStrokes = [];
  let edgeBounds = null;
  if (edge) {
    const edgeParsed = parseGerber(edge);
    warnings.push(...edgeParsed.warnings.map((w) => `[edge] ${w}`));
    outlineStrokes = edgeParsed.strokes;
    // Bounds from edge strokes (their centre lines define the true board edge).
    const pts = outlineStrokes.flatMap((s) => s.points);
    if (pts.length) {
      edgeBounds = boundingBox([pts]);
    }
  } else {
    warnings.push('No Edge.Cuts layer provided — outline step skipped.');
  }

  const copperBounds = boundingBox(copperPolys);
  const boardBounds = edgeBounds || copperBounds;
  const origin = { x: boardBounds.minX, y: boardBounds.minY };
  const board = {
    width: boardBounds.maxX - boardBounds.minX,
    height: boardBounds.maxY - boardBounds.minY,
  };

  // Board placement offset on the blank (drag & drop in the Material tab).
  // THE single insertion point for the whole pipeline: the G-code emitters map
  // board coordinates with `p - origin`, so shifting the work origin by
  // -offset moves EVERY operation (isolation, clearing, drills, outline,
  // laser) to work (offset.x, offset.y) — the work origin itself stays at the
  // blank corner (anchor 1, no extra offset). Geometry generation and the
  // preview remain board-local and untouched.
  const placement = {
    x: Math.max(0, Number(cfg.placement?.offsetX) || 0),
    y: Math.max(0, Number(cfg.placement?.offsetY) || 0),
  };
  const gcodeOrigin = { x: origin.x - placement.x, y: origin.y - placement.y };

  // Single-sided B.Cu flip & symmetric alignment dowels.
  const isBottomCopper = cfg.stock?.copperSide === 'bottom';
  const dowelsEnabled = !!cfg.dowels?.enable;
  const mirrorMode = cfg.stock?.mirrorAxis === 'stock' ? 'stock'
    : cfg.stock?.mirrorAxis === 'board' ? 'board'
    : (dowelsEnabled ? 'stock' : 'board');
  const axis2X = mirrorMode === 'stock'
    ? (Number(cfg.stock?.sizeX) || board.width + 2 * placement.x)
    : (2 * placement.x + board.width);
  const topOrigin = gcodeOrigin;
  const bottomOrigin = { x: gcodeOrigin.x, y: gcodeOrigin.y, mirrorX: axis2X };
  const copperOrigin = isBottomCopper ? bottomOrigin : topOrigin;

  let dowelsInfo = null;
  if (dowelsEnabled) {
    const stockX = Number(cfg.stock?.sizeX) || 150;
    const insetX = Math.max(0, Number(cfg.dowels?.insetX ?? 5.0));
    const insetY = Math.max(0, Number(cfg.dowels?.insetY ?? 5.0));
    dowelsInfo = {
      diameter: Number(cfg.dowels?.diameter ?? 2.0),
      depth: Number(cfg.dowels?.depth ?? 8.0),
      peck: Math.max(0.05, Number(cfg.dowels?.peck ?? 1.0)),
      plungeFeed: Math.max(10, Number(cfg.dowels?.plungeFeed ?? 200)),
      rpm: Number(cfg.dowels?.rpm ?? 10000),
      holes: [
        [insetX, insetY],
        [stockX - insetX, insetY],
      ],
    };
  }

  const iso = generateIsolation(copperPolys, cfg.isolation);

  // Optional copper-area clearing (background pour removal). Mills away the
  // remaining background copper; the halo keeps the tool clear of every trace.
  let clearing = { paths: [] };
  if (cfg.clearing.enable) {
    clearing = generateClearing(copperPolys, boardBounds, cfg, isolationToolWidth(cfg.isolation));
  }

  const drillList = Array.isArray(drill) ? drill.filter(Boolean) : (drill ? [drill] : []);
  let allDrills = [];
  let drillGen = { groups: [], warnings: [] };
  let slotsGen = { slots: [], cutterDiameter: cfg.slots?.cutterDiameter ?? 0.8, depth: 0, warnings: [] };
  if (drillList.length) {
    drillList.forEach((drillText, i) => {
      const parsed = parseExcellon(drillText);
      const tag = drillList.length > 1 ? `[drill ${i + 1}]` : '[drill]';
      warnings.push(...parsed.warnings.map((w) => `${tag} ${w}`));
      allDrills.push(...parsed.drills);
    });
    drillGen = generateDrill(allDrills, cfg);
    if (cfg.slots?.enable !== false) slotsGen = generateSlots(allDrills, cfg);
  } else {
    warnings.push('No drill file provided — drilling step skipped.');
  }

  // Optional solder-mask removal: derive the pad areas from copper + drills and
  // pocket-clear the cured UV mask off them with the removal bit (own program,
  // runs AFTER the manual apply/cure steps — never part of the combined job).
  let maskGen = { paths: [], plunges: [], toolDiameter: SOLDER_MASK_REMOVER_DIAMETER };
  if (cfg.solderMask?.enable) {
    maskGen = generateMaskRemoval(copperPolys, drillGen.groups, cfg, SOLDER_MASK_REMOVER_DIAMETER);
    if (!maskGen.paths.length && !maskGen.plunges.length) {
      warnings.push('Lötstopplack aktiviert, aber keine Pad-Flächen ableitbar (Kupfer/Bohrungen prüfen).');
    }
  }

  let outlineGen = { loops: [], warnings: [], cutterDiameter: cfg.outline.cutterDiameter };
  if (outlineStrokes.length) {
    outlineGen = generateOutline(outlineStrokes, cfg);
    warnings.push(...outlineGen.warnings.map((w) => `[outline] ${w}`));
  }

  // Tool assignment + per-tool feeds/speeds. Each operation uses the assigned
  // tool's feedXY/plungeFeed/rpm (and peck for drills) where provided; geometry
  // stays driven by the config. This makes the tool library actually drive the job.
  const assignment = config.toolAssignment || {};
  const tools = new Map((config.tools || []).map((t) => [String(t.number), t]));
  const toolForOp = (opId) => {
    const num = assignment[opId];
    return num != null ? tools.get(String(num)) : null;
  };
  const resolveFileTool = (opId, rpm, fallbackNumber) => {
    const t = toolForOp(opId);
    if (t) return { number: t.number, label: t.label || '', rpm: t.rpm ?? rpm };
    return { number: fallbackNumber, label: '', rpm };
  };
  const withTool = (section, opId) => {
    const t = toolForOp(opId);
    const c = structuredClone(cfg);
    if (t) {
      if (t.feedXY != null && c[section]) c[section].feedXY = t.feedXY;
      if (t.plungeFeed != null && c[section]) c[section].plungeFeed = t.plungeFeed;
      if (t.rpm != null && c[section]) c[section].rpm = t.rpm;
      if (section === 'drill' && t.peck != null) c.drill.peck = t.peck;
    }
    return c;
  };

  const drillGroupsSorted = drillGen.groups.slice().sort((a, b) => a.bitDiameter - b.bitDiameter);
  const laserOn = cfg.laser?.enable && silkStrokes.length > 0;
  const bottomLaserOn = cfg.laser?.enable && bottomSilkStrokes.length > 0;

  // Rough machining-time estimates per operation (computed before G-code so
  // optional Makera @MKR|TIME headers carry accurate durations).
  const times = estimateTimes({ iso, clearing, maskGen, drillGroupsSorted, slotsGen, outlineGen, silkStrokes, bottomSilkStrokes, laserOn, bottomLaserOn, dowelsInfo, cfg, withTool });

  const makeMeta = (tool, name, type, diameter, timeSeconds) => ({
    tools: tool?.number > 0 ? [{ number: tool.number, label: tool.label || `${type} ${diameter.toFixed(2)}mm`, type, diameter }] : [],
    toolpaths: [{ number: 1, toolNumber: tool?.number ?? 0, name }],
    timeSeconds: timeSeconds || 0,
  });

  // --- G-code files ---
  const fileNames = { isolation: '1_isolation.nc', drill: {}, outline: null };
  const files = {};
  if (dowelsInfo) {
    const name = '0_dowel_pins.nc';
    fileNames.dowels = name;
    files[name] = dowelGcode(
      dowelsInfo,
      cfg,
      resolveFileTool('dowels', dowelsInfo.rpm, DEFAULT_TOOL_NUMBER.dowel),
      makeMeta(resolveFileTool('dowels', dowelsInfo.rpm, DEFAULT_TOOL_NUMBER.dowel), 'dowels', 'drill', dowelsInfo.diameter, times.byOp.dowels),
    );
  }
  {
    const isoTool = resolveFileTool('isolation', cfg.isolation.rpm, DEFAULT_TOOL_NUMBER.isolation);
    files[fileNames.isolation] = isolationGcode(
      iso,
      withTool('isolation', 'isolation'),
      copperOrigin,
      isoTool,
      makeMeta(isoTool, 'isolation', cfg.isolation.tool === 'endmill' ? 'endmill' : 'vbit', iso.toolWidth, times.byOp.isolation),
    );
  }

  if (cfg.clearing.enable && clearing.paths.length) {
    const name = '1b_clearing.nc';
    fileNames.clearing = name;
    const clearTool = resolveFileTool('clearing', cfg.clearing.rpm, DEFAULT_TOOL_NUMBER.clearing);
    files[name] = clearingGcode(
      clearing,
      withTool('clearing', 'clearing'),
      copperOrigin,
      clearTool,
      makeMeta(clearTool, 'clearing', 'endmill', clearing.toolDiameter, times.byOp.clearing),
    );
  }

  if (cfg.solderMask?.enable && (maskGen.paths.length || maskGen.plunges.length)) {
    const name = '1c_soldermask_removal.nc';
    fileNames.maskRemove = name;
    const maskTool = resolveFileTool('maskRemove', cfg.solderMask.rpm, DEFAULT_TOOL_NUMBER.maskRemove);
    files[name] = maskGcode(
      maskGen,
      withTool('solderMask', 'maskRemove'),
      copperOrigin,
      maskTool,
      makeMeta(maskTool, 'soldermask_removal', 'vbit', maskGen.toolDiameter, times.byOp.maskRemove),
    );
  }

  let idx = 2;
  let drillFallback = DEFAULT_TOOL_NUMBER.drillBase;
  for (const g of drillGroupsSorted) {
    const isMill = g.strategy === 'mill';
    const opId = `drill:${g.bitDiameter.toFixed(2)}`;
    const name = isMill
      ? `${idx}_mill_holes_${g.bitDiameter.toFixed(2)}mm.nc`
      : `${idx}_drill_${g.bitDiameter.toFixed(2)}mm.nc`;
    const baseRpm = isMill ? (cfg.drill.millRpm ?? cfg.drill.rpm) : cfg.drill.rpm;
    const dTool = resolveFileTool(opId, baseRpm, drillFallback++);
    fileNames.drill[g.tool] = name;
    files[name] = drillGcode(
      g,
      withTool('drill', opId),
      copperOrigin,
      dTool,
      makeMeta(dTool, isMill ? `mill_holes_${g.bitDiameter.toFixed(2)}mm` : `drill_${g.bitDiameter.toFixed(2)}mm`, isMill ? 'endmill' : 'drill', g.bitDiameter, times.byOp[opId]),
    );
    idx++;
  }

  if (slotsGen.slots.length) {
    const name = `${idx}_slots_${slotsGen.cutterDiameter.toFixed(2)}mm.nc`;
    fileNames.slots = name;
    files[name] = slotGcode(
      slotsGen,
      withTool('slots', 'slots'),
      copperOrigin,
      resolveFileTool('slots', cfg.slots?.rpm ?? 12000, DEFAULT_TOOL_NUMBER.slots),
      makeMeta(resolveFileTool('slots', cfg.slots?.rpm ?? 12000, DEFAULT_TOOL_NUMBER.slots), 'slots', 'endmill', slotsGen.cutterDiameter, times.byOp.slots),
    );
    idx++;
  }

  if (outlineGen.loops.length) {
    const name = `${idx}_outline.nc`;
    fileNames.outline = name;
    const outTool = resolveFileTool('outline', cfg.outline.rpm, DEFAULT_TOOL_NUMBER.outline);
    files[name] = outlineGcode(
      outlineGen,
      withTool('outline', 'outline'),
      copperOrigin,
      outTool,
      makeMeta(outTool, 'outline', 'endmill', outlineGen.cutterDiameter, times.byOp.outline),
    );
    idx++;
  }

  // Optional laser silkscreen engraving (separate program: laser mode drops
  // the tool, so it is not part of the M6 combined job).
  if (laserOn) {
    const name = `${idx}_silkscreen_laser.nc`;
    fileNames.laser = name;
    files[name] = laserGcode(
      silkStrokes,
      cfg,
      topOrigin,
      makeMeta(null, 'silkscreen_laser', 'laser', LASER_SPOT_DIAMETER, times.byOp.laser),
    );
    idx++;
  }
  if (bottomLaserOn) {
    const name = `${idx}_bottom_silkscreen_laser.nc`;
    fileNames.bottomLaser = name;
    files[name] = laserGcode(bottomSilkStrokes, cfg, bottomOrigin, makeMeta(null, 'bottom_silkscreen_laser', 'laser', LASER_SPOT_DIAMETER, times.byOp.bottomLaser));
    idx++;
  }
  if (cfg.laser?.enable && !silkStrokes.length && !bottomSilkStrokes.length) {
    warnings.push('Laser aktiviert, aber keine Silkscreen-Geometrie vorhanden.');
  }

  // Operations that need a tool assigned (drives the tool-library UI). The
  // list mirrors the fabrication order and covers EVERY enabled step:
  // isolation → clearing → solder-mask removal → drills → outline → laser.
  // `separate: true` marks steps that run OUTSIDE the combined M6 spindle job
  // (laser mode drops the tool; mask removal is a guided manual step).
  const operations = [];
  if (dowelsInfo) {
    operations.push({
      id: 'dowels',
      title: `Passstifte ${dowelsInfo.diameter.toFixed(2)} mm`,
      toolType: 'drill',
      diameter: dowelsInfo.diameter,
      rpm: dowelsInfo.rpm,
      separate: true, // run on the top face before flipping the blank
    });
  }
  operations.push({
    id: 'isolation',
    title: 'Isolation',
    toolType: cfg.isolation.tool === 'endmill' ? 'endmill' : 'vbit',
    diameter: isolationToolWidth(cfg.isolation),
    rpm: cfg.isolation.rpm,
  });
  if (cfg.clearing.enable && clearing.paths.length) {
    operations.push({
      id: 'clearing',
      title: 'Kupfer-Clearing',
      toolType: 'endmill',
      diameter: cfg.clearing.toolDiameter,
      rpm: cfg.clearing.rpm,
    });
  }
  if (cfg.solderMask?.enable) {
    operations.push({
      id: 'maskRemove',
      title: 'Lötstopplack von den Pads entfernen',
      toolType: 'vbit', // PCB pack: 30° engraving bit (tip size = diameter)
      diameter: SOLDER_MASK_REMOVER_DIAMETER,
      rpm: SOLDER_MASK_REMOVER_RPM,
      separate: true, // guided manual step — never part of 0_full_job.nc
    });
  }
  operations.push(...drillGroupsSorted.map((g) => ({
    id: `drill:${g.bitDiameter.toFixed(2)}`,
    title: g.strategy === 'mill' ? `Fräsbohren ${g.bitDiameter.toFixed(2)} mm` : `Bohren ${g.bitDiameter.toFixed(2)} mm`,
    toolType: g.strategy === 'mill' ? 'endmill' : 'drill',
    diameter: g.bitDiameter,
    rpm: g.strategy === 'mill' ? (cfg.drill.millRpm ?? cfg.drill.rpm) : cfg.drill.rpm,
  })));
  if (slotsGen.slots.length) {
    operations.push({
      id: 'slots',
      title: `Langlöcher ${slotsGen.cutterDiameter.toFixed(2)} mm`,
      toolType: 'endmill',
      diameter: slotsGen.cutterDiameter,
      rpm: cfg.slots?.rpm ?? 12000,
    });
  }
  if (outlineGen.loops.length) {
    operations.push({
      id: 'outline',
      title: 'Außenkontur',
      toolType: 'endmill',
      diameter: cfg.outline.cutterDiameter,
      rpm: cfg.outline.rpm,
    });
  }
  if (laserOn) {
    operations.push({
      id: 'laser',
      title: 'Laser-Silkscreen',
      toolType: 'laser',
      diameter: LASER_SPOT_DIAMETER,
      rpm: 0,
      separate: true, // own program (M321/M322) — laser mode drops the tool
    });
  }
  if (bottomLaserOn) {
    operations.push({
      id: 'bottomLaser',
      title: 'Laser-Silkscreen (Unterseite)',
      toolType: 'laser',
      diameter: LASER_SPOT_DIAMETER,
      rpm: 0,
      separate: true,
    });
  }

  // Keep the program identity independent of filename spelling and drill strategy.
  for (const op of operations) {
    const assigned = toolForOp(op.id);
    if (assigned && requiresExactTool(op) && !toolFitsOperation(assigned, op)) {
      throw new RangeError(`Assigned tool T${assigned.number} does not match ${op.id}: requires ${op.toolType} ${op.diameter.toFixed(3)} mm.`);
    }
    op.file = op.id.startsWith('drill:')
      ? fileNames.drill[drillGroupsSorted.find((g) => `drill:${g.bitDiameter.toFixed(2)}` === op.id)?.tool]
      : fileNames[op.id];
  }

  // Combined single program with M6 tool changes (if the caller assigned
  // tools). Only SPINDLE operations belong in it — laser (M321 drops the tool)
  // and the manual mask-removal step run separately by design.
  const spindleOps = operations.filter((op) => !op.separate);
  const steps = [];
  let combinedOk = spindleOps.length > 0;
  const resolveTool = (opId, rpm) => {
    const t = toolForOp(opId);
    if (!t) { combinedOk = false; return null; }
    return { number: t.number, label: t.label || '', collet: t.collet, rpm: t.rpm || rpm };
  };
  {
    const t = resolveTool('isolation', cfg.isolation.rpm);
    if (t) steps.push({ kind: 'isolation', title: 'Isolation', iso, tool: t, cfg: withTool('isolation', 'isolation') });
  }
  if (cfg.clearing.enable && clearing.paths.length) {
    const t = resolveTool('clearing', cfg.clearing.rpm);
    if (t) steps.push({ kind: 'clearing', title: 'Kupfer-Clearing', clearing, tool: t, cfg: withTool('clearing', 'clearing') });
  }
  for (const g of drillGroupsSorted) {
    const opId = `drill:${g.bitDiameter.toFixed(2)}`;
    const baseRpm = g.strategy === 'mill' ? (cfg.drill.millRpm ?? cfg.drill.rpm) : cfg.drill.rpm;
    const t = resolveTool(opId, baseRpm);
    if (t) {
      const title = g.strategy === 'mill' ? `Fräsbohren ${g.bitDiameter.toFixed(2)} mm` : `Bohren ${g.bitDiameter.toFixed(2)} mm`;
      steps.push({ kind: 'drill', title, group: g, tool: t, cfg: withTool('drill', opId) });
    }
  }
  if (slotsGen.slots.length) {
    const t = resolveTool('slots', cfg.slots?.rpm ?? 12000);
    if (t) steps.push({ kind: 'slots', title: `Langlöcher ${slotsGen.cutterDiameter.toFixed(2)} mm`, slots: slotsGen, tool: t, cfg: withTool('slots', 'slots') });
  }
  if (outlineGen.loops.length) {
    const t = resolveTool('outline', cfg.outline.rpm);
    if (t) steps.push({ kind: 'outline', title: 'Außenkontur', outline: outlineGen, tool: t, cfg: withTool('outline', 'outline') });
  }
  if (combinedOk && steps.length === spindleOps.length) {
    const combinedSeconds = spindleOps.reduce((sum, op) => sum + (times.byOp[op.id] || 0), 0);
    files['0_full_job.nc'] = combinedGcode(steps, cfg, copperOrigin, {
      tools: steps.map((s) => ({
        number: s.tool.number,
        label: s.tool.label || s.title,
        type: s.kind === 'drill' ? (s.group?.strategy === 'mill' ? 'endmill' : 'drill') : (s.kind === 'isolation' ? (cfg.isolation.tool === 'endmill' ? 'endmill' : 'vbit') : 'endmill'),
        diameter: s.kind === 'isolation' ? s.iso?.toolWidth
          : s.kind === 'clearing' ? s.clearing?.toolDiameter
          : s.kind === 'drill' ? s.group?.bitDiameter
          : s.kind === 'slots' ? s.slots?.cutterDiameter
          : s.outline?.cutterDiameter,
      })),
      toolpaths: steps.map((s, i) => ({ number: i + 1, toolNumber: s.tool.number, name: s.title })),
      timeSeconds: combinedSeconds,
    });
    fileNames.combined = '0_full_job.nc';
  }

  const checks = runChecks({
    copperPolys,
    drill: drillGen,
    slots: slotsGen,
    outline: outlineGen,
    cfg,
    boardBounds,
    placement,
    dowels: dowelsInfo,
  });

  const report = buildReport({
    cfg,
    board,
    iso,
    drill: drillGen,
    slots: slotsGen,
    outline: outlineGen,
    checks,
    files: fileNames,
    warnings,
    assignment,
    tools,
    toolForOp,
    laserOn,
    bottomLaserOn,
    dowels: dowelsInfo,
    mirrorAxis: isBottomCopper ? axis2X / 2 : null,
    clearingOn: cfg.clearing.enable && clearing.paths.length > 0,
    silkPresent: silkStrokes.length > 0 || bottomSilkStrokes.length > 0,
    placement,
  });

  const preview = buildPreview({
    origin, board, copperPolys, silkPolys, bottomSilkPolys, iso, drillGen, slotsGen, outlineGen, cfg,
    laserStrokes: laserOn ? silkStrokes : [],
    bottomLaserStrokes: bottomLaserOn ? bottomSilkStrokes : [],
    dowels: dowelsInfo,
    clearingPaths: cfg.clearing.enable ? clearing.paths : [],
    maskPaths: cfg.solderMask?.enable ? maskGen.paths : [],
    maskPlunges: cfg.solderMask?.enable ? maskGen.plunges : [],
    maskToolDiameter: maskGen.toolDiameter,
  });

  return {
    cfg,
    board,
    origin,
    placement,
    files,
    fileNames,
    report,
    checks,
    warnings,
    operations,
    times,
    stats: {
      isolationRings: iso.ringCount,
      clearingRings: clearing.paths.length,
      drillGroups: drillGen.groups.map((g) => ({ diameter: g.bitDiameter, holes: g.holes.length })),
      slots: slotsGen.slots.length,
      minCopperGap: checks.minCopperGap,
      totalSeconds: times.total,
    },
    preview,
  };
}

// Rough time model: cutting distance / feed + per-feature plunge/travel overhead.
function estimateTimes({ iso, clearing, maskGen, drillGroupsSorted, slotsGen, outlineGen, silkStrokes, bottomSilkStrokes, laserOn, bottomLaserOn, dowelsInfo, cfg, withTool }) {
  const segLen = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ringLen = (r) => { let L = 0; for (let i = 1; i < r.length; i++) L += segLen(r[i - 1], r[i]); if (r.length > 1) L += segLen(r[r.length - 1], r[0]); return L; };
  const byOp = {};

  // isolation
  {
    const c = withTool('isolation', 'isolation').isolation;
    let L = 0;
    let rings = 0;
    for (const pass of iso.passes) for (const r of pass.rings) { L += ringLen(r); rings++; }
    byOp.isolation = (L / Math.max(1, c.feedXY)) * 60 + rings * 1.5;
  }
  // clearing
  if (clearing && clearing.paths.length) {
    const c = withTool('clearing', 'clearing').clearing;
    let L = 0;
    let rings = 0;
    for (const r of clearing.paths) { L += ringLen(r); rings++; }
    byOp.clearing = (L / Math.max(1, c.feedXY)) * 60 + rings * 1.0;
  }
  // solder-mask removal (× passes — the whole pad set is traced repeatedly)
  if (maskGen && (maskGen.paths.length || (maskGen.plunges || []).length)) {
    const c = withTool('solderMask', 'maskRemove').solderMask;
    const passes = Math.max(1, Math.round(c.passes ?? 1));
    let L = 0;
    for (const r of maskGen.paths) L += ringLen(r);
    byOp.maskRemove = passes * ((L / Math.max(1, c.feedXY)) * 60 + maskGen.paths.length * 0.5 + (maskGen.plunges || []).length * 1);
  }
  // drilling / helical hole milling
  for (const g of drillGroupsSorted) {
    const opId = `drill:${g.bitDiameter.toFixed(2)}`;
    const c = withTool('drill', opId).drill;
    if (g.strategy === 'mill') {
      const stepdown = Math.max(0.05, Number(c.millStepdown) || 0.3);
      const feedXY = Math.max(10, Number(c.millFeedXY) || 200);
      const maxStepover = Math.max(0.05, g.bitDiameter * 0.45);
      const slices = Math.max(1, Math.ceil(g.depth / stepdown));
      let total = 0;
      for (let i = 0; i < g.holes.length; i++) {
        const targetDia = g.holeDiameters?.[i] ?? g.nominalDiameter;
        const orbitR = (targetDia - g.bitDiameter) / 2;
        if (orbitR <= 1e-4) {
          const pecks = Math.max(1, Math.ceil(g.depth / Math.max(0.05, c.peck)));
          total += 2 + pecks * ((g.depth / Math.max(1, c.plungeFeed)) * 60);
          continue;
        }
        let ringSum = 0;
        let ringCount = 0;
        if (orbitR <= maxStepover) {
          ringSum = 2 * Math.PI * orbitR * (slices + 1);
          ringCount = 1;
        } else {
          let r = maxStepover;
          while (r < orbitR - 1e-4) {
            ringSum += 2 * Math.PI * r;
            ringCount++;
            r += maxStepover;
          }
          ringSum += 2 * Math.PI * orbitR;
          ringCount++;
          ringSum *= slices;
        }
        total += 2 + (ringSum / feedXY) * 60 + ringCount * 0.1;
      }
      byOp[opId] = total;
      continue;
    }
    const pecks = Math.max(1, Math.ceil(g.depth / Math.max(0.05, c.peck)));
    const perHole = 2 + pecks * ((g.depth / Math.max(1, c.plungeFeed)) * 60);
    byOp[opId] = g.holes.length * perHole;
  }
  // slots
  if (slotsGen && slotsGen.slots.length) {
    const c = withTool('slots', 'slots').slots;
    const step = Math.max(0.05, Number(c.depthPerPass) || 0.3);
    const feedXY = Math.max(10, Number(c.feedXY) || 150);
    const passes = Math.max(1, Math.ceil(slotsGen.depth / step));
    let L = 0;
    for (const s of slotsGen.slots) {
      if (s.mode === 'centerline') L += Math.hypot(s.x2 - s.x1, s.y2 - s.y1) * (passes + 1);
      else for (const r of s.rings) L += ringLen(r) * passes;
    }
    byOp.slots = (L / feedXY) * 60 + slotsGen.slots.length * 2;
  }
  // outline
  if (outlineGen.loops.length) {
    const c = withTool('outline', 'outline').outline;
    const margin = c.throughMargin ?? cfg.drill.throughMargin ?? 0.2;
    const passes = Math.max(1, Math.ceil((cfg.material.thickness + margin) / Math.max(0.05, c.depthPerPass)));
    let L = 0;
    for (const loop of outlineGen.loops) { for (let i = 1; i < loop.pts.length; i++) L += Math.hypot(loop.pts[i].x - loop.pts[i - 1].x, loop.pts[i].y - loop.pts[i - 1].y); }
    byOp.outline = (L * passes / Math.max(1, c.feedXY)) * 60 + outlineGen.loops.length * passes * 2;
  }
  // dowels
  if (dowelsInfo) {
    const pecks = Math.max(1, Math.ceil(dowelsInfo.depth / Math.max(0.05, dowelsInfo.peck)));
    byOp.dowels = dowelsInfo.holes.length * (2 + pecks * ((dowelsInfo.depth / Math.max(1, dowelsInfo.plungeFeed)) * 60));
  }
  // laser
  if (laserOn) {
    let L = 0;
    for (const line of silkStrokes) for (let i = 1; i < line.length; i++) L += segLen(line[i - 1], line[i]);
    byOp.laser = (L * Math.max(1, cfg.laser.passes) / Math.max(1, cfg.laser.feedXY)) * 60;
  }
  if (bottomLaserOn) {
    let L = 0;
    for (const line of bottomSilkStrokes) for (let i = 1; i < line.length; i++) L += segLen(line[i - 1], line[i]);
    byOp.bottomLaser = (L * Math.max(1, cfg.laser.passes) / Math.max(1, cfg.laser.feedXY)) * 60;
  }
  const total = Object.values(byOp).reduce((a, b) => a + b, 0);
  return { byOp, total };
}

function buildPreview({ origin, board, copperPolys, silkPolys, bottomSilkPolys, iso, drillGen, slotsGen, outlineGen, cfg, laserStrokes, bottomLaserStrokes, dowels, clearingPaths, maskPaths, maskPlunges, maskToolDiameter }) {
  const tx = (x, y) => [round(x - origin.x), round(y - origin.y)];
  const copper = copperPolys.map((ring) => ring.map(([x, y]) => tx(x, y)));
  const silk = (silkPolys || []).map((ring) => ring.map(([x, y]) => tx(x, y)));
  const bottomSilk = (bottomSilkPolys || []).map((ring) => ring.map(([x, y]) => tx(x, y)));
  const laser = (laserStrokes || []).map((line) => line.map(([x, y]) => tx(x, y)));
  const bottomLaser = (bottomLaserStrokes || []).map((line) => line.map(([x, y]) => tx(x, y)));
  const isolation = iso.passes.map((pass) => pass.rings.map((ring) => ring.map(([x, y]) => tx(x, y))));
  const clearing = (clearingPaths || []).map((ring) => ring.map(([x, y]) => tx(x, y)));
  const maskRemoval = (maskPaths || []).map((ring) => ring.map(([x, y]) => tx(x, y)));
  const maskPlungeDots = (maskPlunges || []).map(([x, y]) => { const [px, py] = tx(x, y); return { x: px, y: py, d: maskToolDiameter || 0.3 }; });
  const drills = [];
  for (const g of drillGen.groups) {
    for (let i = 0; i < g.holes.length; i++) {
      const [x, y] = g.holes[i];
      const [px, py] = tx(x, y);
      drills.push({ x: px, y: py, d: g.holeDiameters?.[i] ?? g.bitDiameter });
    }
  }
  const outline = outlineGen.loops.map((loop) => ({
    closed: loop.closed,
    pts: loop.pts.map((p) => {
      const [x, y] = tx(p.x, p.y);
      return { x, y, tab: !!p.tab };
    }),
  }));
  const slots = (slotsGen?.slots || []).map((s) => {
    const [x1, y1] = tx(s.x1, s.y1);
    const [x2, y2] = tx(s.x2, s.y2);
    return { x1, y1, x2, y2, width: s.width };
  });
  return {
    board,
    thickness: cfg.material.thickness,
    copperSide: cfg.stock?.copperSide || 'top',
    copper,
    silk,
    bottomSilk,
    laser,
    bottomLaser,
    dowels: dowels ? dowels.holes.map(([x, y]) => ({ x, y, d: dowels.diameter })) : [],
    isolation,
    clearing,
    maskRemoval,
    maskPlunges: maskPlungeDots,
    drills,
    slots,
    outline,
  };
}

function round(v) {
  return Math.round(v * 1000) / 1000;
}
