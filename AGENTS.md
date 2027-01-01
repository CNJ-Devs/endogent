# Endogent Agent Instructions

Keep the runtime headless. It carries public protocols from a host into an embedded application. The application owns presentation, business decisions and durable state. External agent control, network tunneling, device pairing and private host automation belong outside this boundary.

Keep the portable `contracts` and browser `client` layers free of external packages and Node.js built-ins. In higher layers, keep runtime dependencies to a strict minimum, use only pure libraries and justify each one. Never pull in UI frameworks, databases or host-specific stacks.

Treat host identity, capabilities and visibility as presentation and routing signals only. Enforce authorization on the server. Require affirmative consent for protected actions and keep protocol stdout free of diagnostics. Keep rendering and asset loading out of the server import graph. Detect hosts and entrypoints solely from explicit declarations, client identities, and active session signals — never treat static credential variables (such as API keys) as host-presence indicators.

Preserve backward compatibility across all published ESM subpath exports (`package.json` `exports`), contract schemas, and Python `endogent` public symbols: within a minor/patch release line, extend capabilities additively (such as sibling APIs or optional fields/parameters) rather than deleting, renaming, narrowing, or flipping sync/async return types for a single downstream caller. Breaking public API changes require an explicit breaking-change Issue and human approval.

## Documentation & Governance Rules (`ofidd`)

This repository follows [OFIDD](https://github.com/CNJ-Devs/ofidd). When writing changes, updating docs, comments, or code anchors, managing Issues, preparing PR evidence, or checking for drift, load and follow the `ofidd` skill as the sole authoritative rule source. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/ofidd`) or read the canonical specification under `skills/ofidd/` at the link above.

## Verification Checks (`trust-gates`)

Before opening or updating a PR and after subsequent edits before merge, verify the latest change with the zero-copy [trust-gates](https://github.com/CNJ-Devs/trust-gates) runner pinned in [the project config](.trust-gates/config.json). Gate changes require explicit human authorization. Only then add `--human-approved`.

- Run `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo .` for local edits.
- Run `node <trust-gates-skill-dir>/scripts/run-gates.mjs --repo . --branch --base "$(git merge-base main HEAD)"` for the committed branch.

## White-Box Alignment & Review (`truth-lines`)

For non-trivial changes in this repository, use the [truth-lines](https://github.com/CNJ-Devs/truth-lines) companion skill for pre-code alignment when applicable and independent white-box review after checks pass. If it is not installed locally, install it (e.g., `npx skills add CNJ-Devs/truth-lines`) or consult the link above. If unavailable or offline, fall back directly to the `ofidd` skill's `write` playbook.
