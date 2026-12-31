export function requiresExactTool(op) {
  return op.id === 'slots' || op.id === 'dowels' || (op.id.startsWith('drill:') && op.toolType === 'endmill');
}

export function toolFitsOperation(tool, op) {
  return !!tool && tool.type === op.toolType
    && (!requiresExactTool(op) || Math.abs(Number(tool.diameter) - op.diameter) <= 0.001);
}

// Old saved jobs may have selected an arbitrary endmill for the new operations.
// Remove those stale bindings before requesting a fresh operation list.
export function validToolAssignments(config) {
  const assignments = { ...config.toolAssignment };
  const tools = new Map((config.tools || []).map((tool) => [String(tool.number), tool]));
  const expected = [
    { id: 'slots', toolType: 'endmill', diameter: Number(config.slots?.cutterDiameter ?? 0.8) },
    { id: 'dowels', toolType: 'drill', diameter: Number(config.dowels?.diameter ?? 2) },
  ];
  if (config.drill?.strategy === 'mill') expected.push({ id: `drill:${Number(config.drill.millDiameter ?? 0.8).toFixed(2)}`,
    toolType: 'endmill', diameter: Number(config.drill.millDiameter ?? 0.8) });
  for (const op of expected) if (assignments[op.id] != null && !toolFitsOperation(tools.get(String(assignments[op.id])), op)) delete assignments[op.id];
  return assignments;
}
