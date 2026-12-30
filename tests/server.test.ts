import nodeConsole, { info } from "node:console";
import { PassThrough } from "node:stream";
import { describe, expect, expectTypeOf, it } from "vitest";
import { APP_EXTENSION } from "../src/contracts/index.js";
import { isolateStdio, supportsApps } from "../src/server/index.js";

describe("custom diagnostic streams", () => {
  it("shares console state for the same destination and restores across default scopes", () => {
    const original = globalThis.console, originalInfo = info;
    const stream = new PassThrough();
    const release = isolateStdio({ stderr: stream });
    const outer = globalThis.console;
    const releaseSame = isolateStdio({ stderr: stream });
    try {
      expect(globalThis.console).toBe(outer);
      release();
      const releaseDefault = isolateStdio();
      const diagnostics = globalThis.console;
      const releaseNested = isolateStdio();
      try {
        expect(diagnostics).not.toBe(outer);
        expect(globalThis.console).toBe(diagnostics);
        releaseDefault();
        expect(globalThis.console).toBe(diagnostics);
      } finally {
        releaseNested();
        releaseDefault();
      }
      expect(globalThis.console).toBe(outer);
      info("resumed");
    } finally {
      releaseSame();
      release();
    }
    expect(stream.read().toString()).toBe("resumed\n");
    expect(globalThis.console).toBe(original);
    expect(info).toBe(originalInfo);
  });

  it("routes global, default and named console calls and unwinds after a plugin error", () => {
    expectTypeOf(isolateStdio).toEqualTypeOf<(options?: { stderr?: NodeJS.WritableStream }) => () => void>();
    const original = globalThis.console, originalInfo = info, originalWarn = nodeConsole.warn;
    const outer = new PassThrough(), inner = new PassThrough();
    const release = isolateStdio({ stderr: outer });
    try {
      const active = globalThis.console, outerInfo = info;
      console.log("outer");
      expect(() => {
        const releaseInner = isolateStdio({ stderr: inner });
        try {
          console.error("global");
          nodeConsole.warn("default");
          info("named");
          throw new Error("plugin failed");
        } finally {
          releaseInner();
        }
      }).toThrow("plugin failed");
      expect(globalThis.console).toBe(active);
      expect(info).toBe(outerInfo);
      info("resumed");
    } finally {
      release();
    }
    expect(outer.read().toString()).toBe("outer\nresumed\n");
    expect(inner.read().toString()).toBe("global\ndefault\nnamed\n");
    expect(globalThis.console).toBe(original);
    expect(info).toBe(originalInfo);
    expect(nodeConsole.warn).toBe(originalWarn);
  });

  it("skips inactive scopes on out-of-order and repeated release", () => {
    const original = globalThis.console, originalInfo = info;
    const first = new PassThrough(), middle = new PassThrough(), last = new PassThrough();
    const releaseFirst = isolateStdio({ stderr: first });
    const releaseMiddle = isolateStdio({ stderr: middle });
    const releaseLast = isolateStdio({ stderr: last });
    try {
      releaseMiddle();
      releaseMiddle();
      info("last");
      releaseLast();
      nodeConsole.log("first");
      releaseMiddle();
      console.warn("still first");
    } finally {
      releaseLast();
      releaseMiddle();
      releaseFirst();
    }
    expect(last.read().toString()).toBe("last\n");
    expect(middle.read()).toBeNull();
    expect(first.read().toString()).toBe("first\nstill first\n");
    expect(globalThis.console).toBe(original);
    expect(info).toBe(originalInfo);
  });
});

describe("optional app MIME types", () => {
  const declaration = { [APP_EXTENSION]: { mimeTypes: undefined } };

  it("accepts undefined like an omitted list in every supported namespace", () => {
    for (const capabilities of [{ extensions: declaration }, { experimental: declaration }, declaration]) {
      expect(supportsApps(capabilities)).toBe(true);
    }
  });

  it("keeps explicit negative and malformed current declarations ahead of both aliases", () => {
    for (const value of [false, { mimeTypes: null }, { mimeTypes: [] }]) {
      expect(supportsApps({
        extensions: { [APP_EXTENSION]: value }, experimental: declaration, [APP_EXTENSION]: true,
      })).toBe(false);
    }
  });
});
