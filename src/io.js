// File discovery helpers: pick copper / edge-cuts / drill / silkscreen files
// out of a KiCad gerber export folder.

import fs from 'node:fs';
import path from 'node:path';

const PATTERNS = {
  copper: [/f[_.]?cu/i, /\.gtl$/i],
  bottomCopper: [/b[_.]?cu/i, /bottom[_.-]?layer/i, /\.gbl$/i],
  edge: [/edge[_.]?cuts/i, /\.gm1$/i, /\.gko$/i, /profile/i],
  silk: [/f[_.]?silk/i, /\.gto$/i],
  bottomSilk: [/b[_.]?silk/i, /\.gbo$/i],
};

const DRILL_EXT_PRIMARY = /\.(drl|drd|xln)$/i;
const DRILL_FALLBACK = [/-pth/i, /\.nc$/i];

function drillSortRank(name) {
  if (/npth/i.test(name)) return 2;
  if (/via/i.test(name)) return 1;
  if (/pth/i.test(name)) return 0;
  return 3;
}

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
  return hits.slice().sort((a, b) => {
    const ra = drillSortRank(a);
    const rb = drillSortRank(b);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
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
