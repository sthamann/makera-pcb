// G-code emitter for the Makera Carvera / Carvera Air (Smoothieware / GRBL-style
// dialect: mm, absolute, feed in mm/min, M3/M5 spindle, M6 Tn tool change).
//
// Motion is separated from the file header/footer so the same routines feed both
// the per-tool files and the single combined program (one file, M6 tool changes,
// "load & run").

import { VACUUM_ON_COMMAND, VACUUM_OFF_COMMAND, VACUUM_LINGER_DEFAULT_S } from '../../web/public/machine-commands.js';

const PECK_DEPTH_EPSILON = 1e-4; // mm — avoids a redundant final peck from float noise

function fmt(n) {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
}

class Emitter {
  constructor() {
    this.lines = [];
  }
  raw(s) { this.lines.push(s); return this; }
  comment(s) { this.lines.push(`; ${s}`); return this; }
  g0(x, y, z) { this.lines.push(`G0${coord(x, y, z)}`); return this; }
  g1(x, y, z, f) { this.lines.push(`G1${coord(x, y, z)}${f != null ? ` F${fmt(f)}` : ''}`); return this; }
  toString() { return this.lines.join('\n') + '\n'; }
}

function coord(x, y, z) {
  let s = '';
  if (x != null) s += ` X${fmt(x)}`;
  if (y != null) s += ` Y${fmt(y)}`;
  if (z != null) s += ` Z${fmt(z)}`;
  return s;
}

function makeTransform(origin) {
  if (origin && origin.mirrorX != null) {
    return (x, y) => [origin.mirrorX - (x - origin.x), y - origin.y];
  }
  return (x, y) => [x - origin.x, y - origin.y];
}

function preamble(e) {
  e.raw('G21');
  e.raw('G90');
}

function emitMakeraHeader(e, cfg, meta = null) {
  if (!cfg.gcode?.makeraHeaders) return;
  const stockX = Number(cfg.stock?.sizeX) || 150;
  const stockY = Number(cfg.stock?.sizeY) || 100;
  const stockZ = Number(cfg.material?.thickness) || 1.5;
  e.raw(';@MKR|BEGIN');
  e.raw(';@MKR|SCHEMA|v=1.0.0');
  e.raw(';@MKR|MACHINE|id=CA1|name=Carvera Air');
  e.raw(`;@MKR|STOCK|id=cuboid|length=${fmt(stockX)}|width=${fmt(stockY)}|height=${fmt(stockZ)}|diameter=50`);
  e.raw(`;@MKR|ORIGIN|id=0|type_name=topFrontLeft|x=${fmt(-stockX / 2)}|y=${fmt(-stockY / 2)}|z=${fmt(stockZ / 2)}`);
  e.raw(';@MKR|CAM|id=makera-pcb|name=makera-pcb|v=1.0.0');
  e.raw(';@MKR|UNIT|value=mm');
  e.raw(';@MKR|MAXFEEDRATE|value=3000');

  const seenTools = new Set();
  for (const t of (meta?.tools || [])) {
    if (!t || t.number == null || t.number <= 0 || seenTools.has(t.number)) continue;
    seenTools.add(t.number);
    const label = String(t.label || `T${t.number}`).replace(/[|\r\n]/g, ' ');
    const type = String(t.type || 'endmill').replace(/[|\r\n]/g, ' ');
    const dia = t.diameter != null ? fmt(t.diameter) : '0';
    e.raw(`;@MKR|TOOL|number=${t.number}|name=${label}|type=${type}|diameter=${dia}`);
  }

  const seconds = Math.max(0, Number(meta?.timeSeconds) || 0);
  e.raw(`;@MKR|TIME|seconds=${seconds.toFixed(1)}`);

  const toolpaths = meta?.toolpaths || [{ number: 1, toolNumber: 0, name: 'job' }];
  for (const tp of toolpaths) {
    const name = String(tp.name || 'job').replace(/[|\r\n]/g, ' ');
    e.raw(`;@MKR|TOOLPATH|number=${tp.number}|tool_number=${tp.toolNumber ?? 0}|name=${name}`);
  }
  e.raw(';@MKR|END');
}

function fileHeader(e, title, cfg = null, meta = null, { emitToolpathStart = true, origin = null } = {}) {
  emitMakeraHeader(e, cfg || {}, meta);
  e.comment(`makera-pcb :: ${title}`);
  e.comment(`generated ${new Date().toISOString()}`);
  e.comment('units: mm | absolute | work origin: bottom-left corner of board');
  if (origin && origin.mirrorX != null) {
    e.comment(`mirrored in X for bottom copper (B.Cu) flip around X = ${fmt(origin.mirrorX / 2)} mm`);
  }
  preamble(e);
  if (cfg?.gcode?.makeraHeaders && emitToolpathStart) {
    e.raw(';@MKR|TOOLPATH_START|toolpath_number=1');
  }
}

function parkAndEnd(e, cfg) {
  if (cfg.gcode?.parkG28) {
    e.raw('G28');
  } else {
    e.g0(0, 0, null);
  }
  vacuumOffWithLinger(e, cfg); // machine is parked — dwell, then port off
  e.raw(cfg.gcode?.parkG28 ? 'M02' : 'M30');
}

function isMakeraDialect(cfg) {
  return cfg?.gcode?.dialect === 'makera';
}

function spindleStopCmd(cfg) {
  return isMakeraDialect(cfg) ? 'M05' : 'M5';
}

function spindleOn(e, rpm, cfg = null) {
  const r = Math.round(rpm);
  e.raw(isMakeraDialect(cfg) ? `S${r} M3` : `M3 S${r}`);
  e.raw('G4 P2');
}

// --- external vacuum / air cleaner automation (Carvera Air) -----------------
// M851/M852 switch the Air's external control port (switch.extendout,
// firmware config2.default:173-177) the vacuum/air cleaner hangs on. The
// commands are emitted EXPLICITLY (not via the M331.3 follow-spindle mode) so
// the run-on and the tool-change behaviour stay under our control — and the
// automation works standalone, even when the file runs without the app.
function vacuumEnabled(cfg) {
  return !!cfg.vacuum?.enable;
}

function vacuumOnCmd(cfg) {
  if (cfg.vacuum?.power != null && Number.isFinite(Number(cfg.vacuum.power))) {
    const p = Math.max(0, Math.min(100, Math.round(Number(cfg.vacuum.power))));
    return `${VACUUM_ON_COMMAND} S${p}`;
  }
  return VACUUM_ON_COMMAND;
}

function emitVacuumOff(e, cfg) {
  if (cfg.vacuum?.syncM400) e.raw('M400');
  e.raw(VACUUM_OFF_COMMAND);
}

function vacuumOn(e, cfg) {
  if (!vacuumEnabled(cfg)) return;
  if (cfg.vacuum?.syncM400) e.raw('M400');
  e.raw(vacuumOnCmd(cfg)); // external port on — vacuum runs while cutting
}

// Program-end run-on: park first (M5 + safe Z + origin), then dwell so the
// vacuum keeps clearing dust, then switch the port off. G4 P is DECIMAL
// SECONDS on the Carvera (grbl_mode, Robot.cpp:542-546 + Kernel.cpp:160).
function vacuumOffWithLinger(e, cfg) {
  if (!vacuumEnabled(cfg)) return;
  const linger = Math.max(0, Number(cfg.vacuum?.lingerSec ?? VACUUM_LINGER_DEFAULT_S));
  e.comment(`vacuum run-on ${fmt(linger)} s, then external port off`);
  if (linger > 0) e.raw(`G4 P${fmt(linger)}`);
  emitVacuumOff(e, cfg);
}

// Firmware requires spindle off before M6; each M6 pauses for the swap and runs
// automatic tool-length measurement on the Carvera Air.
function emitToolChange(e, tool, cfg = null) {
  if (!tool || tool.number == null) return;
  e.raw(spindleStopCmd(cfg));
  e.comment(
    `Tool change T${tool.number}${tool.label ? ' (' + tool.label + ')' : ''} — pause, insert tool, resume for auto length measurement`,
  );
  e.raw(isMakeraDialect(cfg) ? `T${tool.number} M6` : `M6 T${tool.number}`);
}

function outlineTotalDepth(cfg) {
  const margin = cfg.outline.throughMargin ?? cfg.drill.throughMargin ?? 0.2;
  return cfg.material.thickness + margin;
}

function outlineTabFloor(cfg) {
  return -(cfg.material.thickness - cfg.outline.tabHeight);
}

function footer(e, cfg) {
  e.raw(spindleStopCmd(cfg));
  e.g0(null, null, cfg.safeZ);
  parkAndEnd(e, cfg);
}

// --- motion (no header/footer/spindle) -------------------------------------

export function emitIsolationMotion(e, iso, cfg, origin, opts = {}) {
  const tx = makeTransform(origin);
  const z = -Math.abs(cfg.isolation.cutDepth);
  let useSafeApproach = opts.safeFirstApproach !== false;
  for (const pass of iso.passes) {
    e.comment(`isolation pass ${pass.index + 1} @ offset ${pass.offset.toFixed(3)} mm`);
    for (const ring of pass.rings) {
      if (ring.length < 2) continue;
      const [sx, sy] = tx(ring[0][0], ring[0][1]);
      const approachZ = useSafeApproach ? cfg.safeZ : cfg.travelZ;
      e.g0(null, null, approachZ);
      e.g0(sx, sy, null);
      e.g1(null, null, z, cfg.isolation.plungeFeed);
      for (let i = 1; i < ring.length; i++) {
        const [px, py] = tx(ring[i][0], ring[i][1]);
        e.g1(px, py, null, cfg.isolation.feedXY);
      }
      e.g1(sx, sy, null, cfg.isolation.feedXY);
      e.g0(null, null, cfg.travelZ);
      useSafeApproach = false;
    }
  }
}

export function emitClearingMotion(e, clearing, cfg, origin, opts = {}) {
  const tx = makeTransform(origin);
  const z = -Math.abs(cfg.clearing.cutDepth);
  let useSafeApproach = opts.safeFirstApproach !== false;
  for (const ring of clearing.paths) {
    if (ring.length < 3) continue;
    const [sx, sy] = tx(ring[0][0], ring[0][1]);
    const approachZ = useSafeApproach ? cfg.safeZ : cfg.travelZ;
    e.g0(null, null, approachZ);
    e.g0(sx, sy, null);
    e.g1(null, null, z, cfg.clearing.plungeFeed);
    for (let i = 1; i < ring.length; i++) {
      const [px, py] = tx(ring[i][0], ring[i][1]);
      e.g1(px, py, null, cfg.clearing.feedXY);
    }
    e.g1(sx, sy, null, cfg.clearing.feedXY);
    e.g0(null, null, cfg.travelZ);
    useSafeApproach = false;
  }
}

// Solder-mask removal: pocket-clear each pad region at a shallow depth (through
// the thin mask to the copper), plus a plunge for pads smaller than the bit.
// The whole pad set is traced `passes` times in one program — the cured mask
// is uneven, so a single pass often leaves residue (this replaces re-running
// the job by hand). Each pad is re-plunged and re-traced every pass.
export function emitMaskMotion(e, mask, cfg, origin, opts = {}) {
  const tx = makeTransform(origin);
  const sm = cfg.solderMask || {};
  const z = -Math.abs(mask.cutDepth ?? sm.cutDepth ?? 0.05);
  const feedXY = sm.feedXY ?? 200;
  const plungeFeed = sm.plungeFeed ?? 60;
  const passes = Math.max(1, Math.round(sm.passes ?? 1));
  let useSafeApproach = opts.safeFirstApproach !== false;
  for (let pass = 0; pass < passes; pass++) {
    if (passes > 1) e.comment(`mask pass ${pass + 1} / ${passes}`);
    for (const ring of mask.paths) {
      if (ring.length < 3) continue;
      const [sx, sy] = tx(ring[0][0], ring[0][1]);
      e.g0(null, null, useSafeApproach ? cfg.safeZ : cfg.travelZ);
      e.g0(sx, sy, null);
      e.g1(null, null, z, plungeFeed);
      for (let i = 1; i < ring.length; i++) {
        const [px, py] = tx(ring[i][0], ring[i][1]);
        e.g1(px, py, null, feedXY);
      }
      e.g1(sx, sy, null, feedXY);
      e.g0(null, null, cfg.travelZ);
      useSafeApproach = false;
    }
    for (const [px0, py0] of (mask.plunges || [])) {
      const [x, y] = tx(px0, py0);
      e.g0(null, null, useSafeApproach ? cfg.safeZ : cfg.travelZ);
      e.g0(x, y, null);
      e.g1(null, null, z, plungeFeed);
      e.g0(null, null, cfg.travelZ);
      useSafeApproach = false;
    }
  }
}

function emitPeckHole(e, x, y, depth, cfg) {
  const peck = Math.max(0.05, cfg.drill.peck);
  const retract = cfg.travelZ;
  const reengage = 0.2;
  e.g0(null, null, cfg.safeZ);
  e.g0(x, y, null);
  let z = 0;
  let first = true;
  while (z > -depth + PECK_DEPTH_EPSILON) {
    const znext = Math.max(-depth, z - peck);
    e.g0(null, null, first ? retract : z + reengage);
    e.g1(null, null, znext, cfg.drill.plungeFeed);
    e.g0(null, null, retract);
    z = znext;
    first = false;
  }
}

function emitFullCircle(e, cx, cy, r, z, feedXY, segs) {
  for (let s = 1; s <= segs; s++) {
    const a = (2 * Math.PI * s) / segs;
    e.g1(cx + r * Math.cos(a), cy + r * Math.sin(a), z, feedXY);
  }
}

function emitHelicalHole(e, x, y, targetDia, bitDia, depth, cfg) {
  const orbitR = (targetDia - bitDia) / 2;
  if (orbitR <= 1e-4) {
    emitPeckHole(e, x, y, depth, cfg);
    return;
  }

  const stepdown = Math.max(0.05, Number(cfg.drill.millStepdown) || 0.3);
  const feedXY = Math.max(10, Number(cfg.drill.millFeedXY) || 200);
  const plungeFeed = Math.max(10, Number(cfg.drill.plungeFeed) || 60);
  const segs = Math.max(12, Math.round(Number(cfg.drill.millSegments) || 24));
  const maxStepover = Math.max(0.05, bitDia * 0.45);

  // Build radial rings so large holes clear out completely instead of leaving a loose center plug.
  const radii = [];
  if (orbitR <= maxStepover) {
    radii.push(orbitR);
  } else {
    let r = maxStepover;
    while (r < orbitR - 1e-4) {
      radii.push(r);
      r += maxStepover;
    }
    radii.push(orbitR);
  }

  const r0 = radii[0];
  e.comment(`helical pocket d=${fmt(targetDia)} mm (bit=${fmt(bitDia)} mm, orbitR=${fmt(orbitR)} mm, rings=${radii.length})`);
  e.g0(null, null, cfg.safeZ);
  e.g0(x + r0, y, null);
  e.g0(null, null, cfg.travelZ);
  e.g1(null, null, 0, plungeFeed);

  if (radii.length === 1) {
    // Small hole: single continuous helical ramp from 0 to -depth, then flat cleanup circle.
    let z = 0;
    while (z > -depth + PECK_DEPTH_EPSILON) {
      const znext = Math.max(-depth, z - stepdown);
      for (let s = 1; s <= segs; s++) {
        const frac = s / segs;
        const a = 2 * Math.PI * frac;
        const zs = z + (znext - z) * frac;
        e.g1(x + r0 * Math.cos(a), y + r0 * Math.sin(a), zs, feedXY);
      }
      z = znext;
    }
    emitFullCircle(e, x, y, r0, -depth, feedXY, segs);
  } else {
    // Large hole: per Z slice, helical ramp on inner ring then expand outward to full diameter.
    let z = 0;
    while (z > -depth + PECK_DEPTH_EPSILON) {
      const znext = Math.max(-depth, z - stepdown);
      for (let s = 1; s <= segs; s++) {
        const frac = s / segs;
        const a = 2 * Math.PI * frac;
        const zs = z + (znext - z) * frac;
        e.g1(x + r0 * Math.cos(a), y + r0 * Math.sin(a), zs, feedXY);
      }
      for (let ri = 1; ri < radii.length; ri++) {
        const rr = radii[ri];
        e.g1(x + rr, y, null, feedXY);
        emitFullCircle(e, x, y, rr, znext, feedXY, segs);
      }
      z = znext;
      if (z > -depth + PECK_DEPTH_EPSILON) {
        e.g1(x + r0, y, null, feedXY);
      }
    }
  }

  e.g1(x, y, null, feedXY); // lead out off hole wall before retract
  e.g0(null, null, cfg.travelZ);
}

export function emitDrillMotion(e, group, cfg, origin) {
  const tx = makeTransform(origin);
  const depth = group.depth;
  if (group.strategy === 'mill') {
    for (let i = 0; i < group.holes.length; i++) {
      const [hx, hy] = group.holes[i];
      const [x, y] = tx(hx, hy);
      const targetDia = group.holeDiameters?.[i] ?? group.nominalDiameter;
      emitHelicalHole(e, x, y, targetDia, group.bitDiameter, depth, cfg);
    }
    return;
  }
  for (const [hx, hy] of group.holes) {
    const [x, y] = tx(hx, hy);
    emitPeckHole(e, x, y, depth, cfg);
  }
}

export function emitSlotMotion(e, slotsGen, cfg, origin) {
  const tx = makeTransform(origin);
  const depth = slotsGen.depth;
  const step = Math.max(0.05, Number(cfg.slots?.depthPerPass) || 0.3);
  const feedXY = Math.max(10, Number(cfg.slots?.feedXY) || 150);
  const plungeFeed = Math.max(10, Number(cfg.slots?.plungeFeed) || 60);

  for (const slot of slotsGen.slots) {
    if (slot.mode === 'centerline') {
      const [x1, y1] = tx(slot.x1, slot.y1);
      const [x2, y2] = tx(slot.x2, slot.y2);
      e.comment(`slot width=${fmt(slot.width)} mm (centerline ramp)`);
      e.g0(null, null, cfg.safeZ);
      e.g0(x1, y1, null);
      e.g0(null, null, cfg.travelZ);
      e.g1(null, null, 0, plungeFeed);
      let z = 0;
      let atEnd = false;
      while (z > -depth + PECK_DEPTH_EPSILON) {
        z = Math.max(-depth, z - step);
        if (!atEnd) e.g1(x2, y2, z, feedXY);
        else e.g1(x1, y1, z, feedXY);
        atEnd = !atEnd;
      }
      // Flat cleanup pass along full slot length at final depth
      if (!atEnd) e.g1(x2, y2, -depth, feedXY);
      else e.g1(x1, y1, -depth, feedXY);
      e.g0(null, null, cfg.travelZ);
    } else if (slot.rings.length) {
      const ring0 = slot.rings[0];
      const [sx, sy] = tx(ring0[0][0], ring0[0][1]);
      const [mx, my] = tx((slot.x1 + slot.x2) / 2, (slot.y1 + slot.y2) / 2);
      e.comment(`slot width=${fmt(slot.width)} mm (pocket, ${slot.rings.length} rings)`);
      e.g0(null, null, cfg.safeZ);
      e.g0(sx, sy, null);
      e.g0(null, null, cfg.travelZ);
      e.g1(null, null, 0, plungeFeed);

      let zPrev = 0;
      while (zPrev > -depth + PECK_DEPTH_EPSILON) {
        const zCur = Math.max(-depth, zPrev - step);
        // Ramp smoothly down around the innermost ring to avoid plunge shocks
        for (let i = 1; i < ring0.length; i++) {
          const frac = i / ring0.length;
          const [px, py] = tx(ring0[i][0], ring0[i][1]);
          e.g1(px, py, zPrev + (zCur - zPrev) * frac, feedXY);
        }
        e.g1(sx, sy, zCur, feedXY);
        // Finish innermost ring flat at zCur
        for (let i = 1; i < ring0.length; i++) {
          const [px, py] = tx(ring0[i][0], ring0[i][1]);
          e.g1(px, py, zCur, feedXY);
        }
        e.g1(sx, sy, zCur, feedXY);
        // Expand outward through remaining stadium rings at zCur
        for (let ri = 1; ri < slot.rings.length; ri++) {
          const ring = slot.rings[ri];
          const [rx0, ry0] = tx(ring[0][0], ring[0][1]);
          e.g1(rx0, ry0, null, feedXY);
          for (let i = 1; i < ring.length; i++) {
            const [px, py] = tx(ring[i][0], ring[i][1]);
            e.g1(px, py, null, feedXY);
          }
          e.g1(rx0, ry0, null, feedXY);
        }
        zPrev = zCur;
        if (zPrev > -depth + PECK_DEPTH_EPSILON) {
          e.g1(sx, sy, null, feedXY);
        }
      }
      e.g1(mx, my, null, feedXY); // lead out off wall before retract
      e.g0(null, null, cfg.travelZ);
    }
  }
}

export function emitOutlineMotion(e, outline, cfg, origin) {
  const tx = makeTransform(origin);
  const totalDepth = outlineTotalDepth(cfg);
  const tabFloor = outlineTabFloor(cfg);
  const step = Math.max(0.05, cfg.outline.depthPerPass);

  for (const loop of outline.loops) {
    if (!loop.pts.length) continue;
    const first = loop.pts[0];
    const [fx, fy] = tx(first.x, first.y);
    let zt = -step;
    let done = false;
    while (!done) {
      if (zt <= -totalDepth) { zt = -totalDepth; done = true; }
      e.comment(`outline pass to Z${fmt(zt)}`);
      e.g0(null, null, cfg.safeZ);
      e.g0(fx, fy, null);
      const zStart = first.tab && zt < tabFloor ? tabFloor : zt;
      e.g1(null, null, zStart, cfg.outline.plungeFeed);
      for (let i = 1; i < loop.pts.length; i++) {
        const p = loop.pts[i];
        const [px, py] = tx(p.x, p.y);
        const z = p.tab && zt < tabFloor ? tabFloor : zt;
        e.g1(px, py, z, cfg.outline.feedXY);
      }
      if (loop.closed) {
        const zc = first.tab && zt < tabFloor ? tabFloor : zt;
        e.g1(fx, fy, zc, cfg.outline.feedXY);
      }
      zt -= step;
    }
    e.g0(null, null, cfg.safeZ);
  }
}

// --- per-tool files --------------------------------------------------------

function singleToolMeta(tool, name, type, diameter, meta) {
  if (meta) return meta;
  const num = tool?.number ?? 0;
  return {
    tools: num > 0 ? [{ number: num, label: tool?.label || `${type} ${fmt(diameter)}mm`, type, diameter }] : [],
    toolpaths: [{ number: 1, toolNumber: num, name }],
    timeSeconds: 0,
  };
}

export function isolationGcode(iso, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  fileHeader(
    e,
    `isolation (${iso.passes.length} pass, tool width ${iso.toolWidth.toFixed(3)} mm)`,
    cfg,
    singleToolMeta(tool, 'isolation', cfg.isolation.tool === 'endmill' ? 'endmill' : 'vbit', iso.toolWidth, meta),
    { origin },
  );
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, tool?.rpm ?? cfg.isolation.rpm, cfg);
  vacuumOn(e, cfg);
  emitIsolationMotion(e, iso, cfg, origin, { safeFirstApproach: true });
  footer(e, cfg);
  return e.toString();
}

export function clearingGcode(clearing, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  fileHeader(
    e,
    `copper clearing (corn bit ${clearing.toolDiameter.toFixed(2)} mm, ${clearing.paths.length} rings)`,
    cfg,
    singleToolMeta(tool, 'clearing', 'endmill', clearing.toolDiameter, meta),
    { origin },
  );
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, tool?.rpm ?? cfg.clearing.rpm, cfg);
  vacuumOn(e, cfg);
  emitClearingMotion(e, clearing, cfg, origin, { safeFirstApproach: true });
  footer(e, cfg);
  return e.toString();
}

export function maskGcode(mask, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  const n = mask.paths.length + (mask.plunges?.length || 0);
  const passes = Math.max(1, Math.round(cfg.solderMask?.passes ?? 1));
  fileHeader(
    e,
    `solder-mask removal (${mask.toolDiameter.toFixed(2)} mm mask tool, ${n} pads, ${passes}× pass)`,
    cfg,
    singleToolMeta(tool, 'soldermask_removal', 'vbit', mask.toolDiameter, meta),
    { origin },
  );
  // Mirrors Makera's own LED example (CopperCAM "PCB-UV-MASK(PART2)"): the UV
  // solder-mask bit is loaded via a normal M6 tool change WITH automatic tool-
  // length measurement — the reference file does exactly `T5 M06` — then the
  // pad openings are traced once at a shallow depth. Z0 is the copper surface
  // from the isolation step; M6 measures the mask tool against that same zero,
  // so the cut depth is repeatable (no fragile manual paper-zeroing).
  e.comment('Apply & cure the UV mask before running this step.');
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg); // M5 + M6 Tn (pause, insert mask tool, auto length measure)
  spindleOn(e, tool?.rpm ?? cfg.solderMask?.rpm ?? 6000, cfg);
  vacuumOn(e, cfg);
  emitMaskMotion(e, mask, cfg, origin, { safeFirstApproach: true });
  footer(e, cfg);
  return e.toString();
}

export function drillGcode(group, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  const isMill = group.strategy === 'mill';
  const title = isMill
    ? `helical mill holes (bit ${group.bitDiameter.toFixed(2)} mm, ${group.holes.length} holes)`
    : `drill ${group.bitDiameter.toFixed(2)} mm (${group.holes.length} holes)`;
  fileHeader(
    e,
    title,
    cfg,
    singleToolMeta(
      tool,
      isMill ? `mill_holes_${group.bitDiameter.toFixed(2)}mm` : `drill_${group.bitDiameter.toFixed(2)}mm`,
      isMill ? 'endmill' : 'drill',
      group.bitDiameter,
      meta,
    ),
    { origin },
  );
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, tool?.rpm ?? (isMill ? (cfg.drill.millRpm ?? cfg.drill.rpm) : cfg.drill.rpm), cfg);
  vacuumOn(e, cfg);
  emitDrillMotion(e, group, cfg, origin);
  footer(e, cfg);
  return e.toString();
}

export function slotGcode(slotsGen, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  fileHeader(e, `routed slots (cutter ${slotsGen.cutterDiameter.toFixed(2)} mm, ${slotsGen.slots.length} slot(s))`, cfg, singleToolMeta(tool, 'slots', 'endmill', slotsGen.cutterDiameter, meta), { origin });
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, tool?.rpm ?? cfg.slots?.rpm ?? 12000, cfg);
  vacuumOn(e, cfg);
  emitSlotMotion(e, slotsGen, cfg, origin);
  footer(e, cfg);
  return e.toString();
}

export function dowelGcode(dowels, cfg, tool = null, meta = null) {
  const e = new Emitter();
  const dia = Number(dowels.diameter ?? cfg.dowels?.diameter ?? 2.0);
  const depth = Number(dowels.depth ?? cfg.dowels?.depth ?? 8.0);
  const peck = Math.max(0.05, Number(dowels.peck ?? cfg.dowels?.peck ?? 1.0));
  const plungeFeed = Math.max(10, Number(dowels.plungeFeed ?? cfg.dowels?.plungeFeed ?? 200));
  const rpm = tool?.rpm ?? Number(dowels.rpm ?? cfg.dowels?.rpm ?? 10000);
  fileHeader(e, `alignment dowel pins ${dia.toFixed(2)} mm (${dowels.holes.length} holes, depth ${depth.toFixed(2)} mm)`, cfg, singleToolMeta(tool, 'dowels', 'drill', dia, meta));
  e.comment('Drill symmetric alignment holes through the blank into the wasteboard before flipping.');
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, rpm, cfg);
  vacuumOn(e, cfg);
  const dowelCfg = { ...cfg, drill: { ...cfg.drill, peck, plungeFeed } };
  emitDrillMotion(e, { depth, holes: dowels.holes }, dowelCfg, { x: 0, y: 0 });
  footer(e, cfg);
  return e.toString();
}

export function outlineGcode(outline, cfg, origin, tool = null, meta = null) {
  const e = new Emitter();
  fileHeader(
    e,
    `outline (cutter ${outline.cutterDiameter.toFixed(2)} mm, ${cfg.outline.tabs} tabs)`,
    cfg,
    singleToolMeta(tool, 'outline', 'endmill', outline.cutterDiameter, meta),
    { origin },
  );
  e.g0(null, null, cfg.safeZ);
  emitToolChange(e, tool, cfg);
  spindleOn(e, tool?.rpm ?? cfg.outline.rpm, cfg);
  vacuumOn(e, cfg);
  emitOutlineMotion(e, outline, cfg, origin);
  footer(e, cfg);
  return e.toString();
}

// --- laser silkscreen engraving -------------------------------------------

// strokes: array of polylines (mm) = silkscreen centre lines. Emits Carvera
// laser-mode G-code: M321 (enter, drops tool + calibrates focus), engrave at
// Z0 focus plane with M3, G1 + S power, explicit G1 S0 blanking between strokes
// (G0 = laser off travel), M5, M322 (exit).
export function laserGcode(strokes, cfg, origin, meta = null) {
  const tx = makeTransform(origin);
  const e = new Emitter();
  fileHeader(
    e,
    `silkscreen laser (${strokes.length} paths, ${cfg.laser.passes} pass)`,
    cfg,
    meta || { tools: [], toolpaths: [{ number: 1, toolNumber: 0, name: 'silkscreen_laser' }], timeSeconds: 0 },
    { origin },
  );
  e.comment('Wear laser goggles. Laser focus plane is Z0 after M321 calibration.');
  e.raw('M321'); // enter laser mode (raises Z, drops any tool, calibrates focus offset)
  // No spindle in laser mode — the vacuum still collects engraving fumes/dust
  // (own config switch: cfg.vacuum.laser, default on).
  if (vacuumEnabled(cfg) && cfg.vacuum?.laser !== false) vacuumOn(e, cfg);
  e.raw('G0 Z0'); // move to laser focus plane
  e.raw('M3'); // arm laser output for Smoothieware / Carvera Air
  const s = Math.max(0, Math.min(1, cfg.laser.power));
  for (let pass = 0; pass < Math.max(1, cfg.laser.passes); pass++) {
    e.comment(`laser pass ${pass + 1}`);
    for (const line of strokes) {
      if (line.length < 2) continue;
      const [sx, sy] = tx(line[0][0], line[0][1]);
      e.g0(sx, sy, null); // laser OFF travel
      for (let i = 1; i < line.length; i++) {
        const [px, py] = tx(line[i][0], line[i][1]);
        e.raw(`G1 X${fmtN(px)} Y${fmtN(py)} F${fmtN(cfg.laser.feedXY)} S${s}`); // laser ON
      }
      e.raw('G1 S0'); // explicit laser blanking before next travel move
    }
  }
  e.raw(spindleStopCmd(cfg)); // disable laser before exiting laser mode
  e.raw('M322'); // exit laser mode
  e.raw(spindleStopCmd(cfg)); // ensure output is off after exiting laser mode (matches Makera Studio)
  e.g0(null, null, cfg.safeZ);
  if (cfg.gcode?.parkG28) e.raw('G28');
  else e.g0(0, 0, null);
  if (vacuumEnabled(cfg) && cfg.vacuum?.laser !== false) vacuumOffWithLinger(e, cfg);
  e.raw(cfg.gcode?.parkG28 ? 'M02' : 'M30');
  return e.toString();
}

function fmtN(n) {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
}

// --- combined single program with M6 tool changes -------------------------

// steps: ordered array of
//   { kind:'isolation', iso, tool, cfg }
//   { kind:'clearing', clearing, tool, cfg }
//   { kind:'drill', group, tool, cfg }
//   { kind:'outline', outline, tool, cfg }
// tool: { number, label, rpm }; cfg: effective per-step config (feeds
// come from the assigned tool where set).
export function combinedGcode(steps, cfg, origin, meta = null) {
  const e = new Emitter();
  const combinedMeta = meta || {
    tools: steps.map((s) => ({
      number: s.tool?.number,
      label: s.tool?.label || s.title,
      type: s.kind === 'drill' ? (s.group?.strategy === 'mill' ? 'endmill' : 'drill') : (s.kind === 'isolation' ? (cfg.isolation.tool === 'endmill' ? 'endmill' : 'vbit') : 'endmill'),
      diameter: s.kind === 'isolation' ? s.iso?.toolWidth
        : s.kind === 'clearing' ? s.clearing?.toolDiameter
        : s.kind === 'drill' ? s.group?.bitDiameter
        : s.kind === 'slots' ? s.slots?.cutterDiameter
        : s.outline?.cutterDiameter,
    })),
    toolpaths: steps.map((s, i) => ({ number: i + 1, toolNumber: s.tool?.number ?? 0, name: s.title || s.kind })),
    timeSeconds: 0,
  };
  fileHeader(e, 'full job (isolation → drill → outline, M6 tool changes)', cfg, combinedMeta, { emitToolpathStart: false, origin });
  e.comment('Each M6 pauses for the tool and runs auto tool-length measurement.');
  e.g0(null, null, cfg.safeZ);

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const t = step.tool;
    const scfg = step.cfg || cfg;
    if (cfg.gcode?.makeraHeaders) e.raw(`;@MKR|TOOLPATH_START|toolpath_number=${i + 1}`);
    e.raw(spindleStopCmd(cfg));
    // Optional: switch the vacuum off while the machine waits at the change
    // position (hands near the spindle); back on with the next spindle start.
    if (vacuumEnabled(cfg) && cfg.vacuum?.pauseToolChange) emitVacuumOff(e, cfg);
    e.comment(`--- ${step.title} · Tool T${t.number}${t.label ? ' (' + t.label + ')' : ''} ---`);
    e.raw(isMakeraDialect(cfg) ? `T${t.number} M6` : `M6 T${t.number}`);
    spindleOn(e, t.rpm, cfg);
    vacuumOn(e, cfg);
    const motionOpts = { safeFirstApproach: true };
    if (step.kind === 'isolation') emitIsolationMotion(e, step.iso, scfg, origin, motionOpts);
    else if (step.kind === 'clearing') emitClearingMotion(e, step.clearing, scfg, origin, motionOpts);
    else if (step.kind === 'drill') emitDrillMotion(e, step.group, scfg, origin);
    else if (step.kind === 'slots') emitSlotMotion(e, step.slots, scfg, origin);
    else if (step.kind === 'outline') emitOutlineMotion(e, step.outline, scfg, origin);
    e.g0(null, null, scfg.safeZ);
  }

  footer(e, cfg);
  return e.toString();
}

// Test helpers — tab plateau Z and outline depth math.
export { outlineTotalDepth, outlineTabFloor, PECK_DEPTH_EPSILON };
