import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  APP_MIME_TYPE, MAX_RESOURCE_BYTES, MAX_TOOL_RESULT_BYTES, STATELESS_VERSION,
} from "../src/contracts/index.js";
import { assertCallToolResultBudget, compileCsp, defineAppSurface } from "../src/server/index.js";
import { snapshotAppHtml } from "../src/surface/index.js";
import { surfaceFixtures } from "../src/testing/index.js";

const uri = "ui://examples/view.html";
const build = "2.0.0+3";
const html = `<!doctype html><html lang="en" data-build="${build}"><body>你好</body></html>`;

describe("startup snapshots", () => {
  it("survives release directory removal and keeps read-time policy separate", () => {
    const dir = mkdtempSync(join(tmpdir(), "endogent-"));
    const file = join(dir, "index.html");
    const load = vi.fn(() => readFileSync(file, "utf8"));
    const snapshot = (() => {
      try {
        writeFileSync(file, html);
        return snapshotAppHtml({ build, html: load });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.bytes).toBe(Buffer.byteLength(html));
    expect(snapshot.uiSha256).toBe(createHash("sha256").update(html).digest("hex"));
    const surface = defineAppSurface({ uri, name: "Example", snapshot });
    expect(Object.isFrozen(surface)).toBe(true);
    expect(surface.build).toBe(build);
    expect(surface.uiSha256).toBe(snapshot.uiSha256);
    expect(surface.resource).toEqual({ name: "Example", uri, mimeType: APP_MIME_TYPE });
    expect(surface.capabilities).toEqual({ resources: {} });
    expect(surface.toolMeta).toEqual({ ui: { resourceUri: uri } });

    const csp = { frameDomains: ["https://one.example.org"], resourceDomains: ["blob:"] };
    const first = surface.read({ profile: "antigravity", csp, prefersBorder: false });
    csp.frameDomains[0] = "https://two.example.org";
    expect(first).toEqual({ contents: [{
      uri, mimeType: APP_MIME_TYPE, text: html,
      _meta: { ui: { prefersBorder: false, csp: { frameDomains: ["https://one.example.org"], resourceDomains: [] } } },
    }] });
    first.contents[0].text = "tampered";
    expect(surface.read({ profile: "codex", csp, protocolVersion: STATELESS_VERSION })).toEqual({
      resultType: "complete", ttlMs: 0, cacheScope: "private",
      contents: [{ uri, mimeType: APP_MIME_TYPE, text: html, _meta: { ui: { csp } } }],
    });
    expect(surface.read().contents[0]._meta.ui).toEqual({ csp: {} });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("escapes mixed-case raw-text terminators before hashing and preserves real closing tags", () => {
    const snapshot = snapshotAppHtml({
      build, script: 'const value = "</ScRiPt><script></style>";',
      style: 'p::before { content: "</STYLE></script>"; }', body: "<main></main>",
    });
    expect(snapshot.html).toContain('<html data-build="2.0.0+3">');
    expect(snapshot.html).toContain('<main></main>');
    expect(snapshot.html).toContain('<\\/ScRiPt><script><\\/style>');
    expect(snapshot.html).toContain('<\\/STYLE><\\/script>');
    expect(snapshot.html.match(/<\/script/gi)).toHaveLength(1);
    expect(snapshot.html.match(/<\/style/gi)).toHaveLength(1);
    expect(snapshot.uiSha256).toBe(createHash("sha256").update(snapshot.html).digest("hex"));
  });

  it.each([
    "", " ", "<html></html>", '<html data-build="old"></html>',
    `<!-- <html data-build="${build}"> --><html></html>`,
    `<html data-build="old"><script>const marker = 'data-build="${build}"'</script></html>`,
    `<html title=' data-build="${build}"'></html>`,
    `<html data-build="${build}" data-build="old"></html>`,
  ])("rejects absent, stale or ambiguous build markers in %j", document => {
    expect(() => snapshotAppHtml({ build, html: document })).toThrow();
  });

  it("accepts an actual equally versioned root and rejects malformed registration", () => {
    const snapshot = snapshotAppHtml({ build, html: `<!-- comment --><HTML data-build = '${build}'></HTML>` });
    expect(() => snapshotAppHtml({ build: '"><a', script: "" })).toThrow();
    expect(() => defineAppSurface({ uri: "ui://", name: "Example", snapshot })).toThrow();
    expect(() => defineAppSurface({ uri, name: "", snapshot })).toThrow();
  });

  it("measures the final HTML at and above the exact byte limit", () => {
    const padding = "x".repeat(MAX_RESOURCE_BYTES - Buffer.byteLength(html));
    const exact = html.replace("你好", "你好" + padding);
    expect(snapshotAppHtml({ build, html: exact }).bytes).toBe(MAX_RESOURCE_BYTES);
    expect(() => snapshotAppHtml({ build, html: exact + "x" })).toThrow(RangeError);
    expect(() => snapshotAppHtml({ build, script: "</script>".repeat(1_100_000) })).toThrow(RangeError);
  });
});

describe("resource and result policy", () => {
  it.each(surfaceFixtures.cspCases)("compiles the $profile golden vector", ({ profile, requested, expected }) => {
    expect(compileCsp(profile, requested)).toEqual(expected);
  });

  it("retains bare origins only without widening resource declarations", () => {
    const valid = ["https://example.org", "http://[::1]:8080", "wss://*.example.org", "ws://localhost"];
    const invalid = [
      "https://user@example.org", "https://example.org/", "https://example.org/a/..", "https://example.org?x",
      "https://example.org#x", "https://example.org:70000", "https://", "https://x\n", "https://example.org\\x",
      "https://ex*ample.org", "https://*.example..org", "https://-bad.example", "https://*", "blob:", "data:",
      "javascript:alert(1)", "'unsafe-inline'", "'self'", "*",
    ];
    expect(compileCsp("antigravity", { resourceDomains: [...valid, ...invalid] })).toEqual({ resourceDomains: valid });
    expect(compileCsp("codex", { connectDomains: ["blob:"] })).toEqual({ connectDomains: [] });
    expect(compileCsp("codex", {})).toEqual({});
  });

  it("counts the whole serialized tool result, including escaping and structured content", () => {
    const result = { content: [{ type: "text", text: '"中文"\n' }], structuredContent: { detail: "" } };
    result.structuredContent.detail = "a".repeat(MAX_TOOL_RESULT_BYTES - Buffer.byteLength(JSON.stringify(result)));
    expect(assertCallToolResultBudget(result)).toBe(result);
    result.structuredContent.detail += "a";
    expect(() => assertCallToolResultBudget(result)).toThrow(RangeError);
    expect(() => assertCallToolResultBudget({ content: [1n] })).toThrow(TypeError);
  });
});

it("stops at the first non-prolog token even if a script contains a fake root", () => {
  const script = `<!-- license --><!doctype html><script>const example = '<!-- intro --><html data-build="1"></html>';</script>`;
  expect(() => snapshotAppHtml({ build: "1", html: script })).toThrow(/root/);
});

it("consumes each leading comment once, including on invalid prebuilt fragments", () => {
  const comments = "<!-- bundled license -->\n".repeat(1000);
  expect(() => snapshotAppHtml({ build, html: comments + "<body>test</body>" })).toThrow(/root/);
  expect(snapshotAppHtml({ build, html: comments + html }).html).toBe(comments + html);
});
