// One ordered fabrication workflow for the UI and regression tests.
// Every executable step uses the file supplied by the pipeline operation.
export function buildFabricationSteps(result, cfg, { t, toolLabelFor, maskToolLabel } = {}) {
  if (!result) return [];
  const steps = [];
  const operations = result.operations || [];
  const byId = new Map(operations.map((op) => [op.id, op]));
  const bottom = cfg.stock?.copperSide === 'bottom';
  const manual = (id, key) => steps.push({ id, kind: 'manual', title: t(`step.${key}.t`), instr: t(`step.${key}.i`).replace(/<\/?(?:b|code)>/g, '') });
  const titleFor = (op) => {
    if (op.id.startsWith('drill:')) {
      const group = result.stats.drillGroups.find((g) => `drill:${g.diameter.toFixed(2)}` === op.id);
      return t(op.toolType === 'endmill' ? 'step.millHoles.t' : 'step.drill.t', { dia: op.diameter.toFixed(2), n: group?.holes || 0 });
    }
    const key = op.id === 'maskRemove' ? 'removeMask' : op.id === 'bottomLaser' ? 'bottomLaser' : op.id;
    return t(`step.${key}.t`);
  };
  const run = (id) => {
    const op = byId.get(id);
    if (!op) return;
    if (!op.file || !result.files?.[op.file]) throw new Error(`Missing program for operation ${id}`);
    steps.push({ id: id === 'maskRemove' ? 'removeMask' : id, operationId: id, kind: 'mill', title: titleFor(op),
      tool: id === 'maskRemove' ? maskToolLabel : toolLabelFor(id), file: op.file, est: result.times?.byOp?.[id] });
  };
  const setup = (suffix = '', side = 'top') => {
    steps.push({ id: `insertProbe${suffix}`, kind: 'setup', action: 'probeIn', side, title: t('step.insertProbe.t'), instr: t('step.insertProbe.i') });
    steps.push({ id: `autoSetup${suffix}`, kind: 'setup', action: 'autoSetup', side, title: t('step.autoSetup.t'), instr: t('step.autoSetup.i') });
  };
  const flip = (side) => { manual(`flip${side}`, `flip${side}`); setup(side, side.toLowerCase()); };
  const startsTop = byId.has('dowels') || (bottom && byId.has('laser'));

  manual('fixate', 'fixate');
  if (byId.has('dowels')) {
    steps[0].instr = t('step.fixateDowels.i', {
      depth: Number(cfg.dowels.depth ?? 8).toFixed(1),
      waste: Math.max(0, Number(cfg.dowels.depth ?? 8) - Number(cfg.material?.thickness ?? 1.5)).toFixed(1),
    });
  }
  if (bottom && !startsTop) manual('orientBottom', 'flipBottom');
  steps.push({ id: 'setOrigin', kind: 'setup', action: 'setOriginAnchor1', title: t('step.setOrigin.t'), instr: t('step.setOrigin.i') });
  setup('', bottom && !startsTop ? 'bottom' : 'top');
  if (byId.has('dowels')) { run('dowels'); manual('insertPins', 'insertPins'); }
  // Top silkscreen is applied before flipping to bottom copper and cutting the outline.
  if (bottom && byId.has('laser')) run('laser');
  if (bottom && startsTop) flip('Bottom');

  manual('insertTool', 'insertTool');
  run('isolation');
  run('clearing');
  if (cfg.solderMask?.enable) {
    manual('clean', 'clean'); manual('applyMask', 'applyMask');
    steps.push({ id: 'cureMask', kind: 'dry', title: t('step.cureMask.t'), instr: t('step.cureMask.i'), dryMin: 10 });
    if (byId.has('maskRemove')) run('maskRemove');
    else manual('removeMask', 'removeMask');
  }
  for (const op of operations) if (op.id.startsWith('drill:')) run(op.id);
  run('slots');
  // Engrave the opposite face while the board is still held by its outer stock.
  if (!bottom && byId.has('laser')) run('laser');
  if (!bottom && byId.has('bottomLaser')) { flip('Bottom'); run('bottomLaser'); flip('Top'); }
  if (bottom && byId.has('bottomLaser')) run('bottomLaser');
  run('outline');
  manual('finish', 'finish');
  return steps;
}

// Match the G-code's mirror origin when scanning/probing the actual face.
export function placementForSide(board, cfg, side) {
  const x = Math.max(0, Number(cfg.placement?.offsetX) || 0);
  const y = Math.max(0, Number(cfg.placement?.offsetY) || 0);
  const stockMirror = cfg.stock?.mirrorAxis === 'stock'
    || (cfg.stock?.mirrorAxis !== 'board' && cfg.dowels?.enable);
  if (side === 'bottom' && stockMirror && board) return { x: cfg.stock.sizeX - x - board.width, y };
  return { x, y };
}
