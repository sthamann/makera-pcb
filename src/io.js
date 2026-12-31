// File discovery helpers: pick copper / edge-cuts / drill / silkscreen files
// out of a KiCad gerber export folder.

import fs from 'node:fs';
import path from 'node:path';

import { FILE_PATTERNS as PATTERNS, sortDrillFiles } from '../web/public/job-files.js';

const DRILL_EXT_PRIMARY = /\.(drl|drd|xln)$/i;
const DRILL_FALLBACK = [/-pth/i, /\.nc$/i];

function discoverDrills(entries) {
  let hits = entries.filter((f) => DRILL_EXT_PRIMARY.test(f));
  if (!hits.length) {
    for (const pat of DRILL_FALLBACK) {
      const m = entries.filter((f) => pat.test(f));
      if (m.length) {
        hits = m;
        break;
      }
    }
  }
  return sortDrillFiles(hits.map((name) => ({ name }))).map((f) => f.name);
}

function firstMatch(files, patterns) {
  for (const pat of patterns) {
    const hit = files.find((f) => pat.test(f));
    if (hit) return hit;
  }
  return null;
}

export function discoverFolder(dir) {
  const entries = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  const pick = (role) => {
    const name = firstMatch(entries, PATTERNS[role]);
    return name ? path.join(dir, name) : null;
  };
  const topCopper = pick('copper');
  const bottomCopper = pick('bottomCopper');
  const drills = discoverDrills(entries).map((name) => path.join(dir, name));
  return {
    copper: topCopper || bottomCopper,
    copperSide: topCopper ? 'top' : (bottomCopper ? 'bottom' : 'top'),
    edge: pick('edge'),
    drill: drills[0] || null,
    drills,
    silk: pick('silk'),
    bottomSilk: pick('bottomSilk'),
  };
}

export function loadFolder(dir) {
  const paths = discoverFolder(dir);
  const read = (p) => (p ? fs.readFileSync(p, 'utf8') : null);
  const drills = paths.drills.map((p) => fs.readFileSync(p, 'utf8'));
  return {
    paths,
    copper: read(paths.copper),
    copperSide: paths.copperSide,
    edge: read(paths.edge),
    drill: drills.length > 1 ? drills : (drills[0] || null),
    drills,
    silk: read(paths.silk),
    bottomSilk: read(paths.bottomSilk),
  };
}
