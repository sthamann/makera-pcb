// File discovery helpers: pick copper / edge-cuts / drill / silkscreen files
// out of a KiCad gerber export folder.

import fs from 'node:fs';
import path from 'node:path';

const PATTERNS = {
  copper: [/f[_.]?cu/i, /\.gtl$/i],
  bottomCopper: [/b[_.]?cu/i, /bottom[_.-]?layer/i, /\.gbl$/i],
  edge: [/edge[_.]?cuts/i, /\.gm1$/i, /\.gko$/i, /profile/i],
  drill: [/(?:^|[^n])pth.*\.drl$/i, /\.drl$/i, /-pth/i, /\.xln$/i, /\.nc$/i],
  silk: [/f[_.]?silk/i, /\.gto$/i],
  bottomSilk: [/b[_.]?silk/i, /\.gbo$/i],
};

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
  return {
    copper: topCopper || bottomCopper,
    copperSide: topCopper ? 'top' : (bottomCopper ? 'bottom' : 'top'),
    edge: pick('edge'),
    drill: pick('drill'),
    silk: pick('silk'),
    bottomSilk: pick('bottomSilk'),
  };
}

export function loadFolder(dir) {
  const paths = discoverFolder(dir);
  const read = (p) => (p ? fs.readFileSync(p, 'utf8') : null);
  return {
    paths,
    copper: read(paths.copper),
    copperSide: paths.copperSide,
    edge: read(paths.edge),
    drill: read(paths.drill),
    silk: read(paths.silk),
    bottomSilk: read(paths.bottomSilk),
  };
}
