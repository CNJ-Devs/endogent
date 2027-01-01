import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareApiSurfaces,
  extractApiSurface,
  extractPythonApiSurface,
  extractTsApiSurface,
  runCheckApiCompat,
  validateApiSurface,
  type ApiSurface,
} from "../scripts/check-api-compat.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_SCRIPT = resolve(REPO_ROOT, "scripts/check-api-compat.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix = "endogent-api-compat-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

function createFixtureRepo(): string {
  const dir = makeTempDir();
  writeFiles(dir, {
    "package.json": JSON.stringify({
      name: "fixture-pkg",
      type: "module",
      exports: {
        "./core": {
          types: "./dist/core/index.d.ts",
          import: "./dist/core/index.js",
        },
        "./core/*.schema.json": "./dist/core/*.schema.json",
      },
    }, null, 2),
    "tsconfig.build.json": JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023"],
        module: "NodeNext",
        rootDir: "src",
        outDir: "dist",
        declaration: true,
        resolveJsonModule: true,
        strict: true,
      },
      include: ["src/**/*.ts", "src/**/*.json"],
    }, null, 2),
    "src/core/sample.schema.json": JSON.stringify({ type: "object" }) + "\n",
    "src/core/helpers.ts": `
      export function greet(name: string, title?: string): string {
        return title ? title + " " + name : name;
      }

      export async function fetchItem(id: string): Promise<string> {
        return id;
      }

      export function tupleOnly(...args: [string]): string {
        return args[0];
      }

      export type MaybeAsyncHandler = (input: string) => string | Promise<string>;

      export interface Config {
        endpoint: string;
        timeoutMs?: number;
        read(options?: { strict?: boolean }): string;
      }

      export type ClientApi = {
        callTool(name: string, args?: Record<string, unknown>): Promise<string>;
        close(): void;
      };

      export type Mode = "fast" | "safe";

      export type Content = string | readonly { type: string }[];

      export type Entrypoint =
        | { type: "thread" }
        | { type: "global"; greeting?: string };

      export enum Status {
        Ready = "ready",
        Closed = "closed",
      }

      export class Client {
        #secret = "hidden";
        private internal = 1;
        protected scoped = 2;
        public readonly name: string;
        public tag?: string;
        public static readonly defaultTimeoutMs = 5000;

        constructor(name: string, tag?: string) {
          this.name = name;
          this.tag = tag;
        }

        public static create(name: string): Client {
          return new Client(name);
        }

        private hiddenMethod(): void {}

        ping(): boolean {
          return this.#secret.length > 0 && this.internal > 0 && this.scoped > 0;
        }

        async send(payload: string, ...flags: string[]): Promise<number> {
          return payload.length + flags.length;
        }
      }

      export class VersionConflictError extends Error {
        constructor(readonly expected: string) {
          super(expected);
        }
      }

      export function overloadFn(opts: { legacy?: true }): { ui: string; widget: boolean };
      export function overloadFn(opts: { legacy: false }): { ui: string };
      export function overloadFn(opts: { legacy?: boolean }): { ui: string; widget?: boolean };
      export function overloadFn(opts: { legacy?: boolean }) {
        return opts.legacy === false ? { ui: "a" } : { ui: "a", widget: true };
      }

      export const registry = {
        version: 1,
        lookup(key: string): string {
          return key;
        },
      };

      export const VERSION = "1.0.0";
    `,
    "src/core/index.ts": `
      export * from "./helpers.js";
      export { greet as greetAlias } from "./helpers.js";
    `,
    "python/src/endogent/__init__.py": `"""Fixture package."""\n`,
    "python/src/endogent/_private.py": `def secret():\n    return 1\n`,
    "python/src/endogent/core.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import NotRequired, TypedDict

CONSTANT = 42
_INTERNAL = 0


def _helper():
    return True


def _standard_meta(options: dict) -> dict:
    return options


def _builtin(host: str, entrypoint: str, version: str = "*") -> dict:
    return {"host": host, "entrypoint": entrypoint, "version": version}


define_claude_surface_meta = _standard_meta
antigravity_profile = partial(_builtin, "antigravity")


class PayloadOptions(TypedDict):
    url: str
    retries: NotRequired[int]


def compute(value: str, scale: int = 1, *, strict: bool = False) -> str:
    return value


def ordered(a: str, b: int) -> str:
    return f"{a}:{b}"


def with_kwargs(required_arg: str, **kwargs: object) -> str:
    return required_arg


async def fetch_async(item_id: str) -> str:
    return item_id


@dataclass(frozen=True)
class SurfaceModel:
    name: str
    uri: str
    _html: str = field(repr=False)

    @property
    def resource(self) -> dict:
        return {"name": self.name, "uri": self.uri}

    def read(self, options: dict | None = None) -> dict:
        return {"html": self._html, "options": options}


class Worker:
    def __init__(self, label: str, *, retries: int = 0):
        self.label = label
        self.retries = retries

    def _private(self):
        return None

    def run(self, task: str, *, retries: int = 0) -> bool:
        return True

    @staticmethod
    def normalize(text: str) -> str:
        return text.strip()
`,
    "python/src/endogent/explicit.py": `
from .core import compute

__all__ = ["public_fn"] + ["compute"]
__all__.append("extra_fn")
__all__.extend(["drop_me"])
__all__.remove("drop_me")


def public_fn(a: str) -> str:
    return a


def extra_fn(a: str) -> str:
    return a


def drop_me(a: str) -> str:
    return a


def unlisted_fn(a: str) -> str:
    return a
`,
  });
  return dir;
}

function makeBaseSurface(): ApiSurface {
  return {
    schemaVersion: 1,
    typescript: {
      subpaths: {
        "./core": {
          conditions: ["import", "types"],
          hasRuntime: true,
          hasTypes: true,
          exports: {
            run: {
              kind: "function",
              hasValue: true,
              signatures: [{
                asyncMode: "sync",
                minArgs: 1,
                maxArgs: 2,
                params: [
                  { optional: false, rest: false, type: "string" },
                  { optional: true, rest: false, type: "number" },
                ],
                typeParams: [],
                returnType: "string",
              }],
            },
            runAsync: {
              kind: "function",
              hasValue: true,
              signatures: [{
                asyncMode: "async",
                minArgs: 1,
                maxArgs: 1,
                params: [{ optional: false, rest: false, type: "string" }],
                typeParams: [],
                returnType: "Promise<string>",
              }],
            },
            Options: {
              kind: "interface",
              hasValue: false,
              typeParams: [],
              properties: {
                url: { optional: false, type: "string" },
                retries: { optional: true, type: "number" },
              },
            },
            Mode: {
              kind: "type",
              hasValue: false,
              typeParams: [],
              union: [
                { kind: "type", type: '"fast"' },
                { kind: "type", type: '"safe"' },
              ],
            },
            Status: {
              kind: "enum",
              hasValue: true,
              members: ["Closed", "Ready"],
            },
            Service: {
              kind: "class",
              hasValue: true,
              isAbstract: false,
              typeParams: [],
              constructors: [{
                access: "public",
                minArgs: 1,
                maxArgs: 2,
                params: [
                  { optional: false, rest: false, type: "string" },
                  { optional: true, rest: false, type: "string" },
                ],
                typeParams: [],
              }],
              properties: {
                label: { optional: false, type: "string" },
                tag: { optional: true, type: "string" },
              },
              methods: {
                send: {
                  optional: false,
                  signatures: [{
                    asyncMode: "async",
                    minArgs: 1,
                    maxArgs: null,
                    params: [
                      { optional: false, rest: false, type: "string" },
                      { optional: true, rest: true, type: "string" },
                    ],
                    typeParams: [],
                    returnType: "Promise<void>",
                  }],
                },
              },
              staticProperties: {
                defaultVersion: { optional: false, type: "string" },
              },
              staticMethods: {
                create: {
                  optional: false,
                  signatures: [{
                    asyncMode: "sync",
                    minArgs: 1,
                    maxArgs: 1,
                    params: [{ optional: false, rest: false, type: "string" }],
                    typeParams: [],
                    returnType: "Service",
                  }],
                },
              },
            },
          },
        },
      },
    },
    python: {
      modules: {
        "endogent.core": {
          exports: {
            compute: {
              kind: "function",
              signature: {
                isAsync: false,
                minPosArgs: 1,
                maxPosArgs: 2,
                hasVarArgs: false,
                hasKwargs: false,
                params: [
                  { name: "value", kind: "pos_or_kw", hasDefault: false },
                  { name: "scale", kind: "pos_or_kw", hasDefault: true },
                  { name: "strict", kind: "kwonly", hasDefault: true },
                ],
                requiredKwOnlyArgs: [],
                acceptedArgs: ["scale", "strict", "value"],
              },
            },
            variadic: {
              kind: "function",
              signature: {
                isAsync: false,
                minPosArgs: 1,
                maxPosArgs: null,
                hasVarArgs: true,
                hasKwargs: true,
                params: [
                  { name: "first", kind: "pos_or_kw", hasDefault: false },
                  { name: "mode", kind: "kwonly", hasDefault: false },
                ],
                requiredKwOnlyArgs: ["mode"],
                acceptedArgs: ["first", "mode"],
              },
            },
            Worker: {
              kind: "class",
              init: {
                isAsync: false,
                minPosArgs: 1,
                maxPosArgs: 1,
                hasVarArgs: false,
                hasKwargs: false,
                params: [{ name: "label", kind: "pos_or_kw", hasDefault: false }],
                requiredKwOnlyArgs: [],
                acceptedArgs: ["label"],
              },
              properties: ["status"],
              methods: {
                run: {
                  isAsync: false,
                  minPosArgs: 1,
                  maxPosArgs: 1,
                  hasVarArgs: false,
                  hasKwargs: false,
                  params: [
                    { name: "task", kind: "pos_or_kw", hasDefault: false },
                    { name: "retries", kind: "kwonly", hasDefault: true },
                  ],
                  requiredKwOnlyArgs: [],
                  acceptedArgs: ["retries", "task"],
                },
              },
            },
          },
        },
      },
    },
  };
}

function cloneSurface(surface: ApiSurface): ApiSurface {
  return structuredClone(surface);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("committed repository api-surface.json baseline", () => {
  it("matches the current repo with zero breaking diffs and captures full TS + Python contracts", () => {
    const result = runCheckApiCompat({ repoRoot: REPO_ROOT });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.breaking).toEqual([]);

    const tsSubpaths = Object.keys(result.current.typescript.subpaths);
    for (const keySubpath of ["./client", "./server", "./contracts", "./hosts", "./plugins", "./surface", "./testing"]) {
      expect(tsSubpaths).toContain(keySubpath);
      expect(result.current.typescript.subpaths[keySubpath]?.hasRuntime).toBe(true);
      expect(result.current.typescript.subpaths[keySubpath]?.hasTypes).toBe(true);
    }

    const pyModules = Object.keys(result.current.python.modules);
    for (const mod of [
      "endogent",
      "endogent.bridge",
      "endogent.contracts",
      "endogent.hosts",
      "endogent.plugins",
      "endogent.server",
      "endogent.surface",
    ]) {
      expect(pyModules).toContain(mod);
    }

    // Overload order preserved on defineCodexSurfaceMeta
    const codexMetaSigs = result.current.typescript.subpaths["./hosts"]?.exports.defineCodexSurfaceMeta?.signatures ?? [];
    expect(codexMetaSigs.map(s => s.params[0]?.type)).toEqual([
      "CodexSurfaceOptions<true>",
      "CodexSurfaceOptions<false>",
      "CodexSurfaceOptions<boolean>",
    ]);

    // Type predicate preserved on isOpenAiNavigateNotification
    expect(result.current.typescript.subpaths["./hosts"]?.exports.isOpenAiNavigateNotification?.signatures?.[0]?.typePredicate).toEqual({
      kind: "identifier",
      parameterIndex: 0,
      type: "OpenAiNavigateNotification",
    });

    // Exported constant types recorded (P2-B)
    expect(result.current.typescript.subpaths["./contracts"]?.exports.MAX_RESOURCE_BYTES?.type).toBe("number");

    // Interface/object-type methods, mixed asyncMode, and Python callable aliases/partials/dataclass
    expect(result.current.typescript.subpaths["./contracts"]?.exports.AppSurface?.properties?.read?.signatures?.[0]).toMatchObject({
      asyncMode: "sync",
      minArgs: 0,
      maxArgs: 1,
    });
    expect(result.current.typescript.subpaths["./client"]?.exports.EndogentClient?.properties?.callTool?.signatures?.[0]).toMatchObject({
      asyncMode: "async",
      minArgs: 1,
      maxArgs: 3,
    });
    expect(result.current.typescript.subpaths["./client"]?.exports.HostRequestHandler?.signatures?.[0]?.asyncMode).toBe("mixed");
    expect(result.current.python.modules["endogent.hosts"]?.exports.antigravity_profile).toMatchObject({
      kind: "function",
      signature: { isAsync: false, minPosArgs: 1, maxPosArgs: 2, acceptedArgs: ["entrypoint", "version"] },
    });
    expect(result.current.python.modules["endogent.server"]?.exports.AppSurface).toMatchObject({
      kind: "class",
      init: { minPosArgs: 5, maxPosArgs: 5 },
      properties: ["capabilities", "resource", "tool_meta"],
    });
  });

  it("rejects real endogent API mutations: overload reorder (P1-B), predicate loss (P1-C), callable->union (P1-D), missing import (P1-F), and incomplete baseline (P1-E)", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "api-surface.json"), "utf8")) as ApiSurface;

    // P1-B: Moving broad CodexSurfaceOptions<boolean> overload ahead of specialized overloads FAILS
    const reordered = cloneSurface(baseline);
    const sigs = reordered.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures!;
    reordered.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures = [sigs[2]!, sigs[0]!, sigs[1]!];
    expect(compareApiSurfaces(baseline, reordered)).toMatchObject({
      ok: false,
      breaking: expect.arrayContaining([expect.stringContaining("overload order shadowed")]),
    });

    // P1-C: Removing type predicate from isOpenAiNavigateNotification FAILS
    const noPred = cloneSurface(baseline);
    delete noPred.typescript.subpaths["./hosts"]!.exports.isOpenAiNavigateNotification!.signatures![0]!.typePredicate;
    expect(compareApiSurfaces(baseline, noPred).ok).toBe(false);

    // P1-D: Replacing HostRequestHandler callable alias with string | number FAILS
    const replacedCallable = cloneSurface(baseline);
    replacedCallable.typescript.subpaths["./client"]!.exports.HostRequestHandler = {
      kind: "type",
      hasValue: false,
      typeParams: [],
      union: [{ kind: "type", type: "number" }, { kind: "type", type: "string" }],
    };
    expect(compareApiSurfaces(baseline, replacedCallable).ok).toBe(false);

    // P1-E: Deleting HostRequestHandler.signatures or AppSurface.properties.build.type FAILS validation
    const missingHandlerSigs = cloneSurface(baseline);
    delete missingHandlerSigs.typescript.subpaths["./client"]!.exports.HostRequestHandler!.signatures;
    expect(() => validateApiSurface(missingHandlerSigs)).toThrow(/must declare union, properties, signatures/);

    const missingPropType = cloneSurface(baseline);
    delete missingPropType.typescript.subpaths["./contracts"]!.exports.AppSurface!.properties!.build!.type;
    expect(() => validateApiSurface(missingPropType)).toThrow(/must declare either type or signatures/);

    // P1-F: Removing ./client runtime export condition FAILS
    const noClientRuntime = cloneSurface(baseline);
    noClientRuntime.typescript.subpaths["./client"]!.hasRuntime = false;
    noClientRuntime.typescript.subpaths["./client"]!.conditions = ["types"];
    expect(compareApiSurfaces(baseline, noClientRuntime)).toMatchObject({
      ok: false,
      breaking: expect.arrayContaining([expect.stringContaining("runtime export condition removed")]),
    });

    // P1-5: Adding mandatory ConfirmationOptions.token FAILS
    const addedRequired = cloneSurface(baseline);
    addedRequired.typescript.subpaths["./server"]!.exports.ConfirmationOptions!.properties!.token = {
      optional: false,
      type: "string",
    };
    expect(compareApiSurfaces(baseline, addedRequired).ok).toBe(false);

    // P2-B: Changing MAX_RESOURCE_BYTES from number to string FAILS
    const changedConstType = cloneSurface(baseline);
    changedConstType.typescript.subpaths["./contracts"]!.exports.MAX_RESOURCE_BYTES!.type = '"1048576"';
    expect(compareApiSurfaces(baseline, changedConstType).ok).toBe(false);
  });
});

describe("Round 2 P1-A..P1-H and P2-A..P2-G real fixture regression tests", () => {
  it("P1-A: extracts and compares BOTH call signatures AND properties on callable interfaces, aliases, and variables", () => {
    const dir = createFixtureRepo();
    writeFiles(dir, {
      "src/core/index.ts": `
        export interface CallableIface { (x: string): number; tag: string; }
        export type CallableAlias = { (x: string): number; tag: string };
        export const callableVar: { (x: string): number; tag: string } = Object.assign((x: string) => x.length, { tag: "v1" });
      `,
    });
    const base = extractApiSurface(dir);
    expect(base.typescript.subpaths["./core"]!.exports.CallableIface?.signatures).toHaveLength(1);
    expect(base.typescript.subpaths["./core"]!.exports.CallableIface?.properties?.tag).toMatchObject({ optional: false, type: "string" });
    expect(base.typescript.subpaths["./core"]!.exports.CallableAlias?.signatures).toHaveLength(1);
    expect(base.typescript.subpaths["./core"]!.exports.CallableAlias?.properties?.tag).toMatchObject({ optional: false, type: "string" });
    expect(base.typescript.subpaths["./core"]!.exports.callableVar?.signatures).toHaveLength(1);
    expect(base.typescript.subpaths["./core"]!.exports.callableVar?.properties?.tag).toMatchObject({ optional: false, type: "string" });

    writeFiles(dir, {
      "src/core/index.ts": `
        export interface CallableIface { (x: number): number; tag: string; }
        export type CallableAlias = { (x: number): number; tag: string };
        export const callableVar: (x: string) => number = (x: string) => x.length;
      `,
    });
    const diff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(diff.ok).toBe(false);
    expect(diff.breaking.some(m => m.includes("CallableIface"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("CallableAlias"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("callableVar.tag"))).toBe(true);
  });

  it("P1-C & P2-G: catches type predicate removal, generic constraint narrowing, private/abstract constructors, and multi-hop export type *", () => {
    const dir = createFixtureRepo();
    writeFiles(dir, {
      "src/core/orig.ts": `export class Token { constructor(public id: string) {} }\n`,
      "src/core/mid.ts": `export * from "./orig.js";\n`,
      "src/core/index.ts": `
        export { Token } from "./mid.js";
        export function isToken(v: unknown): v is { id: string } { return Boolean(v); }
        export function identity<T>(x: T): T { return x; }
        export class Box { constructor(public x: string) {} }
        export class Concrete { constructor(public x: string) {} }
      `,
    });
    const base = extractApiSurface(dir);
    expect(base.typescript.subpaths["./core"]!.exports.Token?.hasValue).toBe(true);

    writeFiles(dir, {
      "src/core/mid.ts": `export type * from "./orig.js";\n`,
      "src/core/index.ts": `
        export { Token } from "./mid.js";
        export function isToken(v: unknown): boolean { return Boolean(v); }
        export function identity<T extends string>(x: T): T { return x; }
        export class Box { private constructor(public x: string) {} }
        export abstract class Concrete { constructor(public x: string) {} }
      `,
    });
    const next = extractApiSurface(dir);
    expect(next.typescript.subpaths["./core"]!.exports.Token?.hasValue).toBe(false);
    const diff = compareApiSurfaces(base, next);
    expect(diff.ok).toBe(false);
    expect(diff.breaking.some(m => m.includes("Token") && m.includes("type-only"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("isToken"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("identity"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Box.constructor"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Concrete") && m.includes("abstract"))).toBe(true);
  });

  it("P1-F: validates emitted JS/DTS extensions, missing JSON runtime targets, and missing runtime conditions", () => {
    // Nonexistent .mjs when .ts emits .js MUST fail closed
    const badExtDir = createFixtureRepo();
    writeFiles(badExtDir, {
      "package.json": JSON.stringify({
        name: "bad-ext",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/index.mjs" },
        },
      }),
    });
    expect(() => extractTsApiSurface(badExtDir)).toThrow(/does not match any JavaScript file emitted/);

    // Missing .json runtime target alongside valid declarations MUST fail closed
    const badJsonDir = createFixtureRepo();
    writeFiles(badJsonDir, {
      "package.json": JSON.stringify({
        name: "bad-json",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/missing.json" },
        },
      }),
    });
    expect(() => extractTsApiSurface(badJsonDir)).toThrow(/JSON export subpath/);

    // Removing import condition leaving only types fails compatibility against baseline
    const typesOnlyDir = createFixtureRepo();
    const base = extractApiSurface(typesOnlyDir);
    writeFiles(typesOnlyDir, {
      "package.json": JSON.stringify({
        name: "types-only",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts" },
        },
      }),
    });
    const diff = compareApiSurfaces(base, extractApiSurface(typesOnlyDir));
    expect(diff.ok).toBe(false);
    expect(diff.breaking.some(m => m.includes("runtime export condition removed"))).toBe(true);
  });

  it("P2-A, P2-B, P2-C: supports mixed union & inline object parameter widening while rejecting literal-type & tuple mutations", () => {
    const dir = createFixtureRepo();
    writeFiles(dir, {
      "src/core/index.ts": `
        export type LitUnion = "a" | "b";
        export type MixedUnion = "a" | { x: string };
        export type StrNums = "1" | "2";
        export type Pair = [string, number];
        export function takeLit(v: "a" | "b"): void { void v; }
        export function takeInline(opts: { a: string }): void { void opts; }
      `,
    });
    const base = extractApiSurface(dir);

    // Purely additive widenings MUST PASS
    writeFiles(dir, {
      "src/core/index.ts": `
        export type LitUnion = "a" | "b" | { q: string };
        export type MixedUnion = string | { x: string };
        export type StrNums = "1" | "2";
        export type Pair = [string, number];
        export function takeLit(v: string): void { void v; }
        export function takeInline(opts: { a: string; b?: number }): void { void opts; }
      `,
    });
    const additiveDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(additiveDiff.ok).toBe(true);
    expect(additiveDiff.breaking).toEqual([]);
    expect(additiveDiff.additive.length).toBeGreaterThanOrEqual(4);

    // P2-B breaking mutations ("1"|"2" -> 1|2, [string,number] -> [string,string], required inline field) MUST FAIL
    writeFiles(dir, {
      "src/core/index.ts": `
        export type LitUnion = "a" | "b";
        export type MixedUnion = "a" | { x: string };
        export type StrNums = 1 | 2;
        export type Pair = [string, string];
        export function takeLit(v: "a" | "b"): void { void v; }
        export function takeInline(opts: { a: string; b: number }): void { void opts; }
      `,
    });
    const breakingDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(breakingDiff.ok).toBe(false);
    expect(breakingDiff.breaking.some(m => m.includes("StrNums"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("Pair"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("takeInline"))).toBe(true);
  });

  it("P1-G, P1-H, P2-D, P2-E, P2-F: enforces Python TypedDict Required/NotRequired, __all__/del/rebind, partial kw, posonly+**kw, kwonly->pos_or_kw, __init__ removal, private dataclass inheritance, and init=False", () => {
    const dir = createFixtureRepo();
    rmSync(join(dir, "python/src/endogent/explicit.py"), { force: true });
    writeFiles(dir, {
      "python/src/endogent/core.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Annotated, NotRequired, Required, TypedDict

FTotalFalse = TypedDict("FTotalFalse", {}, total=False)
FTotalTrue = TypedDict("FTotalTrue", {"a": str}, total=True)


def _varargs_fn(x: int, *args: int) -> int:
    return x


bound_fn = partial(_varargs_fn)


def posonly_kw(x: int, /, **kw: object) -> int:
    return x


def kwonly_req(*, x: int) -> int:
    return x


class KwInit:
    def __init__(self, **kw: object):
        self.kw = kw


@dataclass
class _BaseModel:
    base_id: str


@dataclass
class PublicModel(_BaseModel):
    label: str
`,
    });
    const base = extractApiSurface(dir);

    // 1. Additive Python evolutions MUST PASS: NotRequired on total=True, kwonly -> pos_or_kw, field(init=False)
    writeFiles(dir, {
      "python/src/endogent/core.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Annotated, NotRequired, Required, TypedDict

FTotalFalse = TypedDict("FTotalFalse", {"opt": NotRequired[int]}, total=False)
FTotalTrue = TypedDict("FTotalTrue", {"a": str, "opt": Annotated[NotRequired[int], "meta"]}, total=True)


def _varargs_fn(x: int, *args: int) -> int:
    return x


bound_fn = partial(_varargs_fn)


def posonly_kw(x: int, /, **kw: object) -> int:
    return x


def kwonly_req(x: int) -> int:
    return x


class KwInit:
    def __init__(self, **kw: object):
        self.kw = kw


@dataclass
class _BaseModel:
    base_id: str


@dataclass
class PublicModel(_BaseModel):
    label: str
    computed: int = field(init=False)
`,
    });
    const additiveDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(additiveDiff.ok).toBe(true);
    expect(additiveDiff.breaking).toEqual([]);

    // 2. Breaking Python mutations MUST FAIL
    writeFiles(dir, {
      "python/src/endogent/core.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import Annotated, NotRequired, Required, TypedDict

FTotalFalse = TypedDict("FTotalFalse", {"x": Required[int]}, total=False)
FTotalTrue = TypedDict("FTotalTrue", {"a": str}, total=True)


def _varargs_fn(x: int, *args: int) -> int:
    return x


bound_fn = partial(_varargs_fn, x=1)


def posonly_kw(x: int, **kw: object) -> int:
    return x


def kwonly_req(*, x: int) -> int:
    return x


class KwInit:
    pass


@dataclass
class _BaseModel:
    base_id: str
    added_required: int


@dataclass
class PublicModel(_BaseModel):
    label: str
`,
    });
    const breakingDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(breakingDiff.ok).toBe(false);
    expect(breakingDiff.breaking.some(m => m.includes("FTotalFalse.x"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("bound_fn"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("posonly_kw") && m.includes("**kwargs"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("KwInit.__init__"))).toBe(true);
    expect(breakingDiff.breaking.some(m => m.includes("PublicModel.__init__"))).toBe(true);

    // 3. P1-H: __all__.pop() in assignment, conditional slice assignment, del f, and f = None
    const popDir = createFixtureRepo();
    writeFiles(popDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\nremoved = __all__.pop()\n` });
    expect(() => extractPythonApiSurface(popDir)).toThrow(/unsupported mutation __all__\.pop/);

    const sliceDir = createFixtureRepo();
    writeFiles(sliceDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\nif True:\n    __all__[:] = []\n` });
    expect(() => extractPythonApiSurface(sliceDir)).toThrow(/unsupported subscript mutation/);

    const delDir = createFixtureRepo();
    writeFiles(delDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\ndel f\n` });
    expect(() => extractPythonApiSurface(delDir)).toThrow(/unresolved symbol 'f'/);

    const rebindDir = createFixtureRepo();
    writeFiles(rebindDir, { "python/src/endogent/rebind.py": `def f(): pass\n__all__ = ["f"]\n` });
    const rebindBase = extractApiSurface(rebindDir);
    writeFiles(rebindDir, { "python/src/endogent/rebind.py": `def f(): pass\n__all__ = ["f"]\nf = None\n` });
    const rebindDiff = compareApiSurfaces(rebindBase, extractApiSurface(rebindDir));
    expect(rebindDiff.ok).toBe(false);
    expect(rebindDiff.breaking.some(m => m.includes("endogent.rebind.f") && m.includes("kind changed"))).toBe(true);
  });

  it("enforces additive pass, breaking fail, corrupted baseline fail-closed (P1-E), and --update guardrails", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    const bootstrap = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true });
    expect(bootstrap.ok).toBe(true);
    expect(bootstrap.updated).toBe(true);

    // Purely additive changes pass and update cleanly
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "fixture-pkg",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/index.js" },
          "./extra": { types: "./dist/extra/index.d.ts", import: "./dist/extra/index.js" },
          "./core/*.schema.json": "./dist/core/*.schema.json",
        },
      }, null, 2),
      "src/extra/index.ts": `export function extraHelper(flag?: boolean): boolean { return Boolean(flag); }\n`,
      "src/core/index.ts": `
        export * from "./helpers.js";
        export { greet as greetAlias } from "./helpers.js";
        export async function greetAsync(name: string): Promise<string> { return name; }
      `,
    });
    const addRes = runCheckApiCompat({ repoRoot: dir, baselinePath });
    expect(addRes.ok).toBe(true);
    expect(addRes.additive.some(m => m.includes("./extra"))).toBe(true);
    expect(runCheckApiCompat({ repoRoot: dir, baselinePath, update: true }).updated).toBe(true);

    // P1-E: Corrupted baseline (deleted nested signatures or property type) fails closed on BOTH check and --update
    const validRaw = readFileSync(baselinePath, "utf8");
    const strippedAlias = JSON.parse(validRaw) as ApiSurface;
    delete strippedAlias.typescript.subpaths["./core"]!.exports.MaybeAsyncHandler!.signatures;
    writeFileSync(baselinePath, JSON.stringify(strippedAlias, null, 2) + "\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/must declare union, properties, signatures/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/must declare union, properties, signatures/);

    const strippedProp = JSON.parse(validRaw) as ApiSurface;
    delete strippedProp.typescript.subpaths["./core"]!.exports.Config!.properties!.endpoint!.type;
    writeFileSync(baselinePath, JSON.stringify(strippedProp, null, 2) + "\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/must declare either type or signatures/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/must declare either type or signatures/);

    // Repair with allowBreaking
    expect(runCheckApiCompat({ repoRoot: dir, baselinePath, update: true, allowBreaking: true }).updated).toBe(true);
  });

  it("enforces CLI exit codes for --update, corrupted baselines, and --allow-breaking", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    expect(
      spawnSync(process.execPath, [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--allow-breaking"], {
        encoding: "utf8",
      }).status,
    ).toBe(1);

    writeFileSync(baselinePath, "{}\n", "utf8");
    expect(
      spawnSync(process.execPath, [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"], {
        encoding: "utf8",
      }).status,
    ).toBe(1);

    runCheckApiCompat({ repoRoot: dir, baselinePath, update: true, allowBreaking: true });
    const snapshot = readFileSync(baselinePath, "utf8");
    writeFiles(dir, { "src/core/index.ts": `export { greet } from "./helpers.js";\n` });

    const refusedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(refusedUpdate.status).toBe(1);
    expect(refusedUpdate.stderr).toContain("--allow-breaking");
    expect(readFileSync(baselinePath, "utf8")).toBe(snapshot);

    const forcedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update", "--allow-breaking"],
      { encoding: "utf8" },
    );
    expect(forcedUpdate.status, forcedUpdate.stderr).toBe(0);
    expect(readFileSync(baselinePath, "utf8")).not.toBe(snapshot);
  });
});

describe("compareApiSurfaces unit rules", () => {
  it("passes identical surfaces and purely additive TS + Python changes", () => {
    const base = makeBaseSurface();
    expect(compareApiSurfaces(base, cloneSurface(base))).toEqual({ ok: true, breaking: [], additive: [] });

    const next = cloneSurface(base);
    next.typescript.subpaths["./core"]!.exports.Options!.properties!.headers = { optional: true, type: "Record<string, string>" };
    next.typescript.subpaths["./core"]!.exports.Mode!.union!.push({ kind: "type", type: '"balanced"' });
    next.typescript.subpaths["./core"]!.exports.Status!.members!.push("Pending");
    next.python.modules["endogent.core"]!.exports.compute!.signature!.maxPosArgs = 3;
    next.python.modules["endogent.core"]!.exports.compute!.signature!.params.splice(2, 0, {
      name: "extra",
      kind: "pos_or_kw",
      hasDefault: true,
    });
    next.python.modules["endogent.core"]!.exports.compute!.signature!.acceptedArgs.push("extra");

    const diff = compareApiSurfaces(base, next);
    expect(diff.ok).toBe(true);
    expect(diff.breaking).toEqual([]);
    expect(diff.additive.length).toBeGreaterThanOrEqual(4);
  });

  it("rejects breaking TS & Python signature, static, and property mutations", () => {
    const base = makeBaseSurface();

    const droppedStatic = cloneSurface(base);
    delete droppedStatic.typescript.subpaths["./core"]!.exports.Service!.staticMethods!.create;
    expect(compareApiSurfaces(base, droppedStatic).ok).toBe(false);

    const narrowedCtorAccess = cloneSurface(base);
    narrowedCtorAccess.typescript.subpaths["./core"]!.exports.Service!.constructors![0]!.access = "protected";
    expect(compareApiSurfaces(base, narrowedCtorAccess).ok).toBe(false);

    const flippedAsync = cloneSurface(base);
    flippedAsync.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.asyncMode = "async";
    expect(compareApiSurfaces(base, flippedAsync).ok).toBe(false);

    const reorderedPy = cloneSurface(base);
    reorderedPy.python.modules["endogent.core"]!.exports.compute!.signature!.params = [
      { name: "scale", kind: "pos_or_kw", hasDefault: false },
      { name: "value", kind: "pos_or_kw", hasDefault: true },
      { name: "strict", kind: "kwonly", hasDefault: true },
    ];
    expect(compareApiSurfaces(base, reorderedPy).ok).toBe(false);
  });
});
