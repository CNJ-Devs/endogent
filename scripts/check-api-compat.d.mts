export type TsAsyncMode = "sync" | "async" | "mixed";

export interface TsParamInfo {
  optional: boolean;
  rest: boolean;
  type: string;
}

export interface TsSignature {
  asyncMode: TsAsyncMode;
  minArgs: number;
  maxArgs: number | null;
  params: TsParamInfo[];
  returnType: string;
}

export interface TsConstructorSignature {
  minArgs: number;
  maxArgs: number | null;
  params: TsParamInfo[];
}

export interface TsPropertyInfo {
  optional: boolean;
  type?: string;
  signatures?: TsSignature[];
}

export interface TsMethodInfo {
  optional: boolean;
  signatures: TsSignature[];
}

export type TsUnionVariant =
  | { kind: "type"; type: string }
  | { kind: "object"; properties: Record<string, TsPropertyInfo> };

export interface TsSymbolEntry {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable" | "namespace";
  hasValue: boolean;
  signatures?: TsSignature[];
  constructors?: TsConstructorSignature[];
  properties?: Record<string, TsPropertyInfo>;
  methods?: Record<string, TsMethodInfo>;
  staticProperties?: Record<string, TsPropertyInfo>;
  staticMethods?: Record<string, TsMethodInfo>;
  members?: string[];
  union?: TsUnionVariant[];
  type?: string;
  exports?: Record<string, TsSymbolEntry>;
}

export interface TsSubpathSurface {
  exports: Record<string, TsSymbolEntry>;
}

export interface TsApiSurface {
  subpaths: Record<string, TsSubpathSurface>;
}

export type PythonParamKind = "posonly" | "pos_or_kw" | "kwonly";

export interface PythonParamInfo {
  name: string;
  kind: PythonParamKind;
  hasDefault: boolean;
}

export interface PythonSignature {
  isAsync: boolean;
  minPosArgs: number;
  maxPosArgs: number | null;
  hasVarArgs: boolean;
  hasKwargs: boolean;
  params: PythonParamInfo[];
  requiredKwOnlyArgs: string[];
  acceptedArgs: string[];
}

export interface PythonFieldInfo {
  optional: boolean;
}

export interface PythonSymbolEntry {
  kind: "function" | "async_function" | "class" | "typed_dict" | "variable";
  signature?: PythonSignature;
  init?: PythonSignature | null;
  methods?: Record<string, PythonSignature>;
  properties?: string[];
  fields?: Record<string, PythonFieldInfo>;
}

export interface PythonModuleSurface {
  exports: Record<string, PythonSymbolEntry>;
}

export interface PythonApiSurface {
  modules: Record<string, PythonModuleSurface>;
}

export interface ApiSurface {
  schemaVersion: number;
  typescript: TsApiSurface;
  python: PythonApiSurface;
}

export interface ApiCompatComparison {
  ok: boolean;
  breaking: string[];
  additive: string[];
}

export interface RunCheckApiCompatOptions {
  repoRoot?: string;
  baselinePath?: string;
  update?: boolean;
  allowBreaking?: boolean;
}

export interface RunCheckApiCompatResult extends ApiCompatComparison {
  exitCode: number;
  updated: boolean;
  baselinePath: string;
  current: ApiSurface;
  baseline: ApiSurface | null;
}

export function formatApiSurface(surface: ApiSurface): string;
export function validateApiSurface(surface: unknown, label?: string, options?: { allowEmpty?: boolean }): void;
export function extractTsApiSurface(repoRoot?: string): TsApiSurface;
export function extractPythonApiSurface(repoRoot?: string): PythonApiSurface;
export function extractApiSurface(repoRoot?: string): ApiSurface;
export function compareApiSurfaces(baseline: ApiSurface, current: ApiSurface): ApiCompatComparison;
export function runCheckApiCompat(options?: RunCheckApiCompatOptions): RunCheckApiCompatResult;
