// Routed slot milling toolpaths for Excellon slots (G85 and M15/M16).
//
// Each slot is either milled along its centre line (when the cutter matches the
// slot width) or pocket-cleared using concentric stadium (capsule) rings from
// inside out so no thin core sliver breaks loose inside the slot.

export function generateSlots(drills, cfg) {
  const sCfg = cfg.slots || {};
  const material = cfg.material.thickness;
  const throughMargin = sCfg.throughMargin ?? cfg.drill?.throughMargin ?? 0.3;
  const depth = material + throughMargin;
  const cutterDiameter = Math.max(0.1, Number(sCfg.cutterDiameter) || 0.8);
  const remap = new Map((cfg.drill?.remap || []).map((r) => [round3(r.from), r.to]));
  const maxStepover = Math.max(0.05, cutterDiameter * 0.45);

  const slots = [];
  const warnings = [];

  for (const d of (drills || [])) {
    if (!d.slots || !d.slots.length) continue;
    const width = remap.get(round3(d.diameter)) ?? d.diameter;
    if (width < cutterDiameter - 0.02) {
      warnings.push(
        `Slot width ${width.toFixed(2)} mm is narrower than slots.cutterDiameter (${cutterDiameter.toFixed(2)} mm); configure a smaller slots.cutterDiameter to mill it.`,
      );
      continue;
    }

    for (const s of d.slots) {
      const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
      if (len < 1e-4) continue;
      const orbitR = Math.max(0, (width - cutterDiameter) / 2);
      if (orbitR <= 0.01) {
        slots.push({
          x1: s.x1,
          y1: s.y1,
          x2: s.x2,
          y2: s.y2,
          width,
          mode: 'centerline',
          rings: [],
        });
      } else {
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
        const rings = radii.map((r) => buildStadiumRing(s.x1, s.y1, s.x2, s.y2, r));
        slots.push({
          x1: s.x1,
          y1: s.y1,
          x2: s.x2,
          y2: s.y2,
          width,
          mode: 'pocket',
          rings,
        });
      }
    }
  }

  return {
    slots: orderSlotsNearest(slots),
    cutterDiameter,
    depth,
    warnings,
  };
}

export function buildStadiumRing(x1, y1, x2, y2, r, arcSegs = 12) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  const ux = dx / len;
  const uy = dy / len;
  const baseAngle = Math.atan2(uy, ux);
  const pts = [];

  // Semicircle around end (x2, y2): from -90° to +90° relative to slot axis
  for (let i = 0; i <= arcSegs; i++) {
    const a = baseAngle - Math.PI / 2 + (Math.PI * i) / arcSegs;
    pts.push([x2 + r * Math.cos(a), y2 + r * Math.sin(a)]);
  }
  // Semicircle around start (x1, y1): from +90° to +270° relative to slot axis
  for (let i = 0; i <= arcSegs; i++) {
    const a = baseAngle + Math.PI / 2 + (Math.PI * i) / arcSegs;
    pts.push([x1 + r * Math.cos(a), y1 + r * Math.sin(a)]);
  }
  return pts;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function orderSlotsNearest(slots) {
  if (slots.length <= 2) return slots;
  const remaining = slots.slice();
  const out = [remaining.shift()];
  while (remaining.length) {
    const last = out[out.length - 1];
    const lx = (last.x1 + last.x2) / 2;
    const ly = (last.y1 + last.y2) / 2;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const mx = (remaining[i].x1 + remaining[i].x2) / 2;
      const my = (remaining[i].y1 + remaining[i].y2) / 2;
      const d = (mx - lx) * (mx - lx) + (my - ly) * (my - ly);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    out.push(remaining.splice(best, 1)[0]);
  }
  return out;
}
