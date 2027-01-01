const ROLLBACK_SENSITIVE_RULES = [
  {
    match: (f) => f === "package.json",
    reason:
      "Package exports, scripts, files, or dependencies changed; verify subpath compatibility, zero-dependency boundaries, and downstream consumers before reverting.",
  },
  {
    match: (f) => f === "api-surface.json" || f === "scripts/check-api-compat.mjs",
    reason:
      "Public API surface compatibility baseline or ratchet script changed; verify backward compatibility and additive-only guarantees before reverting.",
  },
  {
    match: (f) => f.startsWith("src/contracts/") && f.endsWith(".schema.json"),
    reason:
      "Layer 0 contract JSON schema changed; revert may break TS/Python parity or host/client message validation.",
  },
  {
    match: (f) =>
      f === "python/pyproject.toml" ||
      f === "python/src/endogent/__init__.py" ||
      f === "python/src/endogent/contracts.py",
    reason:
      "Python package metadata or public contract/export surface changed; verify Python consumer compatibility before reverting.",
  },
];

export default function checkRollback({ files }) {
  const list = Array.isArray(files) ? files : [];
  const reasons = [];
  for (const rule of ROLLBACK_SENSITIVE_RULES) {
    const matched = list.filter(rule.match);
    if (matched.length > 0) {
      reasons.push(`${rule.reason} (${matched.join(", ")})`);
    }
  }
  return { required: reasons.length > 0, reasons };
}
