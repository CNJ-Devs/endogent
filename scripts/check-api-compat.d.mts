export interface TsSignature {
  minArgs: number;
  maxArgs: number | null;
  isAsync: boolean;
  returnType: string;
}

export interface TsConstructorSignature {
  minArgs: number;
  maxArgs: number | null;
}

export interface TsPropertyInfo {
  optional: boolean;
}

export interface TsMethodInfo {
  optional: boolean;
  signatures: TsSignature[];
}

export interface TsSymbolEntry {
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable" | "namespace";
  signatures?: TsSignature[];
  constructors?: TsConstructorSignature[];
  properties?: Record<string, TsPropertyInfo>;
  methods?: Record<string, TsMethodInfo>;
  members?: string[];
  exports?: Record<string, TsSymbolEntry>;
}

export interface TsSubpathSurface {
  exports: Record<string, TsSymbolEntry>;
}

export interface TsApiSurface {
  subpaths: Record<string, TsSubpathSurface>;
}

export interface PythonSignature {
  isAsync: boolean;
  minPosArgs: number;
  maxPosArgs: number | null;
  requiredKwOnlyArgs: string[];
  acceptedArgs: string[];
  hasKwargs: boolean;
}

export interface PythonSymbolEntry {
  kind: "function" | "async_function" | "class" | "variable";
  signature?: PythonSignature;
  methods?: Record<string, PythonSignature>;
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
export function extractTsApiSurface(repoRoot?: string): TsApiSurface;
export function extractPythonApiSurface(repoRoot?: string): PythonApiSurface;
export function extractApiSurface(repoRoot?: string): ApiSurface;
export function compareApiSurfaces(baseline: ApiSurface, current: ApiSurface): ApiCompatComparison;
export function runCheckApiCompat(options?: RunCheckApiCompatOptions): RunCheckApiCompatResult;
