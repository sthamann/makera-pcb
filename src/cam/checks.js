// Manufacturability checks for isolation milling.

import { offsetClosed, outerContourCount, boundingBox } from '../geometry/clipper.js';
import { isolationToolWidth } from '../config.js';
import { boardFitsStock } from '../../web/public/stock-fit.js';

// Estimate the smallest copper-to-copper gap by growing the copper outward and
// finding the offset at which two separate islands first merge. Merges are
// monotonic in the offset amount, so a binary search converges quickly.
export function estimateMinCopperGap(copperPolys, maxCheck = 1.5) {
  const initial = outerContourCount(copperPolys);
  if (initial <= 1) return { gap: null, islands: initial };

  const mergesAt = (delta) => outerContourCount(offsetClosed(copperPolys, delta)) < initial;

  // If even the largest probe does not merge anything, the gap is > 2*maxCheck.
  if (!mergesAt(maxCheck)) return { gap: 2 * maxCheck, islands: initial, atLeast: true };

  let lo = 0;
  let hi = maxCheck;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (mergesAt(mid)) hi = mid;
    else lo = mid;
  }
  return { gap: 2 * hi, islands: initial };
}

export function runChecks({ copperPolys, drill, slots = null, outline, cfg, boardBounds, placement = null, dowels = null }) {
  const messages = [];
  const add = (level, text) => messages.push({ level, text });

  const toolWidth = isolationToolWidth(cfg.isolation);
  const { gap, islands, atLeast } = estimateMinCopperGap(copperPolys);

  if (gap != null) {
    const gapStr = `${gap.toFixed(3)} mm${atLeast ? ' (≥)' : ''}`;
    if (gap < toolWidth) {
      add(
        'error',
        `Smallest copper gap ≈ ${gapStr} is narrower than the isolation tool width (${toolWidth.toFixed(3)} mm). Those features will NOT be separated. Use a finer V-bit / smaller tip or reduce cut depth.`,
      );
    } else if (gap < toolWidth * 1.5) {
      add(
        'warn',
        `Smallest copper gap ≈ ${gapStr} is close to the tool width (${toolWidth.toFixed(3)} mm). One pass will just clear it; extra passes may bridge into neighbours.`,
      );
    } else {
      add('ok', `Smallest copper gap ≈ ${gapStr} — comfortably millable with a ${toolWidth.toFixed(3)} mm tool.`);
    }
  } else {
    add('warn', `Copper forms a single connected island (${islands}); no isolation gap to measure. Check the layer selection.`);
  }

  // Board vs. stock size (Makera anchor-1 placement: the work origin sits AT
  // anchor 1 = the blank's corner, verified on a real machine — no X15/Y10
  // offset) — SHARED logic with the material-tab preview (stock-fit.js).
  if (boardBounds) {
    const w = boardBounds.maxX - boardBounds.minX;
    const h = boardBounds.maxY - boardBounds.minY;
    const stock = cfg.stock;
    if (stock && stock.sizeX && stock.sizeY) {
      // Placement offset (drag & drop): the board sits offset mm away from the
      // blank corner, which eats into the available room right/top.
      const offset = {
        x: Math.max(0, Number(cfg.placement?.offsetX) || 0),
        y: Math.max(0, Number(cfg.placement?.offsetY) || 0),
      };
      const fit = boardFitsStock(w, h, stock.sizeX, stock.sizeY, { offset });
      const { margin } = fit;
      const offStr = (offset.x || offset.y) ? ` + Versatz X${offset.x}/Y${offset.y}` : '';
      if (fit.fits) {
        add(
          'ok',
          `Board ${w.toFixed(1)} × ${h.toFixed(1)} mm passt auf den Rohling ${stock.sizeX} × ${stock.sizeY} mm (benötigt ${fit.requiredX.toFixed(1)} × ${fit.requiredY.toFixed(1)} mm: Board ab Rohling-Ecke = Anker 1${offStr}, inkl. ~${margin} mm Klemm-Rand rechts/oben).`,
        );
      } else {
        add(
          'error',
          `Board ${w.toFixed(1)} × ${h.toFixed(1)} mm passt NICHT auf den gewählten Rohling ${stock.sizeX} × ${stock.sizeY} mm (benötigt ${fit.requiredX.toFixed(1)} × ${fit.requiredY.toFixed(1)} mm: Board ab Rohling-Ecke${offStr} + ~${margin} mm Klemm-Rand rechts/oben). ${(offset.x || offset.y) ? 'Versatz verkleinern oder größeren Rohling wählen.' : 'Größeren Rohling wählen.'}`,
        );
      }
      if (stock.sides === 'double') {
        add(
          'warn',
          cfg.stock?.copperSide === 'bottom'
            ? 'Doppelseitiger Rohling gewählt — makera-pcb fräst einseitig (aktuell B.Cu gespiegelt).'
            : 'Doppelseitiger Rohling gewählt — makera-pcb fräst nur eine Kupferlage pro Lauf.',
        );
      }
      if (dowels && dowels.holes?.length) {
        const px = placement ? placement.x : Math.max(0, Number(cfg.placement?.offsetX) || 0);
        const py = placement ? placement.y : Math.max(0, Number(cfg.placement?.offsetY) || 0);
        const r = (dowels.diameter || 2.0) / 2;
        const mirrorMode = stock.mirrorAxis === 'stock' ? 'stock'
          : stock.mirrorAxis === 'board' ? 'board'
          : 'stock';
        const axis2X = mirrorMode === 'stock' ? stock.sizeX : (2 * px + w);
        const botMinX = axis2X - (px + w);
        const botMaxX = axis2X - px;
        if (botMinX < 0 || botMaxX > stock.sizeX) {
          add(
            'warn',
            `Gespiegeltes Board (${botMinX.toFixed(1)}..${botMaxX.toFixed(1)} mm) ragt über den Rohling (0..${stock.sizeX} mm) hinaus.`,
          );
        }
        const overlaps = (minX, maxX, minY, maxY, hx, hy) =>
          hx + r >= minX && hx - r <= maxX && hy + r >= minY && hy - r <= maxY;
        for (const [hx, hy] of dowels.holes) {
          if (overlaps(px, px + w, py, py + h, hx, hy) || overlaps(botMinX, botMaxX, py, py + h, hx, hy)) {
            add(
              'warn',
              `Passstift bei (${hx.toFixed(1)}, ${hy.toFixed(1)}) mm überlappt mit der Platinenkontur — placement.offsetX/Y erhöhen.`,
            );
          }
        }
      }
    } else {
      add('ok', `Board ≈ ${w.toFixed(2)} × ${h.toFixed(2)} mm. Rohling muss größer sein (Spannrand einplanen).`);
    }
  }

  // Drill sanity.
  for (const g of drill.groups) {
    if (g.bitDiameter < 0.3) {
      add('warn', `Drill group ${g.bitDiameter.toFixed(2)} mm is very small and fragile — peck slowly.`);
    }
  }
  if (drill.warnings) drill.warnings.forEach((w) => add('warn', w));
  if (slots?.warnings) slots.warnings.forEach((w) => add('warn', w));

  // Isolation-pass width vs. gap (over-milling risk).
  if (gap != null && cfg.isolation.passes > 1) {
    const stepover = Math.max(0.01, toolWidth * (1 - cfg.isolation.overlap));
    const clearedWidth = toolWidth + (cfg.isolation.passes - 1) * stepover;
    if (clearedWidth > gap) {
      add(
        'warn',
        `With ${cfg.isolation.passes} passes the cleared channel (~${clearedWidth.toFixed(3)} mm) is wider than the smallest gap (${gap.toFixed(3)} mm); the outer pass will start cutting the neighbouring copper. Reduce passes or overlap.`,
      );
    }
  }

  if (outline.warnings) outline.warnings.forEach((w) => add('warn', w));

  return { messages, minCopperGap: gap, toolWidth };
}
