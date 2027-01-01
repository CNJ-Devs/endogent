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
        strict: true,
      },
      include: ["src/**/*.ts"],
    }, null, 2),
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
                returnType: "Promise<string>",
              }],
            },
            Options: {
              kind: "interface",
              hasValue: false,
              properties: {
                url: { optional: false, type: "string" },
                retries: { optional: true, type: "number" },
              },
            },
            Mode: {
              kind: "type",
              hasValue: false,
              members: ["fast", "safe"],
            },
            Status: {
              kind: "enum",
              hasValue: true,
              members: ["Closed", "Ready"],
            },
            Service: {
              kind: "class",
              hasValue: true,
              constructors: [{
                minArgs: 1,
                maxArgs: 2,
                params: [
                  { optional: false, rest: false, type: "string" },
                  { optional: true, rest: false, type: "string" },
                ],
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
  it("matches the current repo with zero breaking diffs and captures rich TS + Python surfaces", () => {
    const result = runCheckApiCompat({ repoRoot: REPO_ROOT });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.breaking).toEqual([]);

    const tsSubpaths = Object.keys(result.current.typescript.subpaths);
    for (const keySubpath of ["./client", "./server", "./contracts", "./hosts", "./plugins", "./surface", "./testing"]) {
      expect(tsSubpaths).toContain(keySubpath);
    }
    expect(tsSubpaths.some(subpath => subpath.endsWith(".json"))).toBe(false);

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

    // P1-1: runtime value export recorded
    const versionConflict = result.current.typescript.subpaths["./contracts"]?.exports.VersionConflictError;
    expect(versionConflict?.hasValue).toBe(true);
    expect(versionConflict?.kind).toBe("class");
    expect(versionConflict?.constructors?.[0]).toMatchObject({ minArgs: 2, maxArgs: 2 });

    // P1-2: interface & object-type methods capture signatures
    const appSurface = result.current.typescript.subpaths["./contracts"]?.exports.AppSurface;
    expect(appSurface?.properties?.read?.signatures?.[0]).toMatchObject({
      asyncMode: "sync",
      minArgs: 0,
      maxArgs: 1,
    });
    const endogentClient = result.current.typescript.subpaths["./client"]?.exports.EndogentClient;
    expect(endogentClient?.properties?.callTool?.signatures?.[0]).toMatchObject({
      asyncMode: "async",
      minArgs: 1,
      maxArgs: 3,
    });

    // P1-3: all 3 defineCodexSurfaceMeta overloads & both observeAutoResize overloads captured
    expect(result.current.typescript.subpaths["./hosts"]?.exports.defineCodexSurfaceMeta?.signatures).toHaveLength(3);
    expect(result.current.typescript.subpaths["./client"]?.exports.observeAutoResize?.signatures).toHaveLength(2);

    // P1-4: nonliteral unions & discriminated object union variants preserved
    const content = result.current.typescript.subpaths["./client"]?.exports.Content;
    expect(content?.union?.some(v => v.kind === "type" && v.type === "string")).toBe(true);
    const codexEp = result.current.typescript.subpaths["./hosts"]?.exports.CodexSurfaceEntrypoint;
    const globalVariant = codexEp?.union?.find(
      v => v.kind === "object" && v.properties.type?.type === '"global"',
    );
    expect(globalVariant?.kind === "object" && globalVariant.properties.greeting?.optional).toBe(true);

    // P2-9: mixed sync|async return mode preserved on HostRequestHandler
    const hostReqHandler = result.current.typescript.subpaths["./client"]?.exports.HostRequestHandler;
    expect(hostReqHandler?.signatures?.[0]?.asyncMode).toBe("mixed");

    // P1-6: Python callable aliases and functools.partial bindings resolved as callable functions
    const pyHosts = result.current.python.modules["endogent.hosts"]?.exports;
    expect(pyHosts?.define_claude_surface_meta).toMatchObject({
      kind: "function",
      signature: { isAsync: false, minPosArgs: 1, maxPosArgs: 1, acceptedArgs: ["options"] },
    });
    for (const profileFn of [
      "antigravity_profile",
      "codex_profile",
      "claude_profile",
      "cursor_profile",
      "opencode_profile",
      "vscode_profile",
    ]) {
      expect(pyHosts?.[profileFn]).toMatchObject({
        kind: "function",
        signature: { isAsync: false, minPosArgs: 1, maxPosArgs: 2, acceptedArgs: ["entrypoint", "version"] },
      });
    }

    // P2-11: Python dataclass constructor, fields, and @property descriptors captured
    const pyAppSurface = result.current.python.modules["endogent.server"]?.exports.AppSurface;
    expect(pyAppSurface?.kind).toBe("class");
    expect(pyAppSurface?.init).toMatchObject({ minPosArgs: 5, maxPosArgs: 5 });
    expect(pyAppSurface?.properties).toEqual(["capabilities", "resource", "tool_meta"]);
    expect(pyAppSurface?.fields).toMatchObject({
      name: { optional: false },
      uri: { optional: false },
      build: { optional: false },
      ui_sha256: { optional: false },
    });
    expect(pyAppSurface?.methods?.read).toMatchObject({ isAsync: false, minPosArgs: 0, maxPosArgs: 1 });
  });

  it("rejects deleting the first defineCodexSurfaceMeta overload and adding mandatory ConfirmationOptions.token", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "api-surface.json"), "utf8")) as ApiSurface;

    // P1-3: deleting first defineCodexSurfaceMeta overload fails
    const droppedOverload = cloneSurface(baseline);
    droppedOverload.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures =
      baseline.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures!.filter(
        sig => !sig.params[0]?.type.includes("CodexSurfaceOptions<true>"),
      );
    expect(compareApiSurfaces(baseline, droppedOverload).ok).toBe(false);

    // P1-5: adding mandatory token to ConfirmationOptions fails
    const addedRequired = cloneSurface(baseline);
    addedRequired.typescript.subpaths["./server"]!.exports.ConfirmationOptions!.properties!.token = {
      optional: false,
      type: "string",
    };
    expect(compareApiSurfaces(baseline, addedRequired)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("ConfirmationOptions.token")],
    });
  });
});

describe("compareApiSurfaces monotonic compatibility rules", () => {
  it("passes identical surfaces and purely additive TS + Python changes", () => {
    const base = makeBaseSurface();
    expect(compareApiSurfaces(base, cloneSurface(base))).toEqual({ ok: true, breaking: [], additive: [] });

    const next = cloneSurface(base);
    next.typescript.subpaths["./extra"] = {
      exports: {
        extraFn: {
          kind: "function",
          hasValue: true,
          signatures: [{ asyncMode: "sync", minArgs: 0, maxArgs: 0, params: [], returnType: "void" }],
        },
      },
    };
    next.typescript.subpaths["./core"]!.exports.runV2Async = {
      kind: "function",
      hasValue: true,
      signatures: [{
        asyncMode: "async",
        minArgs: 1,
        maxArgs: 1,
        params: [{ optional: false, rest: false, type: "string" }],
        returnType: "Promise<string>",
      }],
    };
    next.typescript.subpaths["./core"]!.exports.run!.signatures = [
      {
        asyncMode: "sync",
        minArgs: 1,
        maxArgs: 3,
        params: [
          { optional: false, rest: false, type: "string | number" },
          { optional: true, rest: false, type: "number" },
          { optional: true, rest: false, type: "boolean" },
        ],
        returnType: "string",
      },
      { asyncMode: "sync", minArgs: 0, maxArgs: 0, params: [], returnType: "string" },
    ];
    next.typescript.subpaths["./core"]!.exports.Options!.properties!.headers = { optional: true, type: "Record<string, string>" };
    next.typescript.subpaths["./core"]!.exports.Mode!.members!.push("balanced");
    next.typescript.subpaths["./core"]!.exports.Status!.members!.push("Pending");

    next.python.modules["endogent.core"]!.exports.compute_async = {
      kind: "async_function",
      signature: {
        isAsync: true,
        minPosArgs: 1,
        maxPosArgs: 2,
        hasVarArgs: false,
        hasKwargs: false,
        params: [
          { name: "value", kind: "pos_or_kw", hasDefault: false },
          { name: "scale", kind: "pos_or_kw", hasDefault: true },
        ],
        requiredKwOnlyArgs: [],
        acceptedArgs: ["scale", "value"],
      },
    };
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
    expect(diff.additive.length).toBeGreaterThanOrEqual(7);
  });

  it("rejects breaking TS changes including param narrowing, return mismatch, and static member removal", () => {
    const base = makeBaseSurface();

    // Removed subpath
    const removedSubpath = cloneSurface(base);
    removedSubpath.typescript.subpaths = {};
    expect(compareApiSurfaces(base, removedSubpath).ok).toBe(false);

    // Deleted export
    const deletedExport = cloneSurface(base);
    delete deletedExport.typescript.subpaths["./core"]!.exports.run;
    expect(compareApiSurfaces(base, deletedExport).ok).toBe(false);

    // Flipping asyncMode sync <-> async
    const flippedSync = cloneSurface(base);
    flippedSync.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.asyncMode = "async";
    expect(compareApiSurfaces(base, flippedSync).ok).toBe(false);

    const flippedAsync = cloneSurface(base);
    flippedAsync.typescript.subpaths["./core"]!.exports.runAsync!.signatures![0]!.asyncMode = "sync";
    expect(compareApiSurfaces(base, flippedAsync).ok).toBe(false);

    // Increasing minArgs, dropping optional param, narrowing param type, changing return type
    const increasedMin = cloneSurface(base);
    increasedMin.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.minArgs = 2;
    expect(compareApiSurfaces(base, increasedMin).ok).toBe(false);

    const droppedOpt = cloneSurface(base);
    droppedOpt.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.maxArgs = 1;
    droppedOpt.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.params.pop();
    expect(compareApiSurfaces(base, droppedOpt).ok).toBe(false);

    const changedRet = cloneSurface(base);
    changedRet.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.returnType = "number";
    expect(compareApiSurfaces(base, changedRet).ok).toBe(false);

    // Removing static method or static property (P2-8)
    const droppedStaticMethod = cloneSurface(base);
    delete droppedStaticMethod.typescript.subpaths["./core"]!.exports.Service!.staticMethods!.create;
    expect(compareApiSurfaces(base, droppedStaticMethod).ok).toBe(false);

    const droppedStaticProp = cloneSurface(base);
    delete droppedStaticProp.typescript.subpaths["./core"]!.exports.Service!.staticProperties!.defaultVersion;
    expect(compareApiSurfaces(base, droppedStaticProp).ok).toBe(false);
  });

  it("fails closed on corrupted or incomplete baselines via deep recursive schema validation (P1-7)", () => {
    const base = makeBaseSurface();
    expect(() => validateApiSurface({})).toThrow(/schemaVersion/);
    expect(() => validateApiSurface({ schemaVersion: 1, typescript: { subpaths: {} }, python: { modules: {} } })).toThrow(/at least one/);

    const missingSigs = cloneSurface(base);
    delete missingSigs.typescript.subpaths["./core"]!.exports.run!.signatures;
    expect(() => compareApiSurfaces(missingSigs, base)).toThrow(/signatures/);

    const badMax = cloneSurface(base);
    badMax.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.maxArgs = 0;
    expect(() => validateApiSurface(badMax)).toThrow(/maxArgs/);

    const badAsyncMode = cloneSurface(base);
    (badAsyncMode.typescript.subpaths["./core"]!.exports.run!.signatures![0] as { asyncMode: string }).asyncMode = "bogus";
    expect(() => validateApiSurface(badAsyncMode)).toThrow(/asyncMode/);
  });
});

describe("real TS and Python extraction covering all P1 and P2 edge cases", () => {
  it("catches P1-1 through P1-6 and P2-8 through P2-11 on real mutated TS + Python fixtures", () => {
    const dir = createFixtureRepo();
    const baseline = extractApiSurface(dir);

    // Verify initial extraction covers static members, tuple bounds, mixed asyncMode, TypedDict, dataclass, partial, __all__
    const coreTs = baseline.typescript.subpaths["./core"]!.exports;
    expect(coreTs.VersionConflictError?.hasValue).toBe(true);
    expect(coreTs.Client?.staticMethods?.create?.signatures?.[0]).toMatchObject({ minArgs: 1, maxArgs: 1, asyncMode: "sync" });
    expect(coreTs.Client?.staticProperties?.defaultTimeoutMs).toMatchObject({ optional: false });
    expect(coreTs.tupleOnly?.signatures?.[0]).toMatchObject({ minArgs: 1, maxArgs: 1 });
    expect(coreTs.MaybeAsyncHandler?.signatures?.[0]?.asyncMode).toBe("mixed");

    const corePy = baseline.python.modules["endogent.core"]!.exports;
    expect(corePy.define_claude_surface_meta).toMatchObject({ kind: "function", signature: { minPosArgs: 1, maxPosArgs: 1 } });
    expect(corePy.antigravity_profile).toMatchObject({ kind: "function", signature: { minPosArgs: 1, maxPosArgs: 2 } });
    expect(corePy.PayloadOptions).toEqual({
      kind: "typed_dict",
      fields: { retries: { optional: true }, url: { optional: false } },
    });
    expect(corePy.SurfaceModel?.properties).toEqual(["resource"]);
    expect(corePy.SurfaceModel?.init).toMatchObject({ minPosArgs: 3, maxPosArgs: 3 });
    expect(Object.keys(baseline.python.modules["endogent.explicit"]!.exports)).toEqual(["compute", "extra_fn", "public_fn"]);

    // Mutate fixture with every single P1 + P2 breaking change
    writeFiles(dir, {
      "src/core/index.ts": `
        export {
          greet, fetchItem, tupleOnly, Config, ClientApi, Mode, Content, Entrypoint,
          Status, Client, overloadFn, registry, VERSION, MaybeAsyncHandler,
        } from "./helpers.js";
        export type { VersionConflictError } from "./helpers.js";
        export { greet as greetAlias } from "./helpers.js";
      `,
      "src/core/helpers.ts": `
        export function greet(name: string, title?: string): string {
          return title ? title + " " + name : name;
        }

        export async function fetchItem(id: string): Promise<string> {
          return id;
        }

        export function tupleOnly(...args: [string, number]): string {
          return args[0] + String(args[1]);
        }

        export type MaybeAsyncHandler = (input: string) => Promise<string>;

        export interface Config {
          endpoint: string;
          timeoutMs?: number;
          token: string;
          read(options: { strict?: boolean }): string;
        }

        export type ClientApi = {
          callTool(name: string, args?: Record<string, unknown>): string;
          close(): void;
        };

        export type Mode = "fast" | "safe";

        export type Content = readonly { type: string }[];

        export type Entrypoint =
          | { type: "thread" }
          | { type: "global"; greeting: string };

        export enum Status {
          Ready = "ready",
          Closed = "closed",
        }

        export class Client {
          public readonly name: string;
          public tag?: string;
          constructor(name: string, tag?: string) {
            this.name = name;
            this.tag = tag;
          }
          ping(): boolean { return true; }
          async send(payload: string, ...flags: string[]): Promise<number> { return payload.length + flags.length; }
        }

        export class VersionConflictError extends Error {
          constructor(readonly expected: string) { super(expected); }
        }

        export function overloadFn(opts: { legacy: false }): { ui: string };
        export function overloadFn(opts: { legacy?: boolean }): { ui: string; widget?: boolean };
        export function overloadFn(opts: { legacy?: boolean }) {
          return opts.legacy === false ? { ui: "a" } : { ui: "a", widget: true };
        }

        export const registry = {
          version: 1,
          extraRuntimeField: "allowed-on-const-object",
          lookup(key: string): string { return key; },
        };

        export const VERSION = "1.0.0";
      `,
      "python/src/endogent/core.py": `
from dataclasses import dataclass, field
from functools import partial
from typing import NotRequired, TypedDict

CONSTANT = 42


def _standard_meta(options: dict, required_extra: str) -> dict:
    return options


def _builtin(host: str, entrypoint: str, required_version: str) -> dict:
    return {"host": host, "entrypoint": entrypoint, "version": required_version}


define_claude_surface_meta = _standard_meta
antigravity_profile = partial(_builtin, "antigravity")


class PayloadOptions(TypedDict):
    url: str
    retries: NotRequired[int]
    mandatory_token: str


def compute(value: str, /, scale: int = 1, *, strict: bool = False) -> str:
    return value


def ordered(b: int, a: str) -> str:
    return f"{a}:{b}"


def with_kwargs(renamed_arg: str, **kwargs: object) -> str:
    return renamed_arg


async def fetch_async(item_id: str) -> str:
    return item_id


@dataclass(frozen=True)
class SurfaceModel:
    name: str
    uri: str
    extra_required: str
    _html: str = field(repr=False)

    def resource(self) -> dict:
        return {"name": self.name, "uri": self.uri}

    def read(self, options: dict | None = None) -> dict:
        return {"html": self._html, "options": options}


class Worker:
    def __init__(self, label: str, required_extra: str, *, retries: int = 0):
        self.label = label
        self.retries = retries

    def run(self, task: str, *, retries: int = 0) -> bool:
        return True

    @staticmethod
    def normalize(text: str) -> str:
        return text.strip()
`,
    });

    const mutated = extractApiSurface(dir);
    const diff = compareApiSurfaces(baseline, mutated);
    expect(diff.ok).toBe(false);

    // P1-1: export type { VersionConflictError }
    expect(diff.breaking.some(m => m.includes("runtime value export removed") && m.includes("VersionConflictError"))).toBe(true);
    // P1-2: interface method Config.read required arg & object-type method ClientApi.callTool sync flip
    expect(diff.breaking.some(m => m.includes("Config.read"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("ClientApi.callTool"))).toBe(true);
    // P1-3: deleted first overload on overloadFn
    expect(diff.breaking.some(m => m.includes("overloadFn"))).toBe(true);
    // P1-4: removed string from Content & made Entrypoint.greeting required
    expect(diff.breaking.some(m => m.includes("./core#Content"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("./core#Entrypoint"))).toBe(true);
    // P1-5: added required token to Config & mandatory_token to Python PayloadOptions TypedDict (while registry.extraRuntimeField is additive!)
    expect(diff.breaking.some(m => m.includes("Config.token"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("PayloadOptions.mandatory_token"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("extraRuntimeField"))).toBe(false);
    expect(diff.additive.some(m => m.includes("extraRuntimeField"))).toBe(true);
    // P1-6: breaking underlying _standard_meta & _builtin breaks define_claude_surface_meta & antigravity_profile
    expect(diff.breaking.some(m => m.includes("define_claude_surface_meta"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("antigravity_profile"))).toBe(true);
    // P2-8: removed Client static create & defaultTimeoutMs
    expect(diff.breaking.some(m => m.includes("Client[static].create"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Client[static].defaultTimeoutMs"))).toBe(true);
    // P2-9: tuple rest [string] -> [string, number] & mixed -> async on MaybeAsyncHandler
    expect(diff.breaking.some(m => m.includes("tupleOnly"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("MaybeAsyncHandler"))).toBe(true);
    // P2-10: pos_or_kw -> posonly on compute, reordered ordered(a,b) -> ordered(b,a), renamed arg with **kwargs
    expect(diff.breaking.some(m => m.includes("endogent.core.compute") && m.includes("posonly"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("endogent.core.ordered") && m.includes("renamed/reordered"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("endogent.core.with_kwargs") && m.includes("renamed/reordered"))).toBe(true);
    // P2-11: SurfaceModel required dataclass field, @property resource converted to method, Worker.__init__ required arg
    expect(diff.breaking.some(m => m.includes("SurfaceModel.__init__"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("SurfaceModel.extra_required"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("@property removed") && m.includes("SurfaceModel.resource"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Worker.__init__"))).toBe(true);
  });

  it("fails closed on Python dynamic __all__ expressions and unresolved __all__ exports (P2-12)", () => {
    const dynamicDir = createFixtureRepo();
    writeFiles(dynamicDir, {
      "python/src/endogent/dynamic.py": `__all__ = [k for k in globals() if not k.startswith("_")]\n`,
    });
    expect(() => extractPythonApiSurface(dynamicDir)).toThrow(/unsupported dynamic __all__/);

    const unresolvedDir = createFixtureRepo();
    writeFiles(unresolvedDir, {
      "python/src/endogent/broken.py": `__all__ = ["does_not_exist"]\n`,
    });
    expect(() => extractPythonApiSurface(unresolvedDir)).toThrow(/unresolved symbol/);
  });

  it("validates BOTH types and import/default targets against tsconfig.build.json included files (P2-13)", () => {
    // Broken import target masked by valid types target must fail closed
    const badImportDir = createFixtureRepo();
    writeFiles(badImportDir, {
      "package.json": JSON.stringify({
        name: "bad-import",
        type: "module",
        exports: {
          "./core": {
            types: "./dist/core/index.d.ts",
            import: "./dist/core/nonexistent.js",
          },
        },
      }),
    });
    expect(() => extractTsApiSurface(badImportDir)).toThrow(/import\/default.*does not resolve/);

    // Mismatched types vs import targets must fail closed
    const mismatchedDir = createFixtureRepo();
    writeFiles(mismatchedDir, {
      "package.json": JSON.stringify({
        name: "mismatch-pkg",
        type: "module",
        exports: {
          "./core": {
            types: "./dist/core/index.d.ts",
            import: "./dist/core/helpers.js",
          },
        },
      }),
    });
    expect(() => extractTsApiSurface(mismatchedDir)).toThrow(/mismatched types/);

    // File excluded from tsconfig.build.json must fail closed
    const excludedDir = createFixtureRepo();
    writeFiles(excludedDir, {
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: { target: "ES2023", module: "NodeNext", rootDir: "src", outDir: "dist", strict: true },
        include: ["src/core/helpers.ts"],
      }),
    });
    expect(() => extractTsApiSurface(excludedDir)).toThrow(/not included/);
  });

  it("enforces additive pass, breaking fail, corrupted baseline fail-closed, and --update guardrails", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    // 1. Bootstrap baseline via update
    const bootstrap = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true });
    expect(bootstrap.ok).toBe(true);
    expect(bootstrap.updated).toBe(true);
    const initialBaseline = readFileSync(baselinePath, "utf8");
    expect(initialBaseline.endsWith("\n")).toBe(true);

    // 2. Apply purely additive TS and Python changes -> check PASSES & update SUCCEEDS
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
      "python/src/endogent/core.py": readFileSync(join(dir, "python/src/endogent/core.py"), "utf8") + `

async def compute_async(value: str, scale: int = 1) -> str:
    return value
`,
    });

    const additiveCheck = runCheckApiCompat({ repoRoot: dir, baselinePath });
    expect(additiveCheck.ok).toBe(true);
    expect(additiveCheck.breaking).toEqual([]);
    expect(additiveCheck.additive.some(msg => msg.includes("./extra"))).toBe(true);
    expect(additiveCheck.additive.some(msg => msg.includes("greetAsync"))).toBe(true);
    expect(additiveCheck.additive.some(msg => msg.includes("compute_async"))).toBe(true);

    const additiveUpdate = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true });
    expect(additiveUpdate.ok).toBe(true);
    expect(additiveUpdate.updated).toBe(true);
    const updatedBaseline = readFileSync(baselinePath, "utf8");
    expect(updatedBaseline).not.toBe(initialBaseline);

    // 3. Corrupted baseline (removed signatures or {}) fails closed on BOTH check AND --update without --allow-breaking (P1-7)
    const stripped = JSON.parse(updatedBaseline) as ApiSurface;
    delete stripped.typescript.subpaths["./core"]!.exports.greet!.signatures;
    writeFileSync(baselinePath, JSON.stringify(stripped, null, 2) + "\n", "utf8");

    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/signatures/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/signatures/);

    writeFileSync(baselinePath, "{}\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/schemaVersion/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/schemaVersion/);

    // --update --allow-breaking repairs corrupted baseline
    const repairUpdate = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true, allowBreaking: true });
    expect(repairUpdate.ok).toBe(true);
    expect(repairUpdate.updated).toBe(true);
    const restoredBaseline = readFileSync(baselinePath, "utf8");

    // 4. Breaking change fails check and refuses update without allowBreaking
    writeFiles(dir, {
      "src/core/index.ts": `
        export * from "./helpers.js";
        export { greet as greetAlias } from "./helpers.js";
      `,
    });

    const refusedUpdate = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true });
    expect(refusedUpdate.ok).toBe(false);
    expect(refusedUpdate.exitCode).toBe(1);
    expect(refusedUpdate.updated).toBe(false);
    expect(readFileSync(baselinePath, "utf8")).toBe(restoredBaseline);

    const forcedUpdate = runCheckApiCompat({ repoRoot: dir, baselinePath, update: true, allowBreaking: true });
    expect(forcedUpdate.ok).toBe(true);
    expect(forcedUpdate.updated).toBe(true);
    expect(runCheckApiCompat({ repoRoot: dir, baselinePath }).ok).toBe(true);
  });

  it("enforces CLI exit codes for --update, corrupted baselines, and --allow-breaking", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    // --allow-breaking without --update fails closed immediately
    const badFlags = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--allow-breaking"],
      { encoding: "utf8" },
    );
    expect(badFlags.status).toBe(1);

    // Corrupted baseline fails CLI --update without --allow-breaking
    writeFileSync(baselinePath, "{}\n", "utf8");
    const badBaselineUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(badBaselineUpdate.status).toBe(1);

    // Bootstrap valid baseline via in-process update, then introduce a breaking change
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
