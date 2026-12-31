// Use the same catalog probes for SSH verification and host updates (ADR 0034).
export function componentChecks(catalog, modeOf) {
  const checks = [];
  for (const c of catalog) {
    const mode = modeOf(c);
    const cmd =
      typeof c.verify === 'string' ? (mode === 'skip' ? null : c.verify) : c.verify?.[mode];
    if (cmd) checks.push([c.id, cmd]);
  }
  return checks;
}
