// Drilling toolpaths. Groups holes by (optionally remapped) diameter and
// orders each group with a simple nearest-neighbour tour to shorten travel.

export function generateDrill(drills, cfg) {
  const material = cfg.material.thickness;
  const depth = material + cfg.drill.throughMargin;
  const remap = new Map((cfg.drill.remap || []).map((r) => [round3(r.from), r.to]));

  const groups = [];
  const merged = []; // [{ tool, nominalDiameter, bitDiameter, holes }]
  const usedTools = new Set();
  const slotWarnings = [];
  const MERGE_TOL = 0.005; // mm — combine duplicate/near-identical tools (e.g. 0.3048 & 0.3050 mm)

  if (cfg.drill.strategy === 'mill') {
    const millDia = Math.max(0.1, Number(cfg.drill.millDiameter) || 0.8);
    const allHoles = [];
    const undersized = new Set();

    for (const d of drills) {
      const effDia = remap.get(round3(d.diameter)) ?? d.diameter;
      if (d.slots && d.slots.length && cfg.slots?.enable === false) {
        slotWarnings.push(
          `Tool ${d.tool} (${d.diameter.toFixed(2)} mm) has ${d.slots.length} slot(s); slots are not drilled and must be routed separately.`,
        );
      }
      if (!d.holes.length) continue;
      if (effDia < millDia - 1e-6) {
        undersized.add(round3(effDia));
      }
      for (const h of d.holes) {
        allHoles.push({ x: h.x, y: h.y, diameter: effDia });
      }
    }

    if (undersized.size) {
      const list = [...undersized].sort((a, b) => a - b).map((v) => `${v.toFixed(2)} mm`).join(', ');
      throw new RangeError(
        `Hole diameter(s) ${list} are smaller than drill.millDiameter (${millDia.toFixed(2)} mm). Configure a smaller milling bit; no program was generated.`,
      );
    }

    if (allHoles.length) {
      const ordered = orderNearestPoints(allHoles);
      groups.push({
        tool: 'T_MILL',
        strategy: 'mill',
        nominalDiameter: millDia,
        bitDiameter: millDia,
        depth,
        holes: ordered.map((h) => [h.x, h.y]),
        holeDiameters: ordered.map((h) => h.diameter),
        targetDiameters: [...new Set(ordered.map((h) => round3(h.diameter)))].sort((a, b) => a - b),
      });
    }

    return { groups, depth, warnings: slotWarnings };
  }

  for (const d of drills) {
    const effDia = remap.get(round3(d.diameter)) ?? d.diameter;
    if (d.slots && d.slots.length && cfg.slots?.enable === false) {
      slotWarnings.push(
        `Tool ${d.tool} (${d.diameter.toFixed(2)} mm) has ${d.slots.length} slot(s); slots are not drilled and must be routed separately.`,
      );
    }
    if (!d.holes.length) continue;

    let entry = merged.find((g) => Math.abs(g.bitDiameter - effDia) <= MERGE_TOL);
    if (!entry) {
      let toolKey = d.tool;
      let suffix = 2;
      while (usedTools.has(toolKey)) {
        toolKey = `${d.tool}_${suffix++}`;
      }
      usedTools.add(toolKey);
      entry = {
        tool: toolKey,
        nominalDiameter: d.diameter,
        bitDiameter: effDia,
        holes: [],
      };
      merged.push(entry);
    }
    for (const h of d.holes) entry.holes.push([h.x, h.y]);
  }

  for (const entry of merged) {
    groups.push({
      tool: entry.tool,
      nominalDiameter: entry.nominalDiameter,
      bitDiameter: entry.bitDiameter,
      depth,
      holes: orderNearest(entry.holes),
    });
  }

  return { groups, depth, warnings: slotWarnings };
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function orderNearest(points) {
  if (points.length <= 2) return points;
  const remaining = points.slice();
  const path = [remaining.shift()];
  while (remaining.length) {
    const last = path[path.length - 1];
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const dx = remaining[i][0] - last[0];
      const dy = remaining[i][1] - last[1];
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    path.push(remaining.splice(best, 1)[0]);
  }
  return path;
}

function orderNearestPoints(points) {
  if (points.length <= 2) return points;
  const remaining = points.slice();
  const path = [remaining.shift()];
  while (remaining.length) {
    const last = path[path.length - 1];
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const dx = remaining[i].x - last.x;
      const dy = remaining[i].y - last.y;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    path.push(remaining.splice(best, 1)[0]);
  }
  return path;
}
