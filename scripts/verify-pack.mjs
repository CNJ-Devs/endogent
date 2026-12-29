import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cwd = mkdtempSync(join(tmpdir(), "endogent-consumer-"));
const installed = join(cwd, "node_modules/endogent");
const npm = (args, directory = cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd: directory, encoding: "utf8", env: { ...process.env, npm_config_cache: join(cwd, ".npm") },
});
const run = program => execFileSync(process.execPath, ["--input-type=module", "-e", program], { cwd });

try {
  const [pack] = JSON.parse(npm(["pack", "--json", "--offline", "--pack-destination", cwd], process.cwd()));
  assert.ok(pack.files.every(({ path }) => path.startsWith("dist/") || /^(?:package\.json|README.md|LICENSE)$/.test(path)));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", "./" + pack.filename]);

  run(`
    import assert from "node:assert/strict";
    import * as contracts from "endogent/contracts";
    import { createProtocolResolver, confirmAction, compileCsp, defineAppSurface } from "endogent/server";
    import { snapshotAppHtml } from "endogent/surface";
    import { hostFixtures, surfaceFixtures, mcpFixtures } from "endogent/testing";
    for (const name of ["mcp", "host", "surface"]) {
      const schema = await import("endogent/contracts/" + name + ".schema.json", { with: { type: "json" } });
      const fixture = await import("endogent/testing/" + name + ".json", { with: { type: "json" } });
      assert.ok(schema.default.$schema && fixture.default);
    }
    assert.deepEqual(contracts.ROUTING_PRECEDENCE, hostFixtures.precedence);
    assert.equal(contracts.MAX_RESOURCE_BYTES, surfaceFixtures.maxResourceBytes);
    assert.equal(contracts.MAX_TOOL_RESULT_BYTES, surfaceFixtures.maxToolResultBytes);
    assert.equal(contracts.APP_MIME_TYPE, surfaceFixtures.mimeType);
    for (const { profile, requested, expected } of surfaceFixtures.cspCases) {
      assert.deepEqual(compileCsp(profile, requested), expected);
    }
    const resolve = createProtocolResolver();
    assert.equal(resolve(mcpFixtures.initialize).protocolVersion, contracts.LEGACY_VERSION);
    const decision = await confirmAction(resolve(mcpFixtures.call), {
      mode: "fail-closed", message: "Apply the change?",
      state: { issue: () => "example-round", verify: () => false },
    });
    assert.deepEqual(decision.result, mcpFixtures.inputRequired);
    const snapshot = snapshotAppHtml({ build: "1", script: "void 0" });
    const surface = defineAppSurface({ uri: "ui://example/app", name: "Example", snapshot });
    assert.equal(surface.read().contents[0].text, snapshot.html);
    await assert.rejects(import("endogent/server/protocol.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  `);

  // JSON imports widen literals in TypeScript. Recheck the actual tarball's values against its declarations.
  const fixture = name => readFileSync(join(installed, "dist/testing", name + ".json"), "utf8");
  writeFileSync(join(cwd, "consumer.ts"), `
    import type { hostFixtures, mcpFixtures, surfaceFixtures } from "endogent/testing";
    import { confirmAction, createProtocolResolver, defineAppSurface, type ConfirmationOptions } from "endogent/server";
    import { snapshotAppHtml } from "endogent/surface";
    import type { AppSurface } from "endogent/contracts";
    const host: typeof hostFixtures = ${fixture("host")};
    const surface: typeof surfaceFixtures = ${fixture("surface")};
    const mcp: typeof mcpFixtures = ${fixture("mcp")};
    const requiresMode: {} extends Pick<ConfirmationOptions, "mode"> ? never : true = true;
    const app: AppSurface = defineAppSurface({
      name: "Example", uri: "ui://example/app", snapshot: snapshotAppHtml({ build: "1", script: "" }),
    });
    void confirmAction(createProtocolResolver()(mcp.call), { mode: "fail-closed", message: "Apply?" });
  `);
  execFileSync(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"), "--strict", "--noEmit", "--module", "NodeNext",
    "--target", "ES2023", "--lib", "ES2023", "consumer.ts",
  ], { cwd, stdio: "inherit" });

  for (const name of ["surface", "testing"]) rmSync(join(installed, "dist", name), { recursive: true });
  const stdio = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { isolateStdio } from "endogent/server";
    const restore = isolateStdio();
    for (const channel of ["log", "debug", "info", "warn", "error"]) console[channel](channel);
    const { default: diagnostics, info } = await import("node:console");
    diagnostics.debug("builtin-debug");
    info("builtin-info");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
    restore();
  `], { cwd, encoding: "utf8" });
  assert.equal(stdio.status, 0, stdio.stderr);
  assert.equal(stdio.stdout, '{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(stdio.stderr, "log\ndebug\ninfo\nwarn\nerror\nbuiltin-debug\nbuiltin-info\n");
  process.stderr.write(`Verified ${pack.filename} with an offline ESM/TypeScript consumer and isolated stdio.\n`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
