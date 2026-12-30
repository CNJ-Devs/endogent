# endogent

Headless MCP contracts, server protocol helpers, SEP-1865 MCP Apps client/surface primitives, host profiles, and portable plugin compilation for host-embedded applications (**Host → App**).

The portable `contracts` and browser `client` layers run without external packages or Node.js built-ins. Higher layers keep runtime dependencies minimal and use only pure libraries with a clear purpose. UI frameworks, databases, and host-specific stacks stay outside the runtime.

## What it does

- **Contracts (`endogent/contracts`)** — Versioned JSON Schemas and TypeScript types for MCP negotiation (`2025-11-25` and `2026-07-28`), host capability profiles, SEP-1865 app surfaces, optimistic-concurrency tokens, and secret-free deep-link views.
- **Server primitives (`endogent/server`)** — Protocol negotiation (`initialize`, `server/discover`), fail-closed digest-bound `confirmAction`, CSP compilation, `defineAppSurface`, and `isolateStdio` to keep JSON-RPC stdout clean.
- **Surface packaging (`endogent/surface`)** — Deterministic `snapshotAppHtml` bundling and integrity hashing for `ui://` resources without coupling rendering into the server import graph.
- **Browser client (`endogent/client`)** — Lightweight SEP-1865 `postMessage` and loopback transports (`createEndogentClient`), host-to-app JSON-RPC handling, dual-axis `observeAutoResize`, and `applyHostCssVariables`.
- **Host profiles (`endogent/hosts`)** — Detection, routing precedence, and host surface metadata helpers across Antigravity, Codex, Claude, Cursor, OpenCode, VS Code, and universal SEP-1865 hosts.
- **Plugin compiler (`endogent/plugins`)** — Portable multi-host plugin bundle compilation, standalone MCP JSON/TOML configuration formatting, and link/manifest diagnostics.
- **Conformance fixtures (`endogent/testing`)** — Golden MCP, host, and surface test vectors shared across consumers.

Presentation UI, domain state persistence, network tunneling, and external agent orchestration stay outside `endogent`.

## Subpath Exports

| Subpath | Role |
| :--- | :--- |
| `endogent/contracts` | Core TypeScript types, constants, and JSON Schemas (`endogent/contracts/*.schema.json`) |
| `endogent/server` | Protocol resolver, `confirmAction`, `compileCsp`, `defineAppSurface`, `isolateStdio` |
| `endogent/surface` | `snapshotAppHtml` static surface builder |
| `endogent/client` | `createEndogentClient`, `observeAutoResize`, `applyHostCssVariables`, `onSurfaceVisible` |
| `endogent/hosts` | Host detection, profiles, and per-host subpath helpers (`./hosts/{antigravity,codex,claude,cursor,opencode}`) |
| `endogent/plugins` | `compilePluginBundle`, `compileAllPluginBundles`, `formatStandaloneMcpConfig`, `diagnosePluginBundle` |
| `endogent/testing` | Golden conformance fixtures (`endogent/testing/*.json`) |

## Python

From the repository root, run `npm ci && npm run build`, then `python3 -m pip install ./python`. The wheel includes the shared schemas, fixtures, and browser client. The installed runtime requires only the Python standard library.

```python
from endogent.bridge import embed_browser_bridge
from endogent.surface import define_app_surface, snapshot_app_html

script = embed_browser_bridge("""
const client = Endogent.createEndogentClient({
  transport: "postMessage", view: window, host: window.parent,
  appInfo: { name: "example", version: "1" },
});
await client.initialize();
""")
snapshot = snapshot_app_html({"build": "1", "script": script})
surface = define_app_surface({"name": "Example", "uri": "ui://example/view", "snapshot": snapshot})
```

Run `python3 -m unittest discover -s python/tests -v` after `npm ci` to compare Python outputs with the built TypeScript exports.

## Development

Requires Node.js `>= 20.19`.

```sh
npm ci
npm run typecheck
node scripts/check-contracts.mjs
npm test
npm run test:pack
```

## License

[MIT](LICENSE)
