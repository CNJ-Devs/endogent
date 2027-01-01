import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCHEMA_VERSION = 1;

const BUILTIN_OBJECT_NAMES = new Set([
  "Array",
  "ReadonlyArray",
  "Date",
  "RegExp",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "WeakMap",
  "WeakSet",
  "Promise",
  "PromiseLike",
  "Function",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "URL",
  "URLSearchParams",
  "AbortSignal",
  "AbortController",
  "Buffer",
]);

const PYTHON_EXTRACTOR_SCRIPT = `
import ast
import json
import pathlib
import sys


def is_staticmethod(node):
    for dec in node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id == "staticmethod":
            return True
        if isinstance(dec, ast.Attribute) and dec.attr == "staticmethod":
            return True
    return False


def is_property_accessor_override(node):
    for dec in node.decorator_list:
        if isinstance(dec, ast.Attribute) and dec.attr in ("setter", "deleter"):
            return True
    return False


def extract_signature(node, strip_receiver=False):
    args = node.args
    posonly = list(args.posonlyargs)
    regular = list(args.args)
    defaults = list(args.defaults)

    if strip_receiver:
        if posonly:
            posonly = posonly[1:]
        elif regular:
            regular = regular[1:]
        if len(defaults) > len(posonly) + len(regular):
            defaults = defaults[len(defaults) - (len(posonly) + len(regular)):]

    all_pos = posonly + regular
    num_pos = len(all_pos)
    num_defaults = min(len(defaults), num_pos)
    min_pos = num_pos - num_defaults
    max_pos = None if args.vararg is not None else num_pos

    required_kw_only = sorted(
        arg.arg
        for arg, default in zip(args.kwonlyargs, args.kw_defaults)
        if default is None
    )
    accepted = sorted(
        [arg.arg for arg in regular] + [arg.arg for arg in args.kwonlyargs]
    )

    return {
        "acceptedArgs": accepted,
        "hasKwargs": args.kwarg is not None,
        "isAsync": isinstance(node, ast.AsyncFunctionDef),
        "maxPosArgs": max_pos,
        "minPosArgs": min_pos,
        "requiredKwOnlyArgs": required_kw_only,
    }


def extract_class(node):
    methods = {}
    for item in node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if item.name.startswith("_"):
                continue
            if is_property_accessor_override(item):
                continue
            methods[item.name] = extract_signature(
                item, strip_receiver=not is_staticmethod(item)
            )
    return {
        "kind": "class",
        "methods": {k: methods[k] for k in sorted(methods)},
    }


def collect_target_names(target):
    names = []
    if isinstance(target, ast.Name):
        names.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            names.extend(collect_target_names(elt))
    return names


def extract_string_sequence(expr):
    if isinstance(expr, (ast.List, ast.Tuple)):
        values = []
        for elt in expr.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                values.append(elt.value)
            else:
                return None
        return values
    return None


def parse_module(path, mod_name):
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(path))
    defs = {}
    reexports = {}
    explicit_all = None

    for node in tree.body:
        if isinstance(node, ast.FunctionDef):
            defs[node.name] = {
                "kind": "function",
                "signature": extract_signature(node, strip_receiver=False),
            }
        elif isinstance(node, ast.AsyncFunctionDef):
            defs[node.name] = {
                "kind": "async_function",
                "signature": extract_signature(node, strip_receiver=False),
            }
        elif isinstance(node, ast.ClassDef):
            defs[node.name] = extract_class(node)
        elif isinstance(node, ast.ImportFrom) and node.level > 0:
            pkg_parts = mod_name.split(".")
            if path.name != "__init__.py":
                pkg_parts = pkg_parts[:-1]
            up = node.level - 1
            if up <= len(pkg_parts):
                base_parts = pkg_parts[: len(pkg_parts) - up] if up else pkg_parts
                target_mod = ".".join(base_parts + ([node.module] if node.module else []))
                for alias in node.names:
                    if alias.name != "*":
                        local_name = alias.asname or alias.name
                        reexports[local_name] = (target_mod, alias.name)
        elif isinstance(node, ast.Assign):
            names = []
            for target in node.targets:
                names.extend(collect_target_names(target))
            if "__all__" in names:
                seq = extract_string_sequence(node.value)
                if seq is not None:
                    explicit_all = seq
            for name in names:
                if name != "__all__":
                    defs[name] = {"kind": "variable"}
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
            if name == "__all__" and node.value is not None:
                seq = extract_string_sequence(node.value)
                if seq is not None:
                    explicit_all = seq
            elif name != "__all__":
                defs[name] = {"kind": "variable"}
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__" and isinstance(node.op, ast.Add) and explicit_all is not None:
                seq = extract_string_sequence(node.value)
                if seq is not None:
                    explicit_all = explicit_all + seq

    return {"defs": defs, "explicit_all": explicit_all, "reexports": reexports}


def main():
    repo_root = pathlib.Path(sys.argv[1])
    pkg_dir = repo_root / "python" / "src" / "endogent"
    if not pkg_dir.is_dir():
        print(json.dumps({"modules": {}}))
        return

    parsed = {}
    for py_file in sorted(pkg_dir.rglob("*.py")):
        rel = py_file.relative_to(pkg_dir)
        parts = rel.parts
        skip = False
        for idx, part in enumerate(parts):
            if idx == len(parts) - 1:
                if part != "__init__.py" and part.startswith("_"):
                    skip = True
            elif part.startswith("_"):
                skip = True
        if skip:
            continue

        if parts[-1] == "__init__.py":
            mod_parts = ("endogent",) + parts[:-1]
        else:
            mod_parts = ("endogent",) + parts[:-1] + (parts[-1][:-3],)
        mod_name = ".".join(mod_parts)
        parsed[mod_name] = parse_module(py_file, mod_name)

    def resolve_symbol(mod_name, sym_name, seen=None):
        if seen is None:
            seen = set()
        key = (mod_name, sym_name)
        if key in seen or mod_name not in parsed:
            return {"kind": "variable"}
        seen.add(key)
        info = parsed[mod_name]
        if sym_name in info["defs"]:
            return info["defs"][sym_name]
        if sym_name in info["reexports"]:
            target_mod, target_name = info["reexports"][sym_name]
            return resolve_symbol(target_mod, target_name, seen)
        return {"kind": "variable"}

    modules = {}
    for mod_name in sorted(parsed):
        info = parsed[mod_name]
        explicit_all = info["explicit_all"]
        exports = {}
        if explicit_all is not None:
            for name in sorted(set(explicit_all)):
                exports[name] = resolve_symbol(mod_name, name)
        else:
            for name in sorted(info["defs"]):
                if not name.startswith("_"):
                    exports[name] = info["defs"][name]
        modules[mod_name] = {"exports": exports}

    print(json.dumps({"modules": modules}))


if __name__ == "__main__":
    main()
`;

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort(compareCodeUnit)) {
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

export function formatApiSurface(surface) {
  return JSON.stringify(sortKeysDeep(surface), null, 2) + "\n";
}

function pickExportEntry(target) {
  if (typeof target === "string") return target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  for (const key of ["types", "import", "default", "require"]) {
    if (key in target) {
      const picked = pickExportEntry(target[key]);
      if (picked) return picked;
    }
  }
  return null;
}

function normalizeExportsMap(exportsField) {
  if (typeof exportsField === "string") return { ".": exportsField };
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    throw new Error("package.json must declare an exports field");
  }
  const keys = Object.keys(exportsField);
  if (keys.length === 0) return {};
  if (keys.every(key => !key.startsWith("."))) {
    return { ".": exportsField };
  }
  return exportsField;
}

function isNonTsExportTarget(subpath, entry) {
  if (/\.(?:json|css|svg|png|wasm|txt|md)$/i.test(entry)) return true;
  if (/\.(?:json|css|svg|png|wasm|txt|md)$/i.test(subpath)) return true;
  return false;
}

function resolveTsSourcePath(repoRoot, outDirRel, rootDirRel, subpath, entry) {
  if (entry.includes("*")) {
    throw new Error(`Cannot statically resolve wildcard TypeScript export subpath "${subpath}" -> "${entry}"`);
  }
  const normalized = entry.replace(/^\.\//, "");
  const outPrefix = outDirRel ? `${outDirRel.replace(/\/+$/, "")}/` : "";
  const rootPrefix = rootDirRel ? `${rootDirRel.replace(/\/+$/, "")}/` : "";

  let relWithoutExt = null;
  if (outPrefix && normalized.startsWith(outPrefix)) {
    const insideOut = normalized.slice(outPrefix.length);
    if (/\.(?:d\.mts|d\.cts|d\.ts|mjs|cjs|js)$/.test(insideOut)) {
      relWithoutExt = insideOut.replace(/\.(?:d\.mts|d\.cts|d\.ts|mjs|cjs|js)$/, "");
    }
  } else if (rootPrefix && normalized.startsWith(rootPrefix) && /\.(?:mts|cts|ts|tsx)$/.test(normalized)) {
    relWithoutExt = normalized.slice(rootPrefix.length).replace(/\.(?:mts|cts|ts|tsx)$/, "");
  } else if (/\.(?:d\.mts|d\.cts|d\.ts|mjs|cjs|js)$/.test(normalized)) {
    relWithoutExt = normalized.replace(/\.(?:d\.mts|d\.cts|d\.ts|mjs|cjs|js)$/, "");
  }

  if (!relWithoutExt) {
    throw new Error(`Declared export subpath "${subpath}" -> "${entry}" could not be mapped to a TypeScript source file`);
  }

  const baseDir = rootDirRel ? resolve(repoRoot, rootDirRel) : resolve(repoRoot);
  for (const ext of [".ts", ".mts", ".tsx"]) {
    const candidate = resolve(baseDir, relWithoutExt + ext);
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    `Declared TypeScript export subpath "${subpath}" -> "${entry}" does not resolve to an existing source file under ${rootDirRel || "."}`,
  );
}

function isAsyncType(type, checker, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);

  if (type.isUnion() || type.isIntersection()) {
    return type.types.some(member => isAsyncType(member, checker, seen));
  }

  const sym = type.getSymbol() ?? type.aliasSymbol;
  if (sym) {
    const name = sym.getName();
    if (name === "Promise" || name === "PromiseLike") return true;
  }

  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (constraint && isAsyncType(constraint, checker, seen)) return true;
  }

  const baseTypes = type.getBaseTypes?.();
  if (baseTypes && baseTypes.length > 0) {
    if (baseTypes.some(base => isAsyncType(base, checker, seen))) return true;
  }

  return false;
}

function extractSignatureParams(signature) {
  const params = signature.getParameters();
  let minArgs = 0;
  let hasRest = false;

  for (let i = 0; i < params.length; i += 1) {
    const param = params[i];
    const decl = param.valueDeclaration;
    const isRest = Boolean(decl && ts.isParameter(decl) && decl.dotDotDotToken);
    if (isRest) {
      hasRest = true;
      break;
    }
    const isOptional = Boolean(
      (param.flags & ts.SymbolFlags.Optional) ||
      (decl && ts.isParameter(decl) && (decl.questionToken || decl.initializer)),
    );
    if (!isOptional) {
      minArgs = i + 1;
    }
  }

  return {
    minArgs,
    maxArgs: hasRest ? null : params.length,
  };
}

function compareSignatureRecords(a, b) {
  if (a.minArgs !== b.minArgs) return a.minArgs - b.minArgs;
  const maxA = a.maxArgs === null ? Number.POSITIVE_INFINITY : a.maxArgs;
  const maxB = b.maxArgs === null ? Number.POSITIVE_INFINITY : b.maxArgs;
  if (maxA !== maxB) return maxA - maxB;
  if (Boolean(a.isAsync) !== Boolean(b.isAsync)) return a.isAsync ? 1 : -1;
  return compareCodeUnit(a.returnType ?? "", b.returnType ?? "");
}

function extractCallSignatures(signatures, checker) {
  const records = signatures.map(sig => {
    const { minArgs, maxArgs } = extractSignatureParams(sig);
    const returnType = sig.getReturnType();
    return {
      isAsync: isAsyncType(returnType, checker),
      maxArgs,
      minArgs,
      returnType: checker.typeToString(returnType),
    };
  });
  records.sort(compareSignatureRecords);
  const deduped = [];
  for (const record of records) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.minArgs === record.minArgs &&
      prev.maxArgs === record.maxArgs &&
      prev.isAsync === record.isAsync &&
      prev.returnType === record.returnType
    ) {
      continue;
    }
    deduped.push(record);
  }
  return deduped;
}

function extractConstructorSignatures(signatures) {
  const records = signatures.map(sig => extractSignatureParams(sig));
  records.sort(compareSignatureRecords);
  const deduped = [];
  for (const record of records) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.minArgs === record.minArgs && prev.maxArgs === record.maxArgs) continue;
    deduped.push(record);
  }
  return deduped;
}

function isLiteralMemberType(type) {
  if (type.flags & ts.TypeFlags.Boolean) return false;
  return Boolean(
    type.flags & (
      ts.TypeFlags.StringLiteral |
      ts.TypeFlags.NumberLiteral |
      ts.TypeFlags.BigIntLiteral |
      ts.TypeFlags.BooleanLiteral |
      ts.TypeFlags.EnumLiteral |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined
    ),
  );
}

function formatLiteralMember(type, checker) {
  if (type.isStringLiteral()) return type.value;
  if (type.isNumberLiteral()) return String(type.value);
  return checker.typeToString(type);
}

function extractLiteralUnionMembers(type, checker) {
  if (type.flags & ts.TypeFlags.Boolean) return null;
  if (type.isUnion()) {
    if (type.types.length === 0 || !type.types.every(isLiteralMemberType)) return null;
    return [...new Set(type.types.map(member => formatLiteralMember(member, checker)))].sort(compareCodeUnit);
  }
  if (isLiteralMemberType(type)) {
    return [formatLiteralMember(type, checker)];
  }
  return null;
}

function isPlainObjectLikeType(type, checker, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);

  const nonObjectFlags =
    ts.TypeFlags.Any |
    ts.TypeFlags.Unknown |
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Void |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Null |
    ts.TypeFlags.Never |
    ts.TypeFlags.TypeParameter |
    ts.TypeFlags.NonPrimitive;

  if (type.flags & nonObjectFlags) return false;
  if (checker.isArrayType(type) || checker.isTupleType(type)) return false;

  if (type.isUnion()) {
    return type.types.length > 0 && type.types.every(member => isPlainObjectLikeType(member, checker, seen));
  }
  if (type.isIntersection()) {
    return type.types.some(member => isPlainObjectLikeType(member, checker, seen)) &&
      !type.types.some(member => Boolean(member.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)));
  }

  const sym = type.getSymbol();
  if (sym && BUILTIN_OBJECT_NAMES.has(sym.getName())) return false;

  return Boolean(type.flags & ts.TypeFlags.Object);
}

function isPublicMemberSymbol(prop) {
  const name = prop.getName();
  if (name.startsWith("__@") || name.startsWith("__#")) return false;
  const declarations = prop.getDeclarations() ?? [];
  for (const decl of declarations) {
    if ("name" in decl && decl.name && ts.isPrivateIdentifier(decl.name)) return false;
    const mods = ts.getCombinedModifierFlags(decl);
    if (mods & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) return false;
  }
  return true;
}

function extractPropertyMap(type, checker) {
  const properties = {};
  for (const prop of checker.getPropertiesOfType(type)) {
    if (!isPublicMemberSymbol(prop)) continue;
    properties[prop.getName()] = {
      optional: Boolean(prop.flags & ts.SymbolFlags.Optional),
    };
  }
  return sortKeysDeep(properties);
}

function extractMembersAndMethods(type, checker) {
  const properties = {};
  const methods = {};

  for (const prop of checker.getPropertiesOfType(type)) {
    if (!isPublicMemberSymbol(prop)) continue;
    const name = prop.getName();
    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);
    const rawType = checker.getTypeOfSymbol(prop);
    const effectiveType = optional ? checker.getNonNullableType(rawType) : rawType;
    const callSigs = checker.getSignaturesOfType(effectiveType, ts.SignatureKind.Call);
    const isMethod =
      Boolean(prop.flags & ts.SymbolFlags.Method) ||
      (callSigs.length > 0 && !(prop.flags & ts.SymbolFlags.GetAccessor));

    if (isMethod && callSigs.length > 0) {
      methods[name] = {
        optional,
        signatures: extractCallSignatures(callSigs, checker),
      };
    } else {
      properties[name] = { optional };
    }
  }

  return {
    methods: sortKeysDeep(methods),
    properties: sortKeysDeep(properties),
  };
}

function extractTsSymbol(exportSymbol, checker, seenNamespaces = new Set()) {
  let sym = exportSymbol;
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = checker.getAliasedSymbol(sym);
  }
  const flags = sym.getFlags();

  if (flags & ts.SymbolFlags.Class) {
    const ctorType = checker.getTypeOfSymbol(sym);
    const instanceType = checker.getDeclaredTypeOfSymbol(sym);
    const constructors = extractConstructorSignatures(
      checker.getSignaturesOfType(ctorType, ts.SignatureKind.Construct),
    );
    const { methods, properties } = extractMembersAndMethods(instanceType, checker);
    return {
      constructors,
      kind: "class",
      methods,
      properties,
    };
  }

  if (flags & ts.SymbolFlags.Enum) {
    const members = [];
    if (sym.exports) {
      sym.exports.forEach((memberSym, key) => {
        if (memberSym.flags & ts.SymbolFlags.EnumMember) {
          members.push(String(key));
        }
      });
    }
    members.sort(compareCodeUnit);
    return {
      kind: "enum",
      members,
    };
  }

  if (flags & ts.SymbolFlags.Function) {
    const type = checker.getTypeOfSymbol(sym);
    const signatures = extractCallSignatures(
      checker.getSignaturesOfType(type, ts.SignatureKind.Call),
      checker,
    );
    return {
      kind: "function",
      signatures,
    };
  }

  if (flags & (ts.SymbolFlags.BlockScopedVariable | ts.SymbolFlags.FunctionScopedVariable | ts.SymbolFlags.Property | ts.SymbolFlags.ExportValue)) {
    const type = checker.getTypeOfSymbol(sym);
    const callSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    const constructSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
    if (callSigs.length > 0 && constructSigs.length === 0) {
      return {
        kind: "function",
        signatures: extractCallSignatures(callSigs, checker),
      };
    }

    const entry = { kind: "variable" };
    if (isPlainObjectLikeType(type, checker)) {
      const { methods, properties } = extractMembersAndMethods(type, checker);
      if (Object.keys(properties).length > 0) entry.properties = properties;
      if (Object.keys(methods).length > 0) entry.methods = methods;
    }
    return entry;
  }

  if (flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) {
    const exports = {};
    if (!seenNamespaces.has(sym)) {
      seenNamespaces.add(sym);
      for (const member of checker.getExportsOfModule(sym)) {
        exports[member.getName()] = extractTsSymbol(member, checker, seenNamespaces);
      }
      seenNamespaces.delete(sym);
    }
    return {
      exports: sortKeysDeep(exports),
      kind: "namespace",
    };
  }

  if (flags & ts.SymbolFlags.Interface) {
    const type = checker.getDeclaredTypeOfSymbol(sym);
    return {
      kind: "interface",
      properties: extractPropertyMap(type, checker),
    };
  }

  if (flags & ts.SymbolFlags.TypeAlias) {
    const type = checker.getDeclaredTypeOfSymbol(sym);
    const literalMembers = extractLiteralUnionMembers(type, checker);
    if (literalMembers) {
      return {
        kind: "type",
        members: literalMembers,
      };
    }
    if (isPlainObjectLikeType(type, checker)) {
      const properties = extractPropertyMap(type, checker);
      if (Object.keys(properties).length > 0) {
        return {
          kind: "type",
          properties,
        };
      }
    }
    const callSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    if (callSigs.length > 0) {
      return {
        kind: "type",
        signatures: extractCallSignatures(callSigs, checker),
      };
    }
    return { kind: "type" };
  }

  return { kind: "variable" };
}

export function extractTsApiSurface(repoRoot = process.cwd()) {
  const root = resolve(repoRoot);
  const pkgPath = resolve(root, "package.json");
  if (!existsSync(pkgPath)) {
    throw new Error(`package.json not found at ${pkgPath}`);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const exportsMap = normalizeExportsMap(pkg.exports);

  const tsconfigBuild = resolve(root, "tsconfig.build.json");
  const tsconfigFallback = resolve(root, "tsconfig.json");
  const tsconfigPath = existsSync(tsconfigBuild) ? tsconfigBuild : tsconfigFallback;
  if (!existsSync(tsconfigPath)) {
    throw new Error(`Neither tsconfig.build.json nor tsconfig.json found under ${root}`);
  }

  const readConfig = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readConfig.error) {
    throw new Error(ts.flattenDiagnosticMessageText(readConfig.error.messageText, "\n"));
  }
  const parsedConfig = ts.parseJsonConfigFileContent(readConfig.config, ts.sys, dirname(tsconfigPath));
  if (parsedConfig.errors.length > 0) {
    throw new Error(
      parsedConfig.errors.map(err => ts.flattenDiagnosticMessageText(err.messageText, "\n")).join("\n"),
    );
  }

  const outDirRel = parsedConfig.options.outDir
    ? relative(root, parsedConfig.options.outDir).replaceAll("\\", "/")
    : "dist";
  const rootDirRel = parsedConfig.options.rootDir
    ? relative(root, parsedConfig.options.rootDir).replaceAll("\\", "/")
    : "src";

  const subpathEntries = [];
  for (const subpath of Object.keys(exportsMap).sort(compareCodeUnit)) {
    if (exportsMap[subpath] === null) continue;
    const entry = pickExportEntry(exportsMap[subpath]);
    if (!entry) {
      throw new Error(`Export subpath "${subpath}" has no resolvable entry target`);
    }
    if (isNonTsExportTarget(subpath, entry)) continue;
    const sourcePath = resolveTsSourcePath(root, outDirRel, rootDirRel, subpath, entry);
    subpathEntries.push({ sourcePath, subpath });
  }

  const rootNames = [...new Set([...parsedConfig.fileNames, ...subpathEntries.map(item => item.sourcePath)])];
  const program = ts.createProgram(rootNames, {
    ...parsedConfig.options,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();

  const subpaths = {};
  for (const { subpath, sourcePath } of subpathEntries) {
    const sourceFile = program.getSourceFile(sourcePath);
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file ${sourcePath} for export subpath "${subpath}"`);
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    const exports = {};
    if (moduleSymbol) {
      for (const exp of checker.getExportsOfModule(moduleSymbol)) {
        exports[exp.getName()] = extractTsSymbol(exp, checker);
      }
    }
    subpaths[subpath] = { exports: sortKeysDeep(exports) };
  }

  return { subpaths: sortKeysDeep(subpaths) };
}

export function extractPythonApiSurface(repoRoot = process.cwd()) {
  const root = resolve(repoRoot);
  const output = execFileSync("python3", ["-c", PYTHON_EXTRACTOR_SCRIPT, root], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return sortKeysDeep(JSON.parse(output));
}

export function extractApiSurface(repoRoot = process.cwd()) {
  return sortKeysDeep({
    python: extractPythonApiSurface(repoRoot),
    schemaVersion: SCHEMA_VERSION,
    typescript: extractTsApiSurface(repoRoot),
  });
}

function isTsSignatureCompatible(baseSig, curSig, checkAsync) {
  if (checkAsync && Boolean(baseSig.isAsync) !== Boolean(curSig.isAsync)) return false;
  if (curSig.minArgs > baseSig.minArgs) return false;
  if (curSig.maxArgs === null) return true;
  return baseSig.maxArgs !== null && curSig.maxArgs >= baseSig.maxArgs;
}

function sameTsSignatureShape(a, b, checkAsync) {
  return (
    a.minArgs === b.minArgs &&
    a.maxArgs === b.maxArgs &&
    (!checkAsync || Boolean(a.isAsync) === Boolean(b.isAsync))
  );
}

function formatTsSig(sig, checkAsync) {
  const max = sig.maxArgs === null ? "∞" : String(sig.maxArgs);
  const asyncTag = checkAsync ? (sig.isAsync ? "async " : "sync ") : "";
  return `${asyncTag}(${sig.minArgs}..${max} args)`;
}

function compareTsSignatures(ref, baseSigs, curSigs, breaking, additive, { checkAsync = true } = {}) {
  const baseList = Array.isArray(baseSigs) ? baseSigs : [];
  const curList = Array.isArray(curSigs) ? curSigs : [];
  let hadBreaking = false;

  for (const baseSig of baseList) {
    const matched = curList.some(curSig => isTsSignatureCompatible(baseSig, curSig, checkAsync));
    if (!matched) {
      hadBreaking = true;
      breaking.push(`TS incompatible signature on ${ref}: baseline ${formatTsSig(baseSig, checkAsync)} has no compatible current signature`);
    }
  }

  if (!hadBreaking) {
    for (const curSig of curList) {
      const existed = baseList.some(baseSig => sameTsSignatureShape(baseSig, curSig, checkAsync));
      if (!existed) {
        additive.push(`TS signature added/widened on ${ref}: ${formatTsSig(curSig, checkAsync)}`);
      }
    }
  }
}

function compareTsProperties(ref, baseProps, curProps, breaking, additive) {
  const baseMap = baseProps ?? {};
  const curMap = curProps ?? {};

  for (const propName of Object.keys(baseMap).sort(compareCodeUnit)) {
    if (!(propName in curMap)) {
      breaking.push(`TS property removed: ${ref}.${propName}`);
      continue;
    }
    if (baseMap[propName].optional === true && curMap[propName].optional === false) {
      breaking.push(`TS property narrowed optional -> required: ${ref}.${propName}`);
    } else if (baseMap[propName].optional === false && curMap[propName].optional === true) {
      additive.push(`TS property widened required -> optional: ${ref}.${propName}`);
    }
  }

  for (const propName of Object.keys(curMap).sort(compareCodeUnit)) {
    if (!(propName in baseMap)) {
      additive.push(`TS property added: ${ref}.${propName}`);
    }
  }
}

function compareTsMethods(ref, baseMethods, curMethods, breaking, additive) {
  const baseMap = baseMethods ?? {};
  const curMap = curMethods ?? {};

  for (const methodName of Object.keys(baseMap).sort(compareCodeUnit)) {
    if (!(methodName in curMap)) {
      breaking.push(`TS method removed: ${ref}.${methodName}`);
      continue;
    }
    const baseMethod = baseMap[methodName];
    const curMethod = curMap[methodName];
    if (baseMethod.optional === true && curMethod.optional === false) {
      breaking.push(`TS method narrowed optional -> required: ${ref}.${methodName}`);
    } else if (baseMethod.optional === false && curMethod.optional === true) {
      additive.push(`TS method widened required -> optional: ${ref}.${methodName}`);
    }
    compareTsSignatures(`${ref}.${methodName}`, baseMethod.signatures, curMethod.signatures, breaking, additive, {
      checkAsync: true,
    });
  }

  for (const methodName of Object.keys(curMap).sort(compareCodeUnit)) {
    if (!(methodName in baseMap)) {
      additive.push(`TS method added: ${ref}.${methodName}`);
    }
  }
}

function compareTsMembers(ref, baseMembers, curMembers, breaking, additive) {
  if (Array.isArray(baseMembers)) {
    if (!Array.isArray(curMembers)) {
      breaking.push(`TS literal/enum member set changed incompatibly on ${ref}`);
      return;
    }
    const baseSet = new Set(baseMembers);
    const curSet = new Set(curMembers);
    for (const member of [...baseSet].sort(compareCodeUnit)) {
      if (!curSet.has(member)) {
        breaking.push(`TS member removed: ${ref} (${JSON.stringify(member)})`);
      }
    }
    for (const member of [...curSet].sort(compareCodeUnit)) {
      if (!baseSet.has(member)) {
        additive.push(`TS member added: ${ref} (${JSON.stringify(member)})`);
      }
    }
  } else if (Array.isArray(curMembers)) {
    breaking.push(`TS type narrowed to literal union on ${ref}`);
  }
}

function compareTsSymbol(ref, baseSym, curSym, breaking, additive) {
  if (baseSym.kind !== curSym.kind) {
    breaking.push(`TS kind changed on ${ref}: ${baseSym.kind} -> ${curSym.kind}`);
    return;
  }

  switch (baseSym.kind) {
    case "function":
      compareTsSignatures(ref, baseSym.signatures, curSym.signatures, breaking, additive, { checkAsync: true });
      break;
    case "class":
      compareTsSignatures(`${ref}.constructor`, baseSym.constructors, curSym.constructors, breaking, additive, {
        checkAsync: false,
      });
      compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive);
      compareTsMethods(ref, baseSym.methods, curSym.methods, breaking, additive);
      break;
    case "interface":
      compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive);
      break;
    case "type":
      if (baseSym.members || curSym.members) {
        compareTsMembers(ref, baseSym.members, curSym.members, breaking, additive);
      }
      if (baseSym.properties || curSym.properties) {
        compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive);
      }
      if (baseSym.signatures || curSym.signatures) {
        compareTsSignatures(ref, baseSym.signatures, curSym.signatures, breaking, additive, { checkAsync: true });
      }
      break;
    case "enum":
      compareTsMembers(ref, baseSym.members, curSym.members, breaking, additive);
      break;
    case "variable":
      if (baseSym.properties || curSym.properties) {
        compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive);
      }
      if (baseSym.methods || curSym.methods) {
        compareTsMethods(ref, baseSym.methods, curSym.methods, breaking, additive);
      }
      break;
    case "namespace": {
      const baseExports = baseSym.exports ?? {};
      const curExports = curSym.exports ?? {};
      for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
        if (!(name in curExports)) {
          breaking.push(`TS export removed: ${ref}.${name}`);
        } else {
          compareTsSymbol(`${ref}.${name}`, baseExports[name], curExports[name], breaking, additive);
        }
      }
      for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
        if (!(name in baseExports)) {
          additive.push(`TS export added: ${ref}.${name}`);
        }
      }
      break;
    }
    default:
      break;
  }
}

function comparePythonSignature(ref, baseSig, curSig, breaking, additive) {
  if (!baseSig || !curSig) {
    if (baseSig && !curSig) breaking.push(`Python signature missing on ${ref}`);
    return;
  }

  const startBreaking = breaking.length;

  if (Boolean(baseSig.isAsync) !== Boolean(curSig.isAsync)) {
    breaking.push(`Python async mismatch on ${ref}: ${Boolean(baseSig.isAsync)} -> ${Boolean(curSig.isAsync)}`);
  }

  if (curSig.minPosArgs > baseSig.minPosArgs) {
    breaking.push(`Python minPosArgs increased on ${ref}: ${baseSig.minPosArgs} -> ${curSig.minPosArgs}`);
  }

  if (baseSig.maxPosArgs === null && curSig.maxPosArgs !== null) {
    breaking.push(`Python variadic *args removed on ${ref} (maxPosArgs null -> ${curSig.maxPosArgs})`);
  } else if (baseSig.maxPosArgs !== null && curSig.maxPosArgs !== null && curSig.maxPosArgs < baseSig.maxPosArgs) {
    breaking.push(`Python maxPosArgs decreased on ${ref}: ${baseSig.maxPosArgs} -> ${curSig.maxPosArgs}`);
  }

  const baseReqKw = new Set(baseSig.requiredKwOnlyArgs ?? []);
  const curReqKw = new Set(curSig.requiredKwOnlyArgs ?? []);
  for (const arg of [...curReqKw].sort(compareCodeUnit)) {
    if (!baseReqKw.has(arg)) {
      breaking.push(`Python new required kw-only arg on ${ref}: ${arg}`);
    }
  }

  const baseAccepted = new Set(baseSig.acceptedArgs ?? []);
  const curAccepted = new Set(curSig.acceptedArgs ?? []);
  if (!curSig.hasKwargs) {
    if (baseSig.hasKwargs) {
      breaking.push(`Python **kwargs removed on ${ref}`);
    }
    for (const arg of [...baseAccepted].sort(compareCodeUnit)) {
      if (!curAccepted.has(arg)) {
        breaking.push(`Python accepted arg removed on ${ref}: ${arg}`);
      }
    }
  }

  if (breaking.length > startBreaking) return;

  if (curSig.minPosArgs < baseSig.minPosArgs) {
    additive.push(`Python minPosArgs relaxed on ${ref}: ${baseSig.minPosArgs} -> ${curSig.minPosArgs}`);
  }

  if (baseSig.maxPosArgs !== null && (curSig.maxPosArgs === null || curSig.maxPosArgs > baseSig.maxPosArgs)) {
    additive.push(`Python maxPosArgs widened on ${ref}: ${baseSig.maxPosArgs} -> ${curSig.maxPosArgs ?? "unbounded"}`);
  }

  for (const arg of [...baseReqKw].sort(compareCodeUnit)) {
    if (!curReqKw.has(arg)) {
      additive.push(`Python kw-only arg made optional on ${ref}: ${arg}`);
    }
  }

  if (!baseSig.hasKwargs && curSig.hasKwargs) {
    additive.push(`Python **kwargs added on ${ref}`);
  }

  for (const arg of [...curAccepted].sort(compareCodeUnit)) {
    if (!baseAccepted.has(arg) && !curReqKw.has(arg)) {
      additive.push(`Python accepted arg added on ${ref}: ${arg}`);
    }
  }
}

function comparePythonSymbol(ref, baseSym, curSym, breaking, additive) {
  if (baseSym.kind !== curSym.kind) {
    breaking.push(`Python kind changed on ${ref}: ${baseSym.kind} -> ${curSym.kind}`);
    return;
  }

  if (baseSym.kind === "function" || baseSym.kind === "async_function") {
    comparePythonSignature(ref, baseSym.signature, curSym.signature, breaking, additive);
    return;
  }

  if (baseSym.kind === "class") {
    const baseMethods = baseSym.methods ?? {};
    const curMethods = curSym.methods ?? {};
    for (const methodName of Object.keys(baseMethods).sort(compareCodeUnit)) {
      if (!(methodName in curMethods)) {
        breaking.push(`Python method removed: ${ref}.${methodName}`);
      } else {
        comparePythonSignature(`${ref}.${methodName}`, baseMethods[methodName], curMethods[methodName], breaking, additive);
      }
    }
    for (const methodName of Object.keys(curMethods).sort(compareCodeUnit)) {
      if (!(methodName in baseMethods)) {
        additive.push(`Python method added: ${ref}.${methodName}`);
      }
    }
  }
}

export function compareApiSurfaces(baseline, current) {
  const breaking = [];
  const additive = [];

  const baseSubpaths = baseline?.typescript?.subpaths ?? {};
  const curSubpaths = current?.typescript?.subpaths ?? {};

  for (const subpath of Object.keys(baseSubpaths).sort(compareCodeUnit)) {
    if (!(subpath in curSubpaths)) {
      breaking.push(`TS subpath removed: ${subpath}`);
      continue;
    }
    const baseExports = baseSubpaths[subpath]?.exports ?? {};
    const curExports = curSubpaths[subpath]?.exports ?? {};
    for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
      if (!(name in curExports)) {
        breaking.push(`TS export removed: ${subpath}#${name}`);
      } else {
        compareTsSymbol(`${subpath}#${name}`, baseExports[name], curExports[name], breaking, additive);
      }
    }
    for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
      if (!(name in baseExports)) {
        additive.push(`TS export added: ${subpath}#${name}`);
      }
    }
  }

  for (const subpath of Object.keys(curSubpaths).sort(compareCodeUnit)) {
    if (!(subpath in baseSubpaths)) {
      additive.push(`TS subpath added: ${subpath}`);
    }
  }

  const baseModules = baseline?.python?.modules ?? {};
  const curModules = current?.python?.modules ?? {};

  for (const modName of Object.keys(baseModules).sort(compareCodeUnit)) {
    if (!(modName in curModules)) {
      breaking.push(`Python module removed: ${modName}`);
      continue;
    }
    const baseExports = baseModules[modName]?.exports ?? {};
    const curExports = curModules[modName]?.exports ?? {};
    for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
      if (!(name in curExports)) {
        breaking.push(`Python export removed: ${modName}.${name}`);
      } else {
        comparePythonSymbol(`${modName}.${name}`, baseExports[name], curExports[name], breaking, additive);
      }
    }
    for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
      if (!(name in baseExports)) {
        additive.push(`Python export added: ${modName}.${name}`);
      }
    }
  }

  for (const modName of Object.keys(curModules).sort(compareCodeUnit)) {
    if (!(modName in baseModules)) {
      additive.push(`Python module added: ${modName}`);
    }
  }

  return {
    additive,
    breaking,
    ok: breaking.length === 0,
  };
}

function validateBaseline(baseline, baselinePath) {
  if (
    !baseline ||
    typeof baseline !== "object" ||
    Array.isArray(baseline) ||
    baseline.schemaVersion !== SCHEMA_VERSION ||
    !baseline.typescript ||
    typeof baseline.typescript !== "object" ||
    !baseline.typescript.subpaths ||
    typeof baseline.typescript.subpaths !== "object" ||
    Array.isArray(baseline.typescript.subpaths) ||
    !baseline.python ||
    typeof baseline.python !== "object" ||
    !baseline.python.modules ||
    typeof baseline.python.modules !== "object" ||
    Array.isArray(baseline.python.modules)
  ) {
    throw new Error(`Invalid API surface baseline schema in ${baselinePath}`);
  }
}

export function runCheckApiCompat({
  repoRoot = process.cwd(),
  baselinePath,
  update = false,
  allowBreaking = false,
} = {}) {
  const root = resolve(repoRoot);
  const resolvedBaseline = baselinePath ? resolve(baselinePath) : resolve(root, "api-surface.json");
  const current = extractApiSurface(root);
  const hasBaseline = existsSync(resolvedBaseline);

  if (!hasBaseline) {
    if (!update) {
      return {
        additive: [],
        baseline: null,
        baselinePath: resolvedBaseline,
        breaking: [`Baseline file not found: ${resolvedBaseline}`],
        current,
        exitCode: 1,
        ok: false,
        updated: false,
      };
    }
    writeFileSync(resolvedBaseline, formatApiSurface(current), "utf8");
    return {
      additive: [],
      baseline: null,
      baselinePath: resolvedBaseline,
      breaking: [],
      current,
      exitCode: 0,
      ok: true,
      updated: true,
    };
  }

  const baseline = JSON.parse(readFileSync(resolvedBaseline, "utf8"));
  validateBaseline(baseline, resolvedBaseline);
  const diff = compareApiSurfaces(baseline, current);

  if (update) {
    if (!diff.ok && !allowBreaking) {
      return {
        ...diff,
        baseline,
        baselinePath: resolvedBaseline,
        current,
        exitCode: 1,
        ok: false,
        updated: false,
      };
    }
    writeFileSync(resolvedBaseline, formatApiSurface(current), "utf8");
    return {
      ...diff,
      baseline,
      baselinePath: resolvedBaseline,
      current,
      exitCode: 0,
      ok: true,
      updated: true,
    };
  }

  return {
    ...diff,
    baseline,
    baselinePath: resolvedBaseline,
    current,
    exitCode: diff.ok ? 0 : 1,
    updated: false,
  };
}

function parseCliArgs(argv) {
  const options = {
    allowBreaking: false,
    baselinePath: undefined,
    repoRoot: process.cwd(),
    update: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update") {
      options.update = true;
    } else if (arg === "--allow-breaking") {
      options.allowBreaking = true;
    } else if (arg === "--baseline") {
      const value = argv[++i];
      if (!value) throw new Error("--baseline requires a file path");
      options.baselinePath = value;
    } else if (arg === "--repo") {
      const value = argv[++i];
      if (!value) throw new Error("--repo requires a directory path");
      options.repoRoot = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.allowBreaking && !options.update) {
    throw new Error("--allow-breaking may only be used together with --update");
  }

  return options;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = runCheckApiCompat(options);
    const tsCount = Object.keys(result.current.typescript.subpaths).length;
    const pyCount = Object.keys(result.current.python.modules).length;

    if (result.updated) {
      const note = result.breaking.length > 0
        ? ` (${result.breaking.length} breaking changes allowed via --allow-breaking)`
        : result.additive.length > 0
          ? ` (+${result.additive.length} additive changes)`
          : "";
      process.stderr.write(
        `Updated ${result.baselinePath} (${tsCount} TS subpaths, ${pyCount} Python modules)${note}.\n`,
      );
      process.exitCode = 0;
    } else if (result.ok) {
      const addNote = result.additive.length > 0 ? `, +${result.additive.length} additive` : "";
      process.stderr.write(
        `API compatibility check passed (${tsCount} TS subpaths, ${pyCount} Python modules, 0 breaking${addNote}).\n`,
      );
      if (result.additive.length > 0) {
        for (const item of result.additive) process.stderr.write(`  + ${item}\n`);
      }
      process.exitCode = 0;
    } else {
      const header = options.update
        ? `Refusing to update ${result.baselinePath}: ${result.breaking.length} breaking change(s) detected (pass --allow-breaking after explicit approval):\n`
        : `API compatibility check failed with ${result.breaking.length} breaking change(s):\n`;
      process.stderr.write(header);
      for (const item of result.breaking) process.stderr.write(`  - ${item}\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`API compatibility check error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
