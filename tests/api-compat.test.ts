import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareApiSurfaces,
  extractPythonApiSurface,
  extractTsApiSurface,
  runCheckApiCompat,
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

      export interface Config {
        endpoint: string;
        timeoutMs?: number;
      }

      export type Mode = "fast" | "safe";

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

        constructor(name: string, tag?: string) {
          this.name = name;
          this.tag = tag;
        }

        private hiddenMethod(): void {}

        ping(): boolean {
          return this.#secret.length > 0 && this.internal > 0 && this.scoped > 0;
        }

        async send(payload: string, ...flags: string[]): Promise<number> {
          return payload.length + flags.length;
        }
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
CONSTANT = 42
_INTERNAL = 0


def _helper():
    return True


def compute(value: str, scale: int = 1, *, strict: bool = False) -> str:
    return value


async def fetch_async(item_id: str) -> str:
    return item_id


class Worker:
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

__all__ = ["public_fn", "compute"]


def public_fn(a: str) -> str:
    return a


def unlisted_fn(a: str) -> str:
    return a
`,
  });
  return dir;
}

function emptySurface(): ApiSurface {
  return {
    schemaVersion: 1,
    typescript: { subpaths: {} },
    python: { modules: {} },
  };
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
              signatures: [{ minArgs: 1, maxArgs: 2, isAsync: false, returnType: "string" }],
            },
            runAsync: {
              kind: "function",
              signatures: [{ minArgs: 1, maxArgs: 1, isAsync: true, returnType: "Promise<string>" }],
            },
            Options: {
              kind: "interface",
              properties: {
                url: { optional: false },
                retries: { optional: true },
              },
            },
            Mode: {
              kind: "type",
              members: ["fast", "safe"],
            },
            Status: {
              kind: "enum",
              members: ["Closed", "Ready"],
            },
            Service: {
              kind: "class",
              constructors: [{ minArgs: 1, maxArgs: 2 }],
              properties: {
                label: { optional: false },
                tag: { optional: true },
              },
              methods: {
                send: {
                  optional: false,
                  signatures: [{ minArgs: 1, maxArgs: null, isAsync: true, returnType: "Promise<void>" }],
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
                requiredKwOnlyArgs: [],
                acceptedArgs: ["scale", "strict", "value"],
                hasKwargs: false,
              },
            },
            variadic: {
              kind: "function",
              signature: {
                isAsync: false,
                minPosArgs: 1,
                maxPosArgs: null,
                requiredKwOnlyArgs: ["mode"],
                acceptedArgs: ["first", "mode"],
                hasKwargs: true,
              },
            },
            Worker: {
              kind: "class",
              methods: {
                run: {
                  isAsync: false,
                  minPosArgs: 1,
                  maxPosArgs: 1,
                  requiredKwOnlyArgs: [],
                  acceptedArgs: ["retries", "task"],
                  hasKwargs: false,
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
  it("matches the current repo with zero breaking diffs and covers all public TS subpaths and Python modules", () => {
    const result = runCheckApiCompat({ repoRoot: REPO_ROOT });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.breaking).toEqual([]);
    expect(result.additive).toEqual([]);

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

    const confirmAction = result.current.typescript.subpaths["./server"]?.exports.confirmAction;
    expect(confirmAction?.kind).toBe("function");
    expect(confirmAction?.signatures?.[0]).toMatchObject({ isAsync: true, minArgs: 2, maxArgs: 2 });

    const hostId = result.current.typescript.subpaths["./hosts"]?.exports.HostId;
    expect(hostId?.kind).toBe("type");
    expect(hostId?.members).toContain("antigravity");
    expect(hostId?.members).toContain("cursor");

    const versionConflict = result.current.typescript.subpaths["./contracts"]?.exports.VersionConflictError;
    expect(versionConflict?.kind).toBe("class");
    expect(versionConflict?.constructors).toEqual([{ minArgs: 2, maxArgs: 2 }]);
    expect(versionConflict?.methods?.toRpcError?.signatures?.[0]).toMatchObject({ isAsync: false, minArgs: 0, maxArgs: 0 });

    const pyAppSurface = result.current.python.modules["endogent.server"]?.exports.AppSurface;
    expect(pyAppSurface?.kind).toBe("class");
    expect(pyAppSurface?.methods?.read).toMatchObject({ isAsync: false, minPosArgs: 0, maxPosArgs: 1, acceptedArgs: ["options"] });
  });
});

describe("compareApiSurfaces monotonic compatibility rules", () => {
  it("passes identical surfaces with zero diffs", () => {
    const base = makeBaseSurface();
    const diff = compareApiSurfaces(base, cloneSurface(base));
    expect(diff).toEqual({ ok: true, breaking: [], additive: [] });
  });

  it("allows purely additive TS and Python changes and reports them in additive", () => {
    const base = makeBaseSurface();
    const next = cloneSurface(base);

    next.typescript.subpaths["./extra"] = {
      exports: {
        extraFn: {
          kind: "function",
          signatures: [{ minArgs: 0, maxArgs: 0, isAsync: false, returnType: "void" }],
        },
      },
    };
    next.typescript.subpaths["./core"]!.exports.runV2Async = {
      kind: "function",
      signatures: [{ minArgs: 1, maxArgs: 1, isAsync: true, returnType: "Promise<string>" }],
    };
    next.typescript.subpaths["./core"]!.exports.run!.signatures = [
      { minArgs: 1, maxArgs: 3, isAsync: false, returnType: "string" },
      { minArgs: 0, maxArgs: 0, isAsync: false, returnType: "string" },
    ];
    next.typescript.subpaths["./core"]!.exports.Options!.properties!.headers = { optional: true };
    next.typescript.subpaths["./core"]!.exports.Mode!.members!.push("balanced");
    next.typescript.subpaths["./core"]!.exports.Status!.members!.push("Pending");

    next.python.modules["endogent.core"]!.exports.compute_async = {
      kind: "async_function",
      signature: {
        isAsync: true,
        minPosArgs: 1,
        maxPosArgs: 2,
        requiredKwOnlyArgs: [],
        acceptedArgs: ["scale", "value"],
        hasKwargs: false,
      },
    };
    next.python.modules["endogent.core"]!.exports.compute!.signature!.maxPosArgs = 3;
    next.python.modules["endogent.core"]!.exports.compute!.signature!.acceptedArgs.push("extra");

    const diff = compareApiSurfaces(base, next);
    expect(diff.ok).toBe(true);
    expect(diff.breaking).toEqual([]);
    expect(diff.additive.length).toBeGreaterThanOrEqual(7);
  });

  it("rejects breaking TS changes across subpaths, symbols, signatures, properties, and unions/enums", () => {
    const base = makeBaseSurface();

    // Removed subpath
    const removedSubpath = emptySurface();
    removedSubpath.python = cloneSurface(base).python;
    expect(compareApiSurfaces(base, removedSubpath).ok).toBe(false);

    // Deleted export
    const deletedExport = cloneSurface(base);
    delete deletedExport.typescript.subpaths["./core"]!.exports.run;
    expect(compareApiSurfaces(base, deletedExport)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("./core#run")],
    });

    // Flipping sync -> async and async -> sync
    const flippedSyncToAsync = cloneSurface(base);
    flippedSyncToAsync.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.isAsync = true;
    expect(compareApiSurfaces(base, flippedSyncToAsync).ok).toBe(false);

    const flippedAsyncToSync = cloneSurface(base);
    flippedAsyncToSync.typescript.subpaths["./core"]!.exports.runAsync!.signatures![0]!.isAsync = false;
    expect(compareApiSurfaces(base, flippedAsyncToSync).ok).toBe(false);

    // Increasing minArgs
    const increasedMin = cloneSurface(base);
    increasedMin.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.minArgs = 2;
    expect(compareApiSurfaces(base, increasedMin).ok).toBe(false);

    // Dropping optional parameter (narrowing maxArgs)
    const droppedOptional = cloneSurface(base);
    droppedOptional.typescript.subpaths["./core"]!.exports.run!.signatures![0]!.maxArgs = 1;
    expect(compareApiSurfaces(base, droppedOptional).ok).toBe(false);

    // Removing interface property & flipping optional true -> false
    const removedProp = cloneSurface(base);
    delete removedProp.typescript.subpaths["./core"]!.exports.Options!.properties!.url;
    expect(compareApiSurfaces(base, removedProp).ok).toBe(false);

    const tightenedProp = cloneSurface(base);
    tightenedProp.typescript.subpaths["./core"]!.exports.Options!.properties!.retries!.optional = false;
    expect(compareApiSurfaces(base, tightenedProp).ok).toBe(false);

    // Removing union or enum member
    const removedUnion = cloneSurface(base);
    removedUnion.typescript.subpaths["./core"]!.exports.Mode!.members = ["fast"];
    expect(compareApiSurfaces(base, removedUnion).ok).toBe(false);

    const removedEnum = cloneSurface(base);
    removedEnum.typescript.subpaths["./core"]!.exports.Status!.members = ["Ready"];
    expect(compareApiSurfaces(base, removedEnum).ok).toBe(false);

    // Narrowing class constructor or method rest parameter
    const droppedRest = cloneSurface(base);
    droppedRest.typescript.subpaths["./core"]!.exports.Service!.methods!.send!.signatures![0]!.maxArgs = 2;
    expect(compareApiSurfaces(base, droppedRest).ok).toBe(false);
  });

  it("rejects breaking Python changes across modules, exports, async flips, arity, and kwargs", () => {
    const base = makeBaseSurface();

    // Deleted Python export
    const deletedPy = cloneSurface(base);
    delete deletedPy.python.modules["endogent.core"]!.exports.compute;
    expect(compareApiSurfaces(base, deletedPy).ok).toBe(false);

    // Flipping def -> async def
    const flippedPy = cloneSurface(base);
    flippedPy.python.modules["endogent.core"]!.exports.compute!.kind = "async_function";
    flippedPy.python.modules["endogent.core"]!.exports.compute!.signature!.isAsync = true;
    expect(compareApiSurfaces(base, flippedPy).ok).toBe(false);

    // Increasing minPosArgs
    const moreMinPos = cloneSurface(base);
    moreMinPos.python.modules["endogent.core"]!.exports.compute!.signature!.minPosArgs = 2;
    expect(compareApiSurfaces(base, moreMinPos).ok).toBe(false);

    // Removing *args (maxPosArgs null -> finite)
    const droppedVarargs = cloneSurface(base);
    droppedVarargs.python.modules["endogent.core"]!.exports.variadic!.signature!.maxPosArgs = 2;
    expect(compareApiSurfaces(base, droppedVarargs).ok).toBe(false);

    // Adding required kw-only arg
    const addedReqKw = cloneSurface(base);
    addedReqKw.python.modules["endogent.core"]!.exports.compute!.signature!.requiredKwOnlyArgs = ["force"];
    addedReqKw.python.modules["endogent.core"]!.exports.compute!.signature!.acceptedArgs.push("force");
    expect(compareApiSurfaces(base, addedReqKw).ok).toBe(false);

    // Removing accepted arg without **kwargs
    const renamedArg = cloneSurface(base);
    renamedArg.python.modules["endogent.core"]!.exports.compute!.signature!.acceptedArgs = ["scale", "value"];
    expect(compareApiSurfaces(base, renamedArg).ok).toBe(false);

    // Flipping Python class method sync -> async
    const flippedMethod = cloneSurface(base);
    flippedMethod.python.modules["endogent.core"]!.exports.Worker!.methods!.run!.isAsync = true;
    expect(compareApiSurfaces(base, flippedMethod).ok).toBe(false);
  });
});

describe("real TS and Python extraction on hermetic fixture projects", () => {
  it("extracts TS re-exports, classes, enums, unions, variable objects, and Python __all__ accurately", () => {
    const dir = createFixtureRepo();

    const tsSurface = extractTsApiSurface(dir);
    const core = tsSurface.subpaths["./core"]?.exports;
    expect(core).toBeDefined();
    expect(core?.greet).toMatchObject({
      kind: "function",
      signatures: [{ minArgs: 1, maxArgs: 2, isAsync: false }],
    });
    expect(core?.greetAlias).toMatchObject({
      kind: "function",
      signatures: [{ minArgs: 1, maxArgs: 2, isAsync: false }],
    });
    expect(core?.fetchItem).toMatchObject({
      kind: "function",
      signatures: [{ minArgs: 1, maxArgs: 1, isAsync: true }],
    });
    expect(core?.Config).toEqual({
      kind: "interface",
      properties: { endpoint: { optional: false }, timeoutMs: { optional: true } },
    });
    expect(core?.Mode).toEqual({ kind: "type", members: ["fast", "safe"] });
    expect(core?.Status).toEqual({ kind: "enum", members: ["Closed", "Ready"] });
    expect(core?.Client).toMatchObject({
      kind: "class",
      constructors: [{ minArgs: 1, maxArgs: 2 }],
      properties: { name: { optional: false }, tag: { optional: true } },
    });
    expect(core?.Client?.properties).not.toHaveProperty("internal");
    expect(core?.Client?.properties).not.toHaveProperty("scoped");
    expect(core?.Client?.methods).not.toHaveProperty("hiddenMethod");
    expect(core?.Client?.methods?.send?.signatures?.[0]).toMatchObject({ isAsync: true, minArgs: 1, maxArgs: null });
    expect(core?.registry).toMatchObject({
      kind: "variable",
      properties: { version: { optional: false } },
      methods: { lookup: { optional: false, signatures: [{ isAsync: false, minArgs: 1, maxArgs: 1 }] } },
    });
    expect(core?.VERSION).toEqual({ kind: "variable" });

    const pySurface = extractPythonApiSurface(dir);
    expect(Object.keys(pySurface.modules)).toEqual(["endogent", "endogent.core", "endogent.explicit"]);
    const pyCore = pySurface.modules["endogent.core"]?.exports;
    expect(pyCore).not.toHaveProperty("_INTERNAL");
    expect(pyCore).not.toHaveProperty("_helper");
    expect(pyCore?.CONSTANT).toEqual({ kind: "variable" });
    expect(pyCore?.compute).toEqual({
      kind: "function",
      signature: {
        isAsync: false,
        minPosArgs: 1,
        maxPosArgs: 2,
        requiredKwOnlyArgs: [],
        acceptedArgs: ["scale", "strict", "value"],
        hasKwargs: false,
      },
    });
    expect(pyCore?.fetch_async).toMatchObject({ kind: "async_function", signature: { isAsync: true } });
    expect(pyCore?.Worker?.methods).not.toHaveProperty("_private");
    expect(pyCore?.Worker?.methods?.run).toMatchObject({ minPosArgs: 1, maxPosArgs: 1, acceptedArgs: ["retries", "task"] });
    expect(pyCore?.Worker?.methods?.normalize).toMatchObject({ minPosArgs: 1, maxPosArgs: 1, acceptedArgs: ["text"] });

    const pyExplicit = pySurface.modules["endogent.explicit"]?.exports;
    expect(Object.keys(pyExplicit ?? {})).toEqual(["compute", "public_fn"]);
    expect(pyExplicit?.compute?.kind).toBe("function");
  });

  it("fails closed when a declared TS export subpath cannot resolve to a source file", () => {
    const dir = createFixtureRepo();
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "broken-pkg",
        type: "module",
        exports: {
          "./missing": { types: "./dist/missing/index.d.ts", import: "./dist/missing/index.js" },
        },
      }),
    });
    expect(() => extractTsApiSurface(dir)).toThrow(/does not resolve/);
  });

  it("enforces additive pass, breaking fail, and --update safety guardrails end-to-end via CLI", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    // 1. Bootstrap baseline via CLI --update
    const bootstrap = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(bootstrap.status, bootstrap.stderr).toBe(0);
    const initialBaseline = readFileSync(baselinePath, "utf8");
    expect(initialBaseline.endsWith("\n")).toBe(true);

    // 2. Apply purely additive TS and Python changes -> default check PASSES and --update SUCCEEDS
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
      "src/core/helpers.ts": `
        export function greet(name: string, title?: string, suffix?: string): string {
          return [title, name, suffix].filter(Boolean).join(" ");
        }

        export async function greetAsync(name: string): Promise<string> {
          return name;
        }

        export async function fetchItem(id: string): Promise<string> {
          return id;
        }

        export interface Config {
          endpoint: string;
          timeoutMs?: number;
          retryCount?: number;
        }

        export type Mode = "fast" | "safe" | "balanced";

        export enum Status {
          Ready = "ready",
          Closed = "closed",
          Pending = "pending",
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

        export const registry = {
          version: 1,
          lookup(key: string): string { return key; },
        };

        export const VERSION = "1.0.0";
      `,
      "python/src/endogent/core.py": `
CONSTANT = 42


def compute(value: str, scale: int = 1, extra: str = "", *, strict: bool = False) -> str:
    return value


async def compute_async(value: str) -> str:
    return value


async def fetch_async(item_id: str) -> str:
    return item_id


class Worker:
    def run(self, task: str, *, retries: int = 0) -> bool:
        return True

    @staticmethod
    def normalize(text: str) -> str:
        return text.strip()
`,
    });

    const additiveCheck = runCheckApiCompat({ repoRoot: dir, baselinePath });
    expect(additiveCheck.ok).toBe(true);
    expect(additiveCheck.breaking).toEqual([]);
    expect(additiveCheck.additive.some(msg => msg.includes("./extra"))).toBe(true);
    expect(additiveCheck.additive.some(msg => msg.includes("greetAsync"))).toBe(true);
    expect(additiveCheck.additive.some(msg => msg.includes("retryCount"))).toBe(true);
    expect(additiveCheck.additive.some(msg => msg.includes("compute_async"))).toBe(true);

    const additiveUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(additiveUpdate.status, additiveUpdate.stderr).toBe(0);
    const updatedBaseline = readFileSync(baselinePath, "utf8");
    expect(updatedBaseline).not.toBe(initialBaseline);

    // 3. Introduce breaking TS + Python mutations -> check FAILS, --update REFUSES without --allow-breaking
    writeFiles(dir, {
      "src/core/helpers.ts": `
        export async function greet(name: string): Promise<string> {
          return name;
        }

        export function fetchItem(id: string, requiredExtra: number): string {
          return id + String(requiredExtra);
        }

        export interface Config {
          timeoutMs: number;
        }

        export type Mode = "fast";

        export enum Status {
          Ready = "ready",
        }

        export class Client {
          public readonly name: string;
          constructor(name: string) { this.name = name; }
          ping(): boolean { return true; }
          async send(payload: string): Promise<number> { return payload.length; }
        }

        export const registry = {
          version: 1,
          lookup(key: string): string { return key; },
        };

        export const VERSION = "1.0.0";
      `,
      "python/src/endogent/core.py": `
CONSTANT = 42


async def compute(value: str, scale: int) -> str:
    return value


class Worker:
    def run(self, task: str, *, retries: int = 0) -> bool:
        return True

    @staticmethod
    def normalize(text: str) -> str:
        return text.strip()
`,
    });

    const breakingCheck = runCheckApiCompat({ repoRoot: dir, baselinePath });
    expect(breakingCheck.ok).toBe(false);
    expect(breakingCheck.exitCode).toBe(1);
    expect(breakingCheck.breaking.some(msg => msg.includes("./core#greetAsync"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("./core#greet"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("./core#fetchItem"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("Config.endpoint"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("Config.timeoutMs"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("Mode"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("Status"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("endogent.core.fetch_async"))).toBe(true);
    expect(breakingCheck.breaking.some(msg => msg.includes("endogent.core.compute"))).toBe(true);

    const refusedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(refusedUpdate.status).toBe(1);
    expect(refusedUpdate.stderr).toContain("--allow-breaking");
    expect(readFileSync(baselinePath, "utf8")).toBe(updatedBaseline);

    // --allow-breaking without --update must fail closed
    const badFlags = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--allow-breaking"],
      { encoding: "utf8" },
    );
    expect(badFlags.status).toBe(1);

    // --update --allow-breaking succeeds and overwrites baseline
    const forcedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update", "--allow-breaking"],
      { encoding: "utf8" },
    );
    expect(forcedUpdate.status, forcedUpdate.stderr).toBe(0);
    expect(readFileSync(baselinePath, "utf8")).not.toBe(updatedBaseline);
    expect(runCheckApiCompat({ repoRoot: dir, baselinePath }).ok).toBe(true);

    // Corrupted / empty baseline must fail closed rather than silently passing
    writeFileSync(baselinePath, "{}\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/Invalid API surface baseline schema/);
  });
});
