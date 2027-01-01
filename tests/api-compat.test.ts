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
      type PrivateEvents = {
        addEventListener(type: string, listener: () => void): void;
        removeEventListener(type: string, listener: () => void): void;
      };

      export function onVisible(target: PrivateEvents, listener: () => void): () => void {
        target.addEventListener("visibilitychange", listener);
        return () => target.removeEventListener("visibilitychange", listener);
      }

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

      export type MetaRecord = Readonly<Record<string, unknown>>;

      export interface Config extends MetaRecord {
        endpoint: string;
        readonly build: string;
        timeoutMs?: number;
        subscribe: (schedule: () => void) => () => void;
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

      export const MAX_BYTES = 1024;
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
      jsonExports: {
        "./core/*.schema.json": {
          target: "./dist/core/*.schema.json",
          files: ["dist/core/sample.schema.json"],
        },
      },
      referencedTypes: {},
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
              indexSignatures: [{ keyType: "string", valueType: "unknown", readonly: true }],
              properties: {
                url: { optional: false, readonly: false, type: "string" },
                retries: { optional: true, readonly: false, type: "number" },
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
              indexSignatures: [],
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
                label: { optional: false, readonly: true, type: "string" },
                tag: { optional: true, readonly: false, type: "string" },
              },
              methods: {
                send: {
                  optional: false,
                  readonly: false,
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
                defaultVersion: { optional: false, readonly: true, type: "string" },
              },
              staticMethods: {
                create: {
                  optional: false,
                  readonly: false,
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
  it("matches the current repo with zero breaking diffs and captures subpaths, jsonExports, referencedTypes, and Python modules", () => {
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

    // P1-8: Published JSON wildcard exports persisted in baseline
    expect(result.current.typescript.jsonExports["./contracts/*.schema.json"]?.files).toEqual([
      "dist/contracts/host.schema.json",
      "dist/contracts/mcp.schema.json",
      "dist/contracts/surface.schema.json",
    ]);
    expect(result.current.typescript.jsonExports["./testing/*.json"]?.files).toEqual([
      "dist/testing/host.json",
      "dist/testing/mcp.json",
      "dist/testing/surface.json",
    ]);

    // P1-1: Private Events type reachable through onSurfaceVisible captured structurally
    expect(result.current.typescript.referencedTypes["src/client/lifecycle.ts#Events"]?.properties).toHaveProperty("addEventListener");
    expect(result.current.typescript.referencedTypes["src/client/lifecycle.ts#Events"]?.properties).toHaveProperty("removeEventListener");

    // P1-4: Readonly flags & inherited index signatures captured
    expect(result.current.typescript.subpaths["./contracts"]?.exports.Implementation?.properties?.name).toMatchObject({
      optional: false,
      readonly: false,
      type: "string",
    });
    expect(result.current.typescript.subpaths["./contracts"]?.exports.AppSurface?.properties?.build).toMatchObject({
      optional: false,
      readonly: true,
      type: "string",
    });
    expect(result.current.typescript.subpaths["./contracts"]?.exports.ClientCapabilities?.indexSignatures).toEqual([
      { keyType: "string", valueType: "unknown", readonly: true },
    ]);

    // Overload order, type predicates, and Python aliases/partials/dataclass preserved
    const codexMetaSigs = result.current.typescript.subpaths["./hosts"]?.exports.defineCodexSurfaceMeta?.signatures ?? [];
    expect(codexMetaSigs.map(s => s.params[0]?.type)).toEqual([
      "CodexSurfaceOptions<true>",
      "CodexSurfaceOptions<false>",
      "CodexSurfaceOptions<boolean>",
    ]);
    expect(result.current.typescript.subpaths["./hosts"]?.exports.isOpenAiNavigateNotification?.signatures?.[0]?.typePredicate).toEqual({
      kind: "identifier",
      parameterIndex: 0,
      type: "OpenAiNavigateNotification",
    });
    expect(result.current.typescript.subpaths["./contracts"]?.exports.MAX_RESOURCE_BYTES?.type).toBe("number");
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

  it("rejects real published endogent API mutations across Round 2 and Round 3 findings", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "api-surface.json"), "utf8")) as ApiSurface;

    // Round 2 P1-B: Reordering defineCodexSurfaceMeta overloads FAILS
    const reordered = cloneSurface(baseline);
    const sigs = reordered.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures!;
    reordered.typescript.subpaths["./hosts"]!.exports.defineCodexSurfaceMeta!.signatures = [sigs[2]!, sigs[0]!, sigs[1]!];
    expect(compareApiSurfaces(baseline, reordered)).toMatchObject({
      ok: false,
      breaking: expect.arrayContaining([expect.stringContaining("overload order shadowed")]),
    });

    // Round 2 P1-C: Removing type predicate from isOpenAiNavigateNotification FAILS
    const noPred = cloneSurface(baseline);
    delete noPred.typescript.subpaths["./hosts"]!.exports.isOpenAiNavigateNotification!.signatures![0]!.typePredicate;
    expect(compareApiSurfaces(baseline, noPred).ok).toBe(false);

    // Round 2 P1-D: Replacing HostRequestHandler with string | number FAILS
    const replacedCallable = cloneSurface(baseline);
    replacedCallable.typescript.subpaths["./client"]!.exports.HostRequestHandler = {
      kind: "type",
      hasValue: false,
      typeParams: [],
      union: [{ kind: "type", type: "number" }, { kind: "type", type: "string" }],
    };
    expect(compareApiSurfaces(baseline, replacedCallable).ok).toBe(false);

    // Round 3 P1-1: Adding requiredToken to private Events type FAILS
    const mutatedEvents = cloneSurface(baseline);
    mutatedEvents.typescript.referencedTypes["src/client/lifecycle.ts#Events"]!.properties!.requiredToken = {
      optional: false,
      readonly: false,
      type: "string",
    };
    expect(compareApiSurfaces(baseline, mutatedEvents)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("Events.requiredToken")],
    });

    // Round 3 P1-3: AppSurface.build changing required -> optional FAILS
    const optBuild = cloneSurface(baseline);
    optBuild.typescript.subpaths["./contracts"]!.exports.AppSurface!.properties!.build!.optional = true;
    expect(compareApiSurfaces(baseline, optBuild)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("required -> optional") && expect.stringContaining("AppSurface.build")],
    });

    // Round 3 P1-4: Implementation.name becoming readonly & ClientCapabilities losing Metadata index signature FAIL
    const roImpl = cloneSurface(baseline);
    roImpl.typescript.subpaths["./contracts"]!.exports.Implementation!.properties!.name!.readonly = true;
    expect(compareApiSurfaces(baseline, roImpl)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("became readonly") && expect.stringContaining("Implementation.name")],
    });

    const noIdx = cloneSurface(baseline);
    noIdx.typescript.subpaths["./contracts"]!.exports.ClientCapabilities!.indexSignatures = [];
    expect(compareApiSurfaces(baseline, noIdx)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("index signature removed") && expect.stringContaining("ClientCapabilities")],
    });

    // Round 3 P1-8: Deleting ./contracts/*.schema.json or ./testing/*.json FAILS
    const noSchemas = cloneSurface(baseline);
    delete noSchemas.typescript.jsonExports["./contracts/*.schema.json"];
    expect(compareApiSurfaces(baseline, noSchemas)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("JSON export subpath removed")],
    });

    const noTestingJson = cloneSurface(baseline);
    delete noTestingJson.typescript.jsonExports["./testing/*.json"];
    expect(compareApiSurfaces(baseline, noTestingJson).ok).toBe(false);

    // Round 4 P1-D: Widening Implementation.name from string -> string | undefined FAILS
    const widenedImplName = cloneSurface(baseline);
    widenedImplName.typescript.subpaths["./contracts"]!.exports.Implementation!.properties!.name!.type =
      "string | undefined";
    expect(compareApiSurfaces(baseline, widenedImplName)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("widened incompatibly for readers") && expect.stringContaining("Implementation.name")],
    });

    // Round 5 P1-2: Narrowing inherited readonly index signature on ClientCapabilities (unknown -> object | undefined) FAILS
    const narrowedIdx = cloneSurface(baseline);
    narrowedIdx.typescript.subpaths["./contracts"]!.exports.ClientCapabilities!.indexSignatures![0]!.valueType =
      "object | undefined";
    expect(compareApiSurfaces(baseline, narrowedIdx)).toMatchObject({
      ok: false,
      breaking: [expect.stringContaining("index signature value type changed incompatibly") && expect.stringContaining("ClientCapabilities[string]")],
    });
  });
});

describe("Round 3 P1-1..P1-9 and P2-1 real fixture regression tests", () => {
  it("P1-1, P1-2, P1-3, P1-4, P1-5: catches private type mutation, nested callable property tag, required->optional, readonly, lost index signature, and ambient declare const", () => {
    const dir = createFixtureRepo();
    const base = extractApiSurface(dir);
    expect(base.typescript.referencedTypes["src/core/helpers.ts#PrivateEvents"]).toBeDefined();
    expect(base.typescript.subpaths["./core"]!.exports.MAX_BYTES?.hasValue).toBe(true);

    writeFiles(dir, {
      "src/core/helpers.ts": `
        type PrivateEvents = {
          requiredToken: string;
          addEventListener(type: string, listener: () => void): void;
          removeEventListener(type: string, listener: () => void): void;
        };

        export function onVisible(target: PrivateEvents, listener: () => void): () => void {
          void target.requiredToken;
          target.addEventListener("visibilitychange", listener);
          return () => target.removeEventListener("visibilitychange", listener);
        }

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

        export type MetaRecord = Readonly<Record<string, unknown>>;

        export interface Config {
          readonly endpoint: string;
          readonly build?: string;
          timeoutMs?: number;
          subscribe: {
            (schedule: () => void): () => void;
            tag: string;
          };
          read(options?: { strict?: boolean }): string;
        }

        export type ClientApi = {
          callTool(name: string, args?: Record<string, unknown>): Promise<string>;
          close(): void;
        };

        export type Mode = "fast" | "safe";
        export type Content = string | readonly { type: string }[];
        export type Entrypoint = { type: "thread" } | { type: "global"; greeting?: string };
        export enum Status { Ready = "ready", Closed = "closed" }

        export class Client {
          public readonly name: string;
          public tag?: string;
          public static readonly defaultTimeoutMs = 5000;
          constructor(name: string, tag?: string) { this.name = name; this.tag = tag; }
          public static create(name: string): Client { return new Client(name); }
          ping(): boolean { return true; }
          async send(payload: string, ...flags: string[]): Promise<number> { return payload.length + flags.length; }
        }

        export class VersionConflictError extends Error {
          constructor(readonly expected: string) { super(expected); }
        }

        export function overloadFn(opts: { legacy?: true }): { ui: string; widget: boolean };
        export function overloadFn(opts: { legacy: false }): { ui: string };
        export function overloadFn(opts: { legacy?: boolean }): { ui: string; widget?: boolean };
        export function overloadFn(opts: { legacy?: boolean }) {
          return opts.legacy === false ? { ui: "a" } : { ui: "a", widget: true };
        }

        export const registry = { version: 1, lookup(key: string): string { return key; } };
        export declare const MAX_BYTES: number;
        export const VERSION = "1.0.0";
      `,
    });

    const next = extractApiSurface(dir);
    expect(next.typescript.subpaths["./core"]!.exports.MAX_BYTES?.hasValue).toBe(false);
    const diff = compareApiSurfaces(base, next);
    expect(diff.ok).toBe(false);
    // P1-1: PrivateEvents.requiredToken
    expect(diff.breaking.some(m => m.includes("PrivateEvents.requiredToken"))).toBe(true);
    // P1-2: Nested callable property Config.subscribe.tag
    expect(diff.breaking.some(m => m.includes("Config.subscribe.tag"))).toBe(true);
    // P1-3: Config.build required -> optional
    expect(diff.breaking.some(m => m.includes("Config.build") && m.includes("required -> optional"))).toBe(true);
    // P1-4: Config.endpoint became readonly & Config lost inherited [string] index signature
    expect(diff.breaking.some(m => m.includes("Config.endpoint") && m.includes("readonly"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Config[string]") && m.includes("index signature removed"))).toBe(true);
    // P1-5: export declare const MAX_BYTES lost runtime value
    expect(diff.breaking.some(m => m.includes("MAX_BYTES") && m.includes("ambient"))).toBe(true);

    // Promoting previously private PrivateEvents to a public export with identical shape PASSES as additive
    const promoteDir = createFixtureRepo();
    const promoteBase = extractApiSurface(promoteDir);
    const helpersSrc = readFileSync(join(promoteDir, "src/core/helpers.ts"), "utf8");
    writeFiles(promoteDir, {
      "src/core/helpers.ts": helpersSrc.replace("type PrivateEvents =", "export type PrivateEvents ="),
    });
    const promoteDiff = compareApiSurfaces(promoteBase, extractApiSurface(promoteDir));
    expect(promoteDiff.ok).toBe(true);
    expect(promoteDiff.additive.some(m => m.includes("PrivateEvents"))).toBe(true);

    // Promoting PrivateEvents while simultaneously adding a required property MUST STILL FAIL
    writeFiles(promoteDir, {
      "src/core/helpers.ts": helpersSrc.replace(
        "type PrivateEvents = {",
        "export type PrivateEvents = {\n        requiredToken: string;",
      ),
    });
    const promoteBreakDiff = compareApiSurfaces(promoteBase, extractApiSurface(promoteDir));
    expect(promoteBreakDiff.ok).toBe(false);
    expect(promoteBreakDiff.breaking.some(m => m.includes("PrivateEvents.requiredToken"))).toBe(true);
  });

  it("P1-6: rejects emitDeclarationOnly, noEmit, and declarationDir pointing declarations away from exports", () => {
    for (const [label, extra] of [
      ["emitDeclarationOnly", { emitDeclarationOnly: true }],
      ["noEmit", { noEmit: true }],
      ["declarationDir", { declarationDir: "types" }],
    ] as const) {
      const dir = createFixtureRepo();
      writeFiles(dir, {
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
            ...extra,
          },
          include: ["src/**/*.ts", "src/**/*.json"],
        }),
      });
      expect(() => extractTsApiSurface(dir), `expected ${label} to fail closed`).toThrow(/does not match any/);
    }
  });

  it("P1-7 & P1-8: rejects browser-only nested import, missing ./ prefix, and deleted JSON wildcard exports", () => {
    // Missing "./" prefix MUST fail closed immediately
    const badSyntaxDir = createFixtureRepo();
    writeFiles(badSyntaxDir, {
      "package.json": JSON.stringify({
        name: "bad-syntax",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "dist/core/index.js" },
        },
      }),
    });
    expect(() => extractTsApiSurface(badSyntaxDir)).toThrow(/must start with "\.\/"/);

    // Wrapping import inside browser-only condition loses Node ESM runtime availability
    const browserOnlyDir = createFixtureRepo();
    const base = extractApiSurface(browserOnlyDir);
    writeFiles(browserOnlyDir, {
      "package.json": JSON.stringify({
        name: "browser-only",
        type: "module",
        exports: {
          "./core": {
            types: "./dist/core/index.d.ts",
            import: { browser: "./dist/core/index.js" },
          },
          "./core/*.schema.json": "./dist/core/*.schema.json",
        },
      }),
    });
    const browserDiff = compareApiSurfaces(base, extractApiSurface(browserOnlyDir));
    expect(browserDiff.ok).toBe(false);
    expect(browserDiff.breaking.some(m => m.includes("runtime export condition removed"))).toBe(true);

    // P1-8: Removing published JSON wildcard subpath FAILS comparison
    const removedJsonDir = createFixtureRepo();
    const jsonBase = extractApiSurface(removedJsonDir);
    writeFiles(removedJsonDir, {
      "package.json": JSON.stringify({
        name: "no-json",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/index.js" },
        },
      }),
    });
    const jsonDiff = compareApiSurfaces(jsonBase, extractApiSurface(removedJsonDir));
    expect(jsonDiff.ok).toBe(false);
    expect(jsonDiff.breaking.some(m => m.includes("./core/*.schema.json"))).toBe(true);
  });

  it("Round 4 P1-A, P1-B, P1-C, P1-D: blocks empty-array/numeric/active conditions, exact null JSON exclusions, Python tuple del/walrus, and readable property widening", () => {
    // P1-A: Leading "node": [], "node-addons": null, "module-sync": null block Node ESM fallback; numeric condition key "0" throws
    const condBaseDir = createFixtureRepo();
    const condBase = extractApiSurface(condBaseDir);

    for (const [label, extraCond] of [
      ["node: []", { node: [] }],
      ["node-addons: null", { "node-addons": null }],
      ["module-sync: null", { "module-sync": null }],
    ] as const) {
      const dir = createFixtureRepo();
      writeFiles(dir, {
        "package.json": JSON.stringify({
          name: "cond-block",
          type: "module",
          exports: {
            "./core": {
              types: "./dist/core/index.d.ts",
              ...extraCond,
              import: "./dist/core/index.js",
            },
            "./core/*.schema.json": "./dist/core/*.schema.json",
          },
        }),
      });
      const diff = compareApiSurfaces(condBase, extractApiSurface(dir));
      expect(diff.ok, `expected ${label} to block Node ESM runtime`).toBe(false);
      expect(diff.breaking.some(m => m.includes("runtime export condition removed"))).toBe(true);
    }

    const numericKeyDir = createFixtureRepo();
    writeFiles(numericKeyDir, {
      "package.json": JSON.stringify({
        name: "numeric-key",
        type: "module",
        exports: {
          "./core": {
            "0": null,
            types: "./dist/core/index.d.ts",
            import: "./dist/core/index.js",
          },
        },
      }),
    });
    expect(() => extractTsApiSurface(numericKeyDir)).toThrow(/cannot contain numeric property keys/);

    // P1-B: Exact null exclusion & more-specific wildcard exclusion beat wildcard JSON export
    const jsonExclDir = createFixtureRepo();
    writeFiles(jsonExclDir, {
      "src/core/host.schema.json": JSON.stringify({ type: "object", title: "host" }) + "\n",
    });
    const jsonExclBase = extractApiSurface(jsonExclDir);
    expect(jsonExclBase.typescript.jsonExports["./core/*.schema.json"]?.files).toEqual([
      "dist/core/host.schema.json",
      "dist/core/sample.schema.json",
    ]);

    writeFiles(jsonExclDir, {
      "package.json": JSON.stringify({
        name: "json-excl",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/index.js" },
          "./core/*.schema.json": "./dist/core/*.schema.json",
          "./core/host.schema.json": null,
        },
      }),
    });
    const exactNullDiff = compareApiSurfaces(jsonExclBase, extractApiSurface(jsonExclDir));
    expect(exactNullDiff.ok).toBe(false);
    expect(exactNullDiff.breaking.some(m => m.includes("dist/core/host.schema.json"))).toBe(true);

    writeFiles(jsonExclDir, {
      "package.json": JSON.stringify({
        name: "json-pattern-excl",
        type: "module",
        exports: {
          "./core": { types: "./dist/core/index.d.ts", import: "./dist/core/index.js" },
          "./core/*.schema.json": "./dist/core/*.schema.json",
          "./core/h*.schema.json": null,
        },
      }),
    });
    const patternNullDiff = compareApiSurfaces(jsonExclBase, extractApiSurface(jsonExclDir));
    expect(patternNullDiff.ok).toBe(false);
    expect(patternNullDiff.breaking.some(m => m.includes("dist/core/host.schema.json"))).toBe(true);

    // P1-C: Python tuple del `(embed_bridge,)` and walrus `if (embed_bridge := None): pass`
    const pyDir = createFixtureRepo();
    rmSync(join(pyDir, "python/src/endogent/explicit.py"), { force: true });
    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
def embed_bridge(script: str) -> str:
    return script
`,
    });
    const pyBase = extractApiSurface(pyDir);

    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
def embed_bridge(script: str) -> str:
    return script

if True:
    del (embed_bridge,)
`,
    });
    const tupleDelDiff = compareApiSurfaces(pyBase, extractApiSurface(pyDir));
    expect(tupleDelDiff.ok).toBe(false);
    expect(tupleDelDiff.breaking.some(m => m.includes("embed_bridge") && m.includes("removed"))).toBe(true);

    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
def embed_bridge(script: str) -> str:
    return script

if (embed_bridge := None):
    pass
`,
    });
    const walrusDiff = compareApiSurfaces(pyBase, extractApiSurface(pyDir));
    expect(walrusDiff.ok).toBe(false);
    expect(walrusDiff.breaking.some(m => m.includes("embed_bridge") && m.includes("kind changed"))).toBe(true);

    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
import os

def embed_bridge(script: str) -> str:
    return script

if os.environ.get("X") and (embed_bridge := None):
    pass
`,
    });
    expect(() => extractPythonApiSurface(pyDir)).toThrow(/unresolved dynamic control flow/);

    // Round 5 P1-1: Conditional walrus in assert message or chained comparison comparators[1:] MUST NOT conceal breaking rebind
    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
def _fallback(script: str) -> str:
    return script

def embed_bridge(script: str) -> str:
    return script

embed_bridge = None
assert True, (embed_bridge := _fallback)
`,
    });
    expect(() => extractPythonApiSurface(pyDir)).toThrow(/unresolved dynamic control flow/);

    writeFiles(pyDir, {
      "python/src/endogent/core.py": `
def _fallback(script: str) -> str:
    return script

def embed_bridge(script: str) -> str:
    return script

embed_bridge = None
_check = 1 > 2 > (embed_bridge := _fallback)
`,
    });
    expect(() => extractPythonApiSurface(pyDir)).toThrow(/unresolved dynamic control flow/);

    // P1-D & Round 5 P1-2: Real TS fixture widening readable properties AND narrowing readonly interface index signature MUST FAIL
    const propDir = createFixtureRepo();
    const propBase = extractApiSurface(propDir);
    const helpersSrc = readFileSync(join(propDir, "src/core/helpers.ts"), "utf8");
    writeFiles(propDir, {
      "src/core/helpers.ts": helpersSrc
        .replace("endpoint: string;", "endpoint: string | undefined;")
        .replace("readonly build: string;", "readonly build: string | undefined;")
        .replace("export interface Config extends MetaRecord {", "export interface Config {\n        readonly [key: string]: object | undefined;"),
    });
    const propDiff = compareApiSurfaces(propBase, extractApiSurface(propDir));
    expect(propDiff.ok).toBe(false);
    expect(propDiff.breaking.some(m => m.includes("Config.endpoint") && m.includes("widened incompatibly for readers"))).toBe(true);
    expect(propDiff.breaking.some(m => m.includes("Config.build") && m.includes("widened incompatibly for readers"))).toBe(true);
    expect(propDiff.breaking.some(m => m.includes("Config[string]") && m.includes("index signature value type changed incompatibly"))).toBe(true);
  });

  it("P1-9: catches conditional Python deletion/rebinding (if True and dynamic control flow) while allowing private guards and TYPE_CHECKING", () => {
    const dir = createFixtureRepo();
    rmSync(join(dir, "python/src/endogent/explicit.py"), { force: true });
    writeFiles(dir, {
      "python/src/endogent/core.py": `
from typing import TYPE_CHECKING

_CACHE = {}
if not _CACHE:
    _CACHE = {"ready": True}

if TYPE_CHECKING:
    embed_bridge = None


def embed_bridge(script: str) -> str:
    return script
`,
    });
    const base = extractApiSurface(dir);
    expect(base.python.modules["endogent.core"]!.exports.embed_bridge?.kind).toBe("function");

    // 1. if True: del embed_bridge -> BREAKING (export removed)
    writeFiles(dir, {
      "python/src/endogent/core.py": `
def embed_bridge(script: str) -> str:
    return script

if True:
    del embed_bridge
`,
    });
    const delDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(delDiff.ok).toBe(false);
    expect(delDiff.breaking.some(m => m.includes("embed_bridge") && m.includes("removed"))).toBe(true);

    // 2. if True: embed_bridge = None -> BREAKING (kind changed)
    writeFiles(dir, {
      "python/src/endogent/core.py": `
def embed_bridge(script: str) -> str:
    return script

if True:
    embed_bridge = None
`,
    });
    const rebindDiff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(rebindDiff.ok).toBe(false);
    expect(rebindDiff.breaking.some(m => m.includes("embed_bridge") && m.includes("kind changed"))).toBe(true);

    // 3. Unresolved dynamic control flow mutating public symbol -> FAILS CLOSED
    writeFiles(dir, {
      "python/src/endogent/core.py": `
import os

def embed_bridge(script: str) -> str:
    return script

if os.environ.get("DISABLE"):
    del embed_bridge
`,
    });
    expect(() => extractPythonApiSurface(dir)).toThrow(/unresolved dynamic control flow/);

    // 4. Spoofing TYPE_CHECKING = True does NOT treat it as typing.TYPE_CHECKING
    writeFiles(dir, {
      "python/src/endogent/core.py": `
TYPE_CHECKING = True

def embed_bridge(script: str) -> str:
    return script

if TYPE_CHECKING:
    del embed_bridge
`,
    });
    expect(() => extractPythonApiSurface(dir)).toThrow(/unresolved dynamic control flow/);
  });

  it("P2-1: handles valid cyclic named re-exports without stack overflow", () => {
    const dir = createFixtureRepo();
    writeFiles(dir, {
      "src/core/cycleB.ts": `
        export const extraB = 2;
        export { extraA } from "./index.js";
      `,
      "src/core/index.ts": `
        export * from "./helpers.js";
        export const extraA = 1;
        export { extraB } from "./cycleB.js";
      `,
    });
    const surface = extractTsApiSurface(dir);
    expect(surface.subpaths["./core"]!.exports.extraA).toMatchObject({ hasValue: true, kind: "variable" });
    expect(surface.subpaths["./core"]!.exports.extraB).toMatchObject({ hasValue: true, kind: "variable" });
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
    const diff = compareApiSurfaces(base, extractApiSurface(dir));
    expect(diff.ok).toBe(false);
    expect(diff.breaking.some(m => m.includes("Token"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("isToken"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("identity"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Box.constructor"))).toBe(true);
    expect(diff.breaking.some(m => m.includes("Concrete") && m.includes("abstract"))).toBe(true);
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
    expect(compareApiSurfaces(base, extractApiSurface(dir)).ok).toBe(true);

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

  it("P1-G, P1-H, P2-D, P2-E, P2-F: enforces Python TypedDict, __all__/del/rebind, partial kw, posonly+**kw, kwonly->pos_or_kw, __init__, dataclass inheritance, and init=False", () => {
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
    expect(compareApiSurfaces(base, extractApiSurface(dir)).ok).toBe(true);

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

    const popDir = createFixtureRepo();
    writeFiles(popDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\nremoved = __all__.pop()\n` });
    expect(() => extractPythonApiSurface(popDir)).toThrow(/unsupported mutation __all__\.pop/);

    const sliceDir = createFixtureRepo();
    writeFiles(sliceDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\nif True:\n    __all__[:] = []\n` });
    expect(() => extractPythonApiSurface(sliceDir)).toThrow(/unsupported subscript mutation/);

    const delDir = createFixtureRepo();
    writeFiles(delDir, { "python/src/endogent/bad.py": `def f(): pass\n__all__ = ["f"]\ndel f\n` });
    expect(() => extractPythonApiSurface(delDir)).toThrow(/unresolved symbol 'f'/);
  });

  it("enforces additive pass, corrupted baseline fail-closed (P1-E), and --update CLI guardrails", () => {
    const dir = createFixtureRepo();
    const baselinePath = join(dir, "api-surface.json");

    expect(runCheckApiCompat({ repoRoot: dir, baselinePath, update: true }).updated).toBe(true);
    const validRaw = readFileSync(baselinePath, "utf8");

    // Corrupted baseline (deleted nested signatures, property type, or readonly) fails BOTH check and --update
    const strippedAlias = JSON.parse(validRaw) as ApiSurface;
    delete strippedAlias.typescript.subpaths["./core"]!.exports.MaybeAsyncHandler!.signatures;
    writeFileSync(baselinePath, JSON.stringify(strippedAlias, null, 2) + "\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/must declare union/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/must declare union/);

    const strippedProp = JSON.parse(validRaw) as ApiSurface;
    delete strippedProp.typescript.subpaths["./core"]!.exports.Config!.properties!.endpoint!.type;
    writeFileSync(baselinePath, JSON.stringify(strippedProp, null, 2) + "\n", "utf8");
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath })).toThrow(/must declare type/);
    expect(() => runCheckApiCompat({ repoRoot: dir, baselinePath, update: true })).toThrow(/must declare type/);

    // Restore baseline and test CLI flags
    writeFileSync(baselinePath, validRaw, "utf8");
    expect(
      spawnSync(process.execPath, [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--allow-breaking"], {
        encoding: "utf8",
      }).status,
    ).toBe(1);

    writeFiles(dir, { "src/core/index.ts": `export { greet } from "./helpers.js";\n` });
    const refusedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update"],
      { encoding: "utf8" },
    );
    expect(refusedUpdate.status).toBe(1);
    expect(refusedUpdate.stderr).toContain("--allow-breaking");
    expect(readFileSync(baselinePath, "utf8")).toBe(validRaw);

    const forcedUpdate = spawnSync(
      process.execPath,
      [CLI_SCRIPT, "--repo", dir, "--baseline", baselinePath, "--update", "--allow-breaking"],
      { encoding: "utf8" },
    );
    expect(forcedUpdate.status, forcedUpdate.stderr).toBe(0);
    expect(runCheckApiCompat({ repoRoot: dir, baselinePath }).ok).toBe(true);
  });
});

describe("compareApiSurfaces unit rules", () => {
  it("passes identical surfaces and purely additive TS + Python changes", () => {
    const base = makeBaseSurface();
    expect(compareApiSurfaces(base, cloneSurface(base))).toEqual({ ok: true, breaking: [], additive: [] });

    const next = cloneSurface(base);
    next.typescript.subpaths["./core"]!.exports.Options!.properties!.headers = {
      optional: true,
      readonly: false,
      type: "Record<string, string>",
    };
    next.typescript.subpaths["./core"]!.exports.Mode!.union!.push({ kind: "type", type: '"balanced"' });
    next.typescript.subpaths["./core"]!.exports.Status!.members!.push("Pending");
    next.typescript.jsonExports["./core/*.schema.json"]!.files.push("dist/core/extra.schema.json");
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
    expect(diff.additive.length).toBeGreaterThanOrEqual(5);
  });

  it("rejects breaking TS & Python mutations and invalid baselines", () => {
    const base = makeBaseSurface();
    expect(() => validateApiSurface({})).toThrow(/schemaVersion/);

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
