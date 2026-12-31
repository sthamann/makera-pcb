// Shared import rules for CLI folders and browser projects.
export const FILE_PATTERNS = {
  copper: [/f[_.]?cu/i, /\.gtl$/i],
  bottomCopper: [/b[_.]?cu/i, /bottom[_.-]?layer/i, /\.gbl$/i],
  edge: [/edge[_.]?cuts/i, /\.gm1$/i, /\.gko$/i, /profile/i],
  drill: [/\.(drl|drd|xln)$/i, /-pth/i],
  silk: [/f[_.]?silk/i, /\.gto$/i],
  bottomSilk: [/b[_.]?silk/i, /\.gbo$/i],
};

export function detectFileRole(name) {
  return Object.keys(FILE_PATTERNS).find((role) => FILE_PATTERNS[role].some((p) => p.test(name))) || null;
}

export function sortDrillFiles(files) {
  const rank = ({ name }) => /npth/i.test(name) ? 2 : /via/i.test(name) ? 1 : /pth/i.test(name) ? 0 : 3;
  return files.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function normalizeJobFiles(saved = {}) {
  const files = { copper: null, bottomCopper: null, edge: null, drill: [], silk: null, bottomSilk: null, ...saved };
  files.drill = sortDrillFiles((Array.isArray(files.drill) ? files.drill : [files.drill]).filter((f) => f?.content));
  // Older projects stored a bottom layer in the single copper slot.
  if (files.copper && detectFileRole(files.copper.name) === 'bottomCopper') {
    files.bottomCopper ||= files.copper;
    files.copper = null;
  }
  return files;
}

export function jobInput(files, config) {
  const normalized = normalizeJobFiles(files);
  const copper = config.stock?.copperSide === 'bottom' ? normalized.bottomCopper : normalized.copper;
  if (!copper) throw new Error(config.stock?.copperSide === 'bottom' ? 'No B.Cu file loaded.' : 'No F.Cu file loaded.');
  return {
    copper: copper.content,
    edge: normalized.edge?.content || null,
    drill: normalized.drill.map((f) => f.content),
    silk: normalized.silk?.content || null,
    bottomSilk: normalized.bottomSilk?.content || null,
    config,
  };
}
