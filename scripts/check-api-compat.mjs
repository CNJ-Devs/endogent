import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SCHEMA_VERSION = 1;
const TS_KINDS = new Set(["function", "class", "interface", "type", "enum", "variable", "namespace"]);
const ASYNC_MODES = new Set(["sync", "async", "mixed"]);
const CTOR_ACCESS_LEVELS = new Set(["public", "protected", "private"]);
const CTOR_ACCESS_RANK = { private: 0, protected: 1, public: 2 };
const TYPE_PREDICATE_KINDS = new Set(["this", "identifier", "asserts_this", "asserts_identifier"]);
const PY_KINDS = new Set(["function", "async_function", "class", "typed_dict", "variable"]);
const PY_PARAM_KINDS = new Set(["posonly", "pos_or_kw", "kwonly"]);

const NODE_IMPORT_CONDITIONS = new Set(["node", "import", "node-addons", "module-sync", "default"]);
const NODE_REQUIRE_CONDITIONS = new Set(["node", "require", "node-addons", "module-sync", "default"]);
const NODE_TYPES_CONDITIONS = new Set(["types", "node", "import", "default"]);
const TS_CHECK_FLAG_READONLY = 8; // ts.CheckFlags.Readonly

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


def decorator_names(node):
    names = []
    for dec in node.decorator_list:
        target = dec.func if isinstance(dec, ast.Call) else dec
        if isinstance(target, ast.Name):
            names.append(target.id)
        elif isinstance(target, ast.Attribute):
            names.append(target.attr)
    return names


def is_staticmethod(node):
    return "staticmethod" in decorator_names(node)


def is_property_getter(node):
    return any(name in ("property", "cached_property") for name in decorator_names(node))


def is_property_accessor_override(node):
    for dec in node.decorator_list:
        if isinstance(dec, ast.Attribute) and dec.attr in ("setter", "deleter"):
            return True
    return False


def get_dataclass_options(node, dc_names, dc_modules):
    for dec in node.decorator_list:
        target = dec.func if isinstance(dec, ast.Call) else dec
        matched = False
        if isinstance(target, ast.Name) and target.id in dc_names:
            matched = True
        elif (
            isinstance(target, ast.Attribute)
            and target.attr == "dataclass"
            and isinstance(target.value, ast.Name)
            and target.value.id in dc_modules
        ):
            matched = True
        if not matched:
            continue
        init = True
        kw_only = False
        if isinstance(dec, ast.Call):
            for kw in dec.keywords:
                if kw.arg == "init" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
                    init = kw.value.value
                elif kw.arg == "kw_only" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
                    kw_only = kw.value.value
        return {"init": init, "kw_only": kw_only}
    return None


def finalize_signature(params, has_varargs, has_kwargs, is_async):
    pos_params = [p for p in params if p["kind"] in ("posonly", "pos_or_kw")]
    min_pos = 0
    for idx, param in enumerate(pos_params):
        if not param["hasDefault"]:
            min_pos = idx + 1
    max_pos = None if has_varargs else len(pos_params)
    required_kw_only = sorted(
        p["name"] for p in params if p["kind"] == "kwonly" and not p["hasDefault"]
    )
    accepted = sorted(
        p["name"] for p in params if p["kind"] in ("pos_or_kw", "kwonly")
    )
    return {
        "acceptedArgs": accepted,
        "hasKwargs": has_kwargs,
        "hasVarArgs": has_varargs,
        "isAsync": is_async,
        "maxPosArgs": max_pos,
        "minPosArgs": min_pos,
        "params": params,
        "requiredKwOnlyArgs": required_kw_only,
    }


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
        total_pos = len(posonly) + len(regular)
        if len(defaults) > total_pos:
            defaults = defaults[len(defaults) - total_pos:]

    all_pos = [(arg.arg, "posonly") for arg in posonly] + [(arg.arg, "pos_or_kw") for arg in regular]
    default_start = len(all_pos) - len(defaults)
    params = []
    for idx, (name, kind) in enumerate(all_pos):
        params.append({
            "hasDefault": idx >= default_start,
            "kind": kind,
            "name": name,
        })
    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        params.append({
            "hasDefault": default is not None,
            "kind": "kwonly",
            "name": arg.arg,
        })

    return finalize_signature(
        params=params,
        has_varargs=args.vararg is not None,
        has_kwargs=args.kwarg is not None,
        is_async=isinstance(node, ast.AsyncFunctionDef),
    )


def apply_partial_signature(sig, n_pos, bound_kw_names):
    pos_removed = 0
    remaining = []
    kw_triggered = False

    for param in sig["params"]:
        p = dict(param)
        if p["kind"] in ("posonly", "pos_or_kw") and pos_removed < n_pos:
            pos_removed += 1
            continue
        if p["name"] in bound_kw_names:
            p["hasDefault"] = True
            if p["kind"] == "pos_or_kw":
                p["kind"] = "kwonly"
                kw_triggered = True
        elif kw_triggered and p["kind"] == "pos_or_kw":
            p["kind"] = "kwonly"
        remaining.append(p)

    has_varargs = sig["hasVarArgs"] and not kw_triggered
    return finalize_signature(
        params=remaining,
        has_varargs=has_varargs,
        has_kwargs=sig["hasKwargs"],
        is_async=sig["isAsync"],
    )


def parse_annotation_expr(expr):
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        try:
            return ast.parse(expr.value, mode="eval").body
        except SyntaxError:
            return expr
    return expr


def expr_head_name(expr):
    expr = parse_annotation_expr(expr)
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        return expr.attr
    if isinstance(expr, ast.Subscript):
        return expr_head_name(expr.value)
    return None


def resolve_typed_dict_optional(annotation_expr, total, required_names, not_required_names, annotated_names):
    expr = parse_annotation_expr(annotation_expr)
    while isinstance(expr, ast.Subscript):
        head = expr_head_name(expr.value)
        if head in annotated_names:
            slice_node = expr.slice
            if isinstance(slice_node, ast.Tuple) and slice_node.elts:
                expr = parse_annotation_expr(slice_node.elts[0])
                continue
            expr = parse_annotation_expr(slice_node)
            continue
        if head in required_names:
            return False
        if head in not_required_names:
            return True
        break
    head = expr_head_name(expr)
    if head in required_names:
        return False
    if head in not_required_names:
        return True
    return not total


def is_typed_dict_base(base, td_names, td_modules, local_td_classes):
    if isinstance(base, ast.Name):
        return base.id in td_names or base.id in local_td_classes
    if isinstance(base, ast.Attribute):
        return base.attr == "TypedDict" and isinstance(base.value, ast.Name) and base.value.id in td_modules
    return False


def extract_typed_dict(node, local_td_classes, required_names, not_required_names, annotated_names):
    total = True
    for kw in node.keywords:
        if kw.arg == "total" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
            total = kw.value.value

    fields = {}
    for base in node.bases:
        if isinstance(base, ast.Name) and base.id in local_td_classes:
            for k, v in local_td_classes[base.id]["fields"].items():
                fields[k] = dict(v)

    for item in node.body:
        if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            optional = resolve_typed_dict_optional(
                item.annotation, total, required_names, not_required_names, annotated_names
            )
            fields[item.target.id] = {"optional": optional}

    return {
        "fields": {k: fields[k] for k in sorted(fields)},
        "kind": "typed_dict",
    }


def extract_functional_typed_dict(call, td_names, td_modules, required_names, not_required_names, annotated_names):
    target = call.func
    matched = (
        (isinstance(target, ast.Name) and target.id in td_names)
        or (
            isinstance(target, ast.Attribute)
            and target.attr == "TypedDict"
            and isinstance(target.value, ast.Name)
            and target.value.id in td_modules
        )
    )
    if not matched or len(call.args) < 1:
        return None

    total = True
    for kw in call.keywords:
        if kw.arg == "total" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
            total = kw.value.value

    fields = {}
    if len(call.args) >= 2 and isinstance(call.args[1], ast.Dict):
        for key_node, val_node in zip(call.args[1].keys, call.args[1].values):
            if isinstance(key_node, ast.Constant) and isinstance(key_node.value, str):
                optional = resolve_typed_dict_optional(
                    val_node, total, required_names, not_required_names, annotated_names
                )
                fields[key_node.value] = {"optional": optional}
    elif len(call.args) == 1:
        for kw in call.keywords:
            if kw.arg is not None and kw.arg != "total":
                optional = resolve_typed_dict_optional(
                    kw.value, total, required_names, not_required_names, annotated_names
                )
                fields[kw.arg] = {"optional": optional}
    else:
        return None

    return {
        "fields": {k: fields[k] for k in sorted(fields)},
        "kind": "typed_dict",
    }


def extract_class_raw(node, dc_opts, field_names, dc_modules, classvar_names, kw_only_names):
    methods = {}
    properties = set()
    explicit_init = None
    own_dc_specs = []
    seen_kw_only = bool(dc_opts and dc_opts["kw_only"])

    base_names = []
    for base in node.bases:
        if isinstance(base, ast.Name):
            base_names.append(base.id)

    for item in node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if item.name == "__init__":
                explicit_init = extract_signature(item, strip_receiver=True)
                continue
            if item.name.startswith("_"):
                continue
            if is_property_accessor_override(item):
                continue
            if is_property_getter(item):
                properties.add(item.name)
            else:
                methods[item.name] = extract_signature(
                    item, strip_receiver=not is_staticmethod(item)
                )
        elif dc_opts is not None and isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            head = expr_head_name(item.annotation)
            if head in classvar_names:
                continue
            if head in kw_only_names:
                seen_kw_only = True
                continue
            field_name = item.target.id
            init_included = True
            has_default = item.value is not None
            kw_only = seen_kw_only

            if isinstance(item.value, ast.Call):
                fn = item.value.func
                is_field_call = (
                    (isinstance(fn, ast.Name) and fn.id in field_names)
                    or (
                        isinstance(fn, ast.Attribute)
                        and fn.attr == "field"
                        and isinstance(fn.value, ast.Name)
                        and fn.value.id in dc_modules
                    )
                )
                if is_field_call:
                    has_default = False
                    for kw in item.value.keywords:
                        if kw.arg in ("default", "default_factory"):
                            has_default = True
                        elif kw.arg == "init" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
                            init_included = kw.value.value
                        elif kw.arg == "kw_only" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, bool):
                            kw_only = kw.value.value

            own_dc_specs.append({
                "hasDefault": has_default,
                "init": init_included,
                "kwOnly": kw_only,
                "name": field_name,
            })

    return {
        "base_names": base_names,
        "dc_opts": dc_opts,
        "explicit_init": explicit_init,
        "methods": methods,
        "own_dc_specs": own_dc_specs,
        "properties": sorted(properties),
    }


def collect_target_names(target):
    names = []
    if isinstance(target, ast.Name):
        names.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            names.extend(collect_target_names(elt))
    elif isinstance(target, ast.Starred):
        names.extend(collect_target_names(target.value))
    return names


def collect_expr_walrus(expr, conditional=False):
    unconditional = []
    cond_names = set()

    def walk(node, is_cond):
        if node is None or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return
        if isinstance(node, ast.NamedExpr):
            walk(node.value, is_cond)
            if isinstance(node.target, ast.Name):
                if is_cond:
                    cond_names.add(node.target.id)
                else:
                    unconditional.append((node.target.id, node.value))
            return
        if isinstance(node, ast.BoolOp):
            for idx, val in enumerate(node.values):
                walk(val, is_cond or idx > 0)
            return
        if isinstance(node, ast.Compare):
            walk(node.left, is_cond)
            for idx, comp in enumerate(node.comparators):
                walk(comp, is_cond or idx > 0)
            return
        if isinstance(node, ast.IfExp):
            walk(node.test, is_cond)
            walk(node.body, True)
            walk(node.orelse, True)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
            for idx, gen in enumerate(node.generators):
                walk(gen.iter, is_cond or idx > 0)
                for if_clause in gen.ifs:
                    walk(if_clause, True)
            if isinstance(node, ast.DictComp):
                walk(node.key, True)
                walk(node.value, True)
            else:
                walk(node.elt, True)
            return
        for child in ast.iter_child_nodes(node):
            walk(child, is_cond)

    walk(expr, conditional)
    return unconditional, cond_names


def eval_string_seq(expr, path):
    if isinstance(expr, (ast.List, ast.Tuple)):
        values = []
        for elt in expr.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                values.append(elt.value)
            else:
                raise ValueError(f"{path}: unsupported dynamic element in __all__")
        return values
    if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
        return eval_string_seq(expr.left, path) + eval_string_seq(expr.right, path)
    raise ValueError(f"{path}: unsupported dynamic __all__ expression")


def eval_static_bool(expr, type_checking_names, typing_modules):
    if isinstance(expr, ast.NamedExpr):
        return eval_static_bool(expr.value, type_checking_names, typing_modules)
    if isinstance(expr, ast.Constant):
        if isinstance(expr.value, (bool, int, float, str, bytes, type(None))):
            return bool(expr.value)
        return None
    if isinstance(expr, ast.Name) and expr.id in type_checking_names:
        return False
    if (
        isinstance(expr, ast.Attribute)
        and expr.attr == "TYPE_CHECKING"
        and isinstance(expr.value, ast.Name)
        and expr.value.id in typing_modules
    ):
        return False
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        inner = eval_static_bool(expr.operand, type_checking_names, typing_modules)
        return None if inner is None else (not inner)
    if isinstance(expr, ast.BoolOp):
        vals = [eval_static_bool(v, type_checking_names, typing_modules) for v in expr.values]
        if isinstance(expr.op, ast.And):
            if any(v is False for v in vals):
                return False
            if all(v is True for v in vals):
                return True
            return None
        if isinstance(expr.op, ast.Or):
            if any(v is True for v in vals):
                return True
            if all(v is False for v in vals):
                return False
            return None
    return None


def collect_mutated_module_names(stmts):
    mutated = set()

    def walk(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            mutated.add(node.name)
            return
        if isinstance(node, ast.ClassDef):
            mutated.add(node.name)
            return
        if isinstance(node, ast.Lambda):
            return
        if isinstance(node, ast.Import):
            for alias in node.names:
                mutated.add(alias.asname or alias.name.split(".")[0])
            return
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    mutated.add(alias.asname or alias.name)
            return
        if isinstance(node, ast.Assign):
            for t in node.targets:
                mutated.update(collect_target_names(t))
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
            if isinstance(node.target, ast.Name):
                mutated.add(node.target.id)
        elif isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            mutated.add(node.target.id)
        elif isinstance(node, ast.Delete):
            for t in node.targets:
                mutated.update(collect_target_names(t))
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            mutated.update(collect_target_names(node.target))
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if item.optional_vars is not None:
                    mutated.update(collect_target_names(item.optional_vars))
        elif isinstance(node, ast.ExceptHandler) and node.name:
            mutated.add(node.name)

        for child in ast.iter_child_nodes(node):
            walk(child)

    for stmt in stmts:
        walk(stmt)
    return mutated


def check_unhandled_all_mutations(tree, path, handled_node_ids):
    def walk(node, in_local_scope=False):
        if isinstance(node, ast.Global) and "__all__" in node.names:
            raise ValueError(f"{path}: mutating global __all__ inside nested scope is unsupported")
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            for dec in node.decorator_list:
                walk(dec, in_local_scope)
            for child in node.body:
                walk(child, True)
            return
        if isinstance(node, ast.Lambda):
            walk(node.body, True)
            return
        if in_local_scope:
            for child in ast.iter_child_nodes(node):
                walk(child, True)
            return

        if id(node) in handled_node_ids:
            return

        if isinstance(node, ast.Name) and node.id == "__all__" and isinstance(node.ctx, (ast.Store, ast.Del)):
            raise ValueError(f"{path}: unsupported assignment or deletion of __all__")
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id == "__all__":
            if isinstance(node.ctx, (ast.Store, ast.Del)):
                raise ValueError(f"{path}: unsupported subscript mutation of __all__")
        if isinstance(node, ast.Call):
            fn = node.func
            if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "__all__":
                raise ValueError(f"{path}: unsupported mutation __all__.{fn.attr}()")

        for child in ast.iter_child_nodes(node):
            walk(child, False)

    for stmt in tree.body:
        walk(stmt, False)


def parse_partial_expr(expr, partial_names, functools_modules):
    if isinstance(expr, ast.Name):
        return ("name", expr.id)
    if isinstance(expr, ast.Call):
        fn = expr.func
        is_partial = (
            (isinstance(fn, ast.Name) and fn.id in partial_names)
            or (
                isinstance(fn, ast.Attribute)
                and fn.attr == "partial"
                and isinstance(fn.value, ast.Name)
                and fn.value.id in functools_modules
            )
        )
        if is_partial and len(expr.args) >= 1:
            target = parse_partial_expr(expr.args[0], partial_names, functools_modules)
            if target is None:
                return None
            has_starred = any(isinstance(a, ast.Starred) for a in expr.args[1:]) or any(
                kw.arg is None for kw in expr.keywords
            )
            if has_starred:
                return None
            n_pos = len(expr.args) - 1
            bound_kw = [kw.arg for kw in expr.keywords if kw.arg is not None]
            return ("partial", target, n_pos, bound_kw)
    return None


def parse_module(path, mod_name):
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(path))

    bindings = {}
    authored_names = set()
    dynamic_mutated = set()
    explicit_all = None
    handled_all_ids = set()

    partial_names = set()
    functools_modules = set()
    dc_names = set()
    field_names = set()
    kw_only_names = {"KW_ONLY"}
    dc_modules = set()
    td_names = set()
    td_modules = set()
    type_checking_names = set()
    required_names = {"Required"}
    not_required_names = {"NotRequired"}
    annotated_names = {"Annotated"}
    classvar_names = {"ClassVar"}
    local_td_classes = {}

    def apply_walrus_from_expr(expr, conditional=False):
        if expr is None:
            return
        uncond, cond_names = collect_expr_walrus(expr, conditional=conditional)
        for name, val_expr in uncond:
            if name == "__all__":
                raise ValueError(f"{path}: unsupported walrus assignment to __all__")
            type_checking_names.discard(name)
            authored_names.add(name)
            if isinstance(val_expr, ast.Call):
                func_td = extract_functional_typed_dict(
                    val_expr, td_names, td_modules, required_names, not_required_names, annotated_names
                )
                if func_td is not None:
                    bindings[name] = ("def", func_td)
                    local_td_classes[name] = func_td
                    continue
            parsed_alias = parse_partial_expr(val_expr, partial_names, functools_modules)
            if parsed_alias is not None:
                bindings[name] = ("alias", parsed_alias)
            else:
                bindings[name] = ("var", {"kind": "variable"})
        dynamic_mutated.update(cond_names)

    def process_statements(stmts, top_level=True):
        nonlocal explicit_all
        for node in stmts:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    bindings[local] = ("external", None)
                    authored_names.discard(local)
                    if alias.name == "functools":
                        functools_modules.add(local)
                    elif alias.name == "dataclasses":
                        dc_modules.add(local)
                    elif alias.name in ("typing", "typing_extensions"):
                        td_modules.add(local)
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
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
                                bindings[local_name] = ("reexport", (target_mod, alias.name))
                                authored_names.discard(local_name)
                else:
                    mod = node.module or ""
                    for alias in node.names:
                        if alias.name == "*":
                            continue
                        local = alias.asname or alias.name
                        bindings[local] = ("external", None)
                        authored_names.discard(local)
                        if mod == "functools" and alias.name == "partial":
                            partial_names.add(local)
                        elif mod == "dataclasses":
                            if alias.name == "dataclass":
                                dc_names.add(local)
                            elif alias.name == "field":
                                field_names.add(local)
                            elif alias.name == "KW_ONLY":
                                kw_only_names.add(local)
                        elif mod in ("typing", "typing_extensions"):
                            if alias.name == "TypedDict":
                                td_names.add(local)
                            elif alias.name == "Required":
                                required_names.add(local)
                            elif alias.name == "NotRequired":
                                not_required_names.add(local)
                            elif alias.name == "Annotated":
                                annotated_names.add(local)
                            elif alias.name == "ClassVar":
                                classvar_names.add(local)
                            elif alias.name == "TYPE_CHECKING":
                                type_checking_names.add(local)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    apply_walrus_from_expr(dec)
                for default in node.args.defaults:
                    apply_walrus_from_expr(default)
                for kw_default in node.args.kw_defaults:
                    apply_walrus_from_expr(kw_default)
                for arg in (
                    list(node.args.posonlyargs)
                    + list(node.args.args)
                    + list(node.args.kwonlyargs)
                    + ([node.args.vararg] if node.args.vararg else [])
                    + ([node.args.kwarg] if node.args.kwarg else [])
                ):
                    if arg.annotation is not None:
                        apply_walrus_from_expr(arg.annotation, conditional=True)
                if node.returns is not None:
                    apply_walrus_from_expr(node.returns, conditional=True)
                bindings[node.name] = ("def", {
                    "kind": "async_function" if isinstance(node, ast.AsyncFunctionDef) else "function",
                    "signature": extract_signature(node, strip_receiver=False),
                })
                authored_names.add(node.name)
            elif isinstance(node, ast.ClassDef):
                for dec in node.decorator_list:
                    apply_walrus_from_expr(dec)
                for base in node.bases:
                    apply_walrus_from_expr(base)
                for kw in node.keywords:
                    apply_walrus_from_expr(kw.value)
                if any(is_typed_dict_base(b, td_names, td_modules, local_td_classes) for b in node.bases):
                    td_entry = extract_typed_dict(
                        node, local_td_classes, required_names, not_required_names, annotated_names
                    )
                    bindings[node.name] = ("def", td_entry)
                    local_td_classes[node.name] = td_entry
                else:
                    dc_opts = get_dataclass_options(node, dc_names, dc_modules)
                    bindings[node.name] = ("class_raw", extract_class_raw(
                        node, dc_opts, field_names, dc_modules, classvar_names, kw_only_names
                    ))
                authored_names.add(node.name)
            elif isinstance(node, ast.Delete):
                for t in node.targets:
                    apply_walrus_from_expr(t)
                    for name in collect_target_names(t):
                        if name == "__all__":
                            raise ValueError(f"{path}: deleting __all__ is unsupported")
                        bindings.pop(name, None)
                        authored_names.discard(name)
                        local_td_classes.pop(name, None)
                        type_checking_names.discard(name)
            elif isinstance(node, ast.Assign):
                apply_walrus_from_expr(node.value)
                for t in node.targets:
                    apply_walrus_from_expr(t)
                    if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) and t.value.id == "__all__":
                        raise ValueError(f"{path}: unsupported subscript mutation of __all__")
                names = []
                for target in node.targets:
                    names.extend(collect_target_names(target))
                if "__all__" in names:
                    if not top_level:
                        raise ValueError(f"{path}: conditional assignment to __all__ is unsupported")
                    explicit_all = eval_string_seq(node.value, path)
                    handled_all_ids.add(id(node))
                for name in names:
                    if name == "__all__":
                        continue
                    type_checking_names.discard(name)
                    authored_names.add(name)
                    if len(names) == 1 and isinstance(node.value, ast.Call):
                        func_td = extract_functional_typed_dict(
                            node.value, td_names, td_modules, required_names, not_required_names, annotated_names
                        )
                        if func_td is not None:
                            bindings[name] = ("def", func_td)
                            local_td_classes[name] = func_td
                            continue
                    if len(names) == 1:
                        parsed_alias = parse_partial_expr(node.value, partial_names, functools_modules)
                        if parsed_alias is not None:
                            bindings[name] = ("alias", parsed_alias)
                            continue
                    bindings[name] = ("var", {"kind": "variable"})
            elif isinstance(node, ast.AnnAssign):
                apply_walrus_from_expr(node.annotation, conditional=True)
                apply_walrus_from_expr(node.value)
                if isinstance(node.target, ast.Name):
                    name = node.target.id
                    if name == "__all__":
                        if not top_level or node.value is None:
                            raise ValueError(f"{path}: unsupported __all__ annotation")
                        explicit_all = eval_string_seq(node.value, path)
                        handled_all_ids.add(id(node))
                    else:
                        type_checking_names.discard(name)
                        authored_names.add(name)
                        if node.value is not None:
                            parsed_alias = parse_partial_expr(node.value, partial_names, functools_modules)
                            if parsed_alias is not None:
                                bindings[name] = ("alias", parsed_alias)
                            else:
                                bindings[name] = ("var", {"kind": "variable"})
                        elif name not in bindings:
                            bindings[name] = ("var", {"kind": "variable"})
            elif isinstance(node, ast.AugAssign):
                apply_walrus_from_expr(node.value)
                if isinstance(node.target, ast.Name) and node.target.id == "__all__":
                    if not top_level or not isinstance(node.op, ast.Add) or explicit_all is None:
                        raise ValueError(f"{path}: unsupported __all__ augmented assignment")
                    explicit_all = explicit_all + eval_string_seq(node.value, path)
                    handled_all_ids.add(id(node))
            elif isinstance(node, ast.Expr):
                apply_walrus_from_expr(node.value)
                if isinstance(node.value, ast.Call):
                    fn = node.value.func
                    if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "__all__":
                        if not top_level or explicit_all is None:
                            raise ValueError(f"{path}: unsupported __all__.{fn.attr}() mutation")
                        call = node.value
                        if fn.attr == "append" and len(call.args) == 1 and not call.keywords:
                            arg = call.args[0]
                            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                                explicit_all = explicit_all + [arg.value]
                                handled_all_ids.add(id(node))
                            else:
                                raise ValueError(f"{path}: dynamic argument to __all__.append()")
                        elif fn.attr == "extend" and len(call.args) == 1 and not call.keywords:
                            explicit_all = explicit_all + eval_string_seq(call.args[0], path)
                            handled_all_ids.add(id(node))
                        elif fn.attr == "remove" and len(call.args) == 1 and not call.keywords:
                            arg = call.args[0]
                            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                                explicit_all = [x for x in explicit_all if x != arg.value]
                                handled_all_ids.add(id(node))
                            else:
                                raise ValueError(f"{path}: dynamic argument to __all__.remove()")
                        else:
                            raise ValueError(f"{path}: unsupported mutation __all__.{fn.attr}()")
            elif isinstance(node, ast.Assert):
                apply_walrus_from_expr(node.test, conditional=True)
                apply_walrus_from_expr(node.msg, conditional=True)
            elif isinstance(node, ast.Raise):
                apply_walrus_from_expr(node.exc)
                apply_walrus_from_expr(node.cause)
            elif isinstance(node, ast.If):
                apply_walrus_from_expr(node.test)
                cond = eval_static_bool(node.test, type_checking_names, td_modules)
                if cond is True:
                    process_statements(node.body, top_level=False)
                elif cond is False:
                    process_statements(node.orelse, top_level=False)
                else:
                    dynamic_mutated.update(collect_mutated_module_names(node.body))
                    dynamic_mutated.update(collect_mutated_module_names(node.orelse))
            elif isinstance(node, ast.While):
                apply_walrus_from_expr(node.test)
                cond = eval_static_bool(node.test, type_checking_names, td_modules)
                if cond is False:
                    process_statements(node.orelse, top_level=False)
                else:
                    dynamic_mutated.update(collect_mutated_module_names(node.body))
                    dynamic_mutated.update(collect_mutated_module_names(node.orelse))
            elif isinstance(node, (ast.Try, ast.With, ast.AsyncWith, ast.For, ast.AsyncFor)) or (
                hasattr(ast, "TryStar") and isinstance(node, ast.TryStar)
            ) or (
                hasattr(ast, "Match") and isinstance(node, ast.Match)
            ):
                dynamic_mutated.update(collect_mutated_module_names([node]))

    process_statements(tree.body, top_level=True)
    check_unhandled_all_mutations(tree, path, handled_all_ids)

    return {
        "authored_names": authored_names,
        "bindings": bindings,
        "dynamic_mutated": dynamic_mutated,
        "explicit_all": explicit_all,
        "path": str(path),
    }


def main():
    repo_root = pathlib.Path(sys.argv[1])
    pkg_dir = repo_root / "python" / "src" / "endogent"
    if not pkg_dir.is_dir():
        print(json.dumps({"modules": {}}))
        return

    parsed = {}
    public_mods = set()
    for py_file in sorted(pkg_dir.rglob("*.py")):
        rel = py_file.relative_to(pkg_dir)
        parts = rel.parts
        if "__pycache__" in parts:
            continue
        is_private = False
        for idx, part in enumerate(parts):
            if idx == len(parts) - 1:
                if part != "__init__.py" and part.startswith("_"):
                    is_private = True
            elif part.startswith("_"):
                is_private = True

        if parts[-1] == "__init__.py":
            mod_parts = ("endogent",) + parts[:-1]
        else:
            mod_parts = ("endogent",) + parts[:-1] + (parts[-1][:-3],)
        mod_name = ".".join(mod_parts)
        parsed[mod_name] = parse_module(py_file, mod_name)
        if not is_private:
            public_mods.add(mod_name)

    def assert_not_dynamically_mutated(mod_name, sym_name):
        if mod_name in parsed and sym_name in parsed[mod_name]["dynamic_mutated"]:
            raise ValueError(
                f"{parsed[mod_name]['path']}: unresolved dynamic control flow mutates or deletes public/referenced symbol {sym_name!r}"
            )

    def resolve_class_raw(mod_name, sym_name, seen):
        assert_not_dynamically_mutated(mod_name, sym_name)
        key = (mod_name, sym_name)
        if key in seen or mod_name not in parsed:
            return None
        seen = seen | {key}
        binding = parsed[mod_name]["bindings"].get(sym_name)
        if binding is None:
            return None
        tag, payload = binding
        if tag == "class_raw":
            return (mod_name, payload)
        if tag == "reexport":
            return resolve_class_raw(payload[0], payload[1], seen)
        if tag == "alias" and payload[0] == "name":
            return resolve_class_raw(mod_name, payload[1], seen)
        return None

    def collect_dc_specs(mod_name, raw, seen):
        merged = {}
        order = []
        for base_name in reversed(raw["base_names"]):
            resolved_base = resolve_class_raw(mod_name, base_name, seen)
            if resolved_base is None:
                continue
            base_mod, base_raw = resolved_base
            if base_raw["dc_opts"] is None and not base_raw["own_dc_specs"]:
                continue
            base_key = (base_mod, id(base_raw))
            if base_key in seen:
                continue
            for spec in collect_dc_specs(base_mod, base_raw, seen | {base_key}):
                name = spec["name"]
                if name not in merged:
                    order.append(name)
                merged[name] = dict(spec)
        for spec in raw["own_dc_specs"]:
            name = spec["name"]
            if name not in merged:
                order.append(name)
            merged[name] = dict(spec)
        return [merged[n] for n in order]

    def finalize_class(mod_name, raw):
        dc_opts = raw["dc_opts"]
        constructor = raw["explicit_init"]
        result = {
            "init": constructor,
            "kind": "class",
            "methods": {k: raw["methods"][k] for k in sorted(raw["methods"])},
            "properties": raw["properties"],
        }
        if dc_opts is not None:
            all_specs = collect_dc_specs(mod_name, raw, set())
            dc_fields = {}
            dc_init_params = []
            for spec in all_specs:
                if not spec["name"].startswith("_"):
                    dc_fields[spec["name"]] = {"optional": spec["hasDefault"] or not spec["init"]}
                if spec["init"]:
                    dc_init_params.append({
                        "hasDefault": spec["hasDefault"],
                        "kind": "kwonly" if spec["kwOnly"] else "pos_or_kw",
                        "name": spec["name"],
                    })
            if constructor is None and dc_opts["init"]:
                result["init"] = finalize_signature(
                    params=dc_init_params,
                    has_varargs=False,
                    has_kwargs=False,
                    is_async=False,
                )
            result["fields"] = {k: dc_fields[k] for k in sorted(dc_fields)}
        return result

    def resolve_alias_expr(mod_name, expr, seen):
        tag = expr[0]
        if tag == "name":
            return resolve_symbol(mod_name, expr[1], seen, strict=False)
        if tag == "partial":
            _, inner, n_pos, bound_kw = expr
            base = resolve_alias_expr(mod_name, inner, seen)
            if base is not None and base["kind"] in ("function", "async_function"):
                return {
                    "kind": base["kind"],
                    "signature": apply_partial_signature(base["signature"], n_pos, set(bound_kw)),
                }
            return None
        return None

    def resolve_symbol(mod_name, sym_name, seen=None, strict=False):
        assert_not_dynamically_mutated(mod_name, sym_name)
        if seen is None:
            seen = set()
        key = (mod_name, sym_name)
        if key in seen:
            return {"kind": "variable"}
        if mod_name not in parsed:
            if strict:
                raise ValueError(f"Unresolved relative module {mod_name!r} for export {sym_name!r}")
            return None
        seen = seen | {key}
        info = parsed[mod_name]
        binding = info["bindings"].get(sym_name)
        if binding is None:
            if strict:
                raise ValueError(f"{info['path']}: __all__ references unresolved symbol {sym_name!r}")
            return None
        tag, payload = binding
        if tag == "def":
            return payload
        if tag == "class_raw":
            return finalize_class(mod_name, payload)
        if tag == "var":
            return payload
        if tag == "alias":
            resolved = resolve_alias_expr(mod_name, payload, seen)
            return resolved if resolved is not None else {"kind": "variable"}
        if tag == "reexport":
            target_mod, target_name = payload
            resolved = resolve_symbol(target_mod, target_name, seen, strict=strict)
            if resolved is not None:
                return resolved
            if strict:
                raise ValueError(f"{info['path']}: __all__ re-export {sym_name!r} could not be resolved from {target_mod}")
            return None
        if tag == "external":
            return {"kind": "variable"}
        return {"kind": "variable"}

    modules = {}
    for mod_name in sorted(public_mods):
        info = parsed[mod_name]
        explicit_all = info["explicit_all"]
        exports = {}
        if explicit_all is not None:
            for name in sorted(set(explicit_all)):
                exports[name] = resolve_symbol(mod_name, name, strict=True)
        else:
            for name in sorted(info["dynamic_mutated"]):
                if not name.startswith("_"):
                    assert_not_dynamically_mutated(mod_name, name)
            for name in sorted(info["authored_names"]):
                if not name.startswith("_") and name in info["bindings"]:
                    exports[name] = resolve_symbol(mod_name, name, strict=False) or {"kind": "variable"}
        modules[mod_name] = {"exports": exports}

    print(json.dumps({"modules": modules}))


if __name__ == "__main__":
    main()
`;

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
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

function splitTopLevel(typeStr, delimiter) {
  const parts = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;
  let start = 0;

  for (let i = 0; i < typeStr.length; i += 1) {
    const ch = typeStr[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "<") depthAngle += 1;
    else if (ch === ">" && typeStr[i - 1] !== "=") depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (
      ch === delimiter &&
      depthAngle === 0 &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      parts.push(typeStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(typeStr.slice(start).trim());
  return parts.filter(Boolean);
}

function stripOuterParens(typeStr) {
  let s = typeStr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let quote = null;
    let wrapsWhole = true;
    for (let i = 0; i < s.length - 1; i += 1) {
      const ch = s[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeTypeString(raw) {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const unionParts = splitTopLevel(collapsed, "|");
  if (unionParts.length > 1) {
    return [...new Set(unionParts)].sort(compareCodeUnit).join(" | ");
  }
  return collapsed;
}

function formatType(type, checker, { inTypeAlias = false } = {}) {
  const flags = ts.TypeFormatFlags.NoTruncation | (inTypeAlias ? ts.TypeFormatFlags.InTypeAlias : 0);
  return normalizeTypeString(checker.typeToString(type, undefined, flags));
}

function stripUndefinedFromType(type, checker) {
  if (!type) return type;
  if (type.isUnion()) {
    const nonUndef = type.types.filter(t => !(t.flags & ts.TypeFlags.Undefined));
    if (nonUndef.length === 1) return nonUndef[0];
    if (nonUndef.length > 1 && nonUndef.length < type.types.length) {
      return {
        __syntheticUnion: nonUndef.map(t => formatType(t, checker)),
      };
    }
  }
  return type;
}

function formatParamType(type, optional, checker) {
  const effective = optional ? stripUndefinedFromType(type, checker) : type;
  if (effective && typeof effective === "object" && "__syntheticUnion" in effective) {
    return [...new Set(effective.__syntheticUnion)].sort(compareCodeUnit).join(" | ");
  }
  return formatType(effective, checker);
}

function isArrayIndexKey(key) {
  if (!/^(?:0|[1-9][0-9]*)$/.test(key)) return false;
  return Number(key) <= 0xfffffffe;
}

function validateExportTargetSyntax(subpath, target) {
  if (typeof target !== "string" || !target.startsWith("./")) {
    throw new Error(`Invalid package.json export target for "${subpath}": ${JSON.stringify(target)} must start with "./"`);
  }
  if (target.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(target)) {
    throw new Error(`Invalid package.json export target for "${subpath}": "${target}" contains disallowed path traversal`);
  }
  const starCount = (target.match(/\*/g) ?? []).length;
  if (starCount > 1) {
    throw new Error(`Invalid package.json export target for "${subpath}": "${target}" contains multiple wildcards`);
  }
}

function validateAllExportTargets(subpath, value) {
  if (value === null) return;
  if (typeof value === "string") {
    validateExportTargetSyntax(subpath, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) validateAllExportTargets(subpath, item);
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (isArrayIndexKey(k)) {
        throw new Error(
          `Invalid package.json export condition key "${k}" for "${subpath}": "exports" cannot contain numeric property keys`,
        );
      }
      validateAllExportTargets(subpath, v);
    }
    return;
  }
  throw new Error(`Invalid package.json export target type for "${subpath}"`);
}

function resolveExportConditionTree(value, activeConditions) {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    // Node 22 PACKAGE_TARGET_RESOLVE: an empty target array explicitly blocks resolution (returns null).
    if (value.length === 0) return null;
    let lastResult = undefined;
    for (const item of value) {
      const resolved = resolveExportConditionTree(item, activeConditions);
      if (typeof resolved === "string") return resolved;
      if (resolved === null) lastResult = null;
    }
    return lastResult;
  }
  if (isPlainObject(value)) {
    for (const [condKey, condVal] of Object.entries(value)) {
      if (condKey === "default" || activeConditions.has(condKey)) {
        const resolved = resolveExportConditionTree(condVal, activeConditions);
        if (resolved !== undefined) return resolved;
      }
    }
  }
  return undefined;
}

function patternKeyCompare(keyA, keyB) {
  const baseLengthA = keyA.indexOf("*") + 1;
  const baseLengthB = keyB.indexOf("*") + 1;
  if (baseLengthA > baseLengthB) return -1;
  if (baseLengthB > baseLengthA) return 1;
  if (keyA.length > keyB.length) return -1;
  if (keyB.length > keyA.length) return 1;
  return 0;
}

function matchWildcardStem(pattern, candidate) {
  const idx = pattern.indexOf("*");
  if (idx === -1) return pattern === candidate ? "" : null;
  const prefix = pattern.slice(0, idx);
  const suffix = pattern.slice(idx + 1);
  if (
    candidate.startsWith(prefix) &&
    candidate.endsWith(suffix) &&
    candidate.length >= prefix.length + suffix.length
  ) {
    return candidate.slice(prefix.length, candidate.length - suffix.length);
  }
  return null;
}

function resolveConcreteExportSubpath(exportsMap, concreteSubpath, activeConditions) {
  // Exact key takes absolute precedence over wildcard patterns (including explicit null exclusions).
  if (Object.hasOwn(exportsMap, concreteSubpath)) {
    const resolved = resolveExportConditionTree(exportsMap[concreteSubpath], activeConditions);
    return typeof resolved === "string" ? resolved : null;
  }

  const patternKeys = Object.keys(exportsMap)
    .filter(key => key.includes("*"))
    .sort(patternKeyCompare);

  for (const patternKey of patternKeys) {
    const stem = matchWildcardStem(patternKey, concreteSubpath);
    if (stem === null) continue;
    const resolved = resolveExportConditionTree(exportsMap[patternKey], activeConditions);
    if (typeof resolved !== "string") return null;
    return resolved.replace("*", stem);
  }
  return null;
}

function normalizeExportsMap(exportsField) {
  if (typeof exportsField === "string") return { ".": exportsField };
  if (!isPlainObject(exportsField)) {
    throw new Error("package.json must declare an exports field");
  }
  const keys = Object.keys(exportsField);
  if (keys.length === 0) return {};
  const hasDot = keys.some(key => key.startsWith("."));
  const hasNonDot = keys.some(key => !key.startsWith("."));
  if (hasDot && hasNonDot) {
    throw new Error("Invalid package.json exports: cannot mix subpath keys and condition keys");
  }
  if (!hasDot) {
    return { ".": exportsField };
  }
  return exportsField;
}

function buildEmittedPathMaps(repoRoot, parsedConfig) {
  const jsMap = new Map();
  const dtsMap = new Map();
  const jsonMap = new Map();

  // P1-6: Respect compiler noEmit strictly; emit nothing when noEmit is true.
  if (parsedConfig.options.noEmit) {
    return { dtsMap, jsMap, jsonMap };
  }

  const ignoreCase = !ts.sys.useCaseSensitiveFileNames;
  for (const fileName of parsedConfig.fileNames) {
    const absSource = resolve(fileName);
    const outputs = ts.getOutputFileNames(parsedConfig, fileName, ignoreCase);
    for (const outAbs of outputs) {
      const relOut = relative(repoRoot, resolve(outAbs)).replaceAll("\\", "/");
      if (relOut.startsWith("../") || relOut === "..") continue;
      if (/\.(?:d\.ts|d\.mts|d\.cts)$/.test(relOut)) {
        dtsMap.set(relOut, absSource);
      } else if (/\.(?:js|mjs|cjs)$/.test(relOut)) {
        jsMap.set(relOut, absSource);
      } else if (relOut.endsWith(".json")) {
        jsonMap.set(relOut, absSource);
      }
    }
  }

  return { dtsMap, jsMap, jsonMap };
}

function isSinglePromiseLike(type, checker, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);

  if (type.isIntersection()) {
    return type.types.some(member => isSinglePromiseLike(member, checker, seen));
  }

  const sym = type.getSymbol() ?? type.aliasSymbol;
  if (sym) {
    const name = sym.getName();
    if (name === "Promise" || name === "PromiseLike") return true;
  }

  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (constraint && isSinglePromiseLike(constraint, checker, seen)) return true;
  }

  const baseTypes = type.getBaseTypes?.();
  if (baseTypes && baseTypes.length > 0) {
    if (baseTypes.some(base => isSinglePromiseLike(base, checker, seen))) return true;
  }

  return false;
}

function flattenUnionTypes(type, out = [], seen = new Set()) {
  if (!type || seen.has(type)) return out;
  seen.add(type);
  if (type.isUnion()) {
    for (const member of type.types) flattenUnionTypes(member, out, seen);
  } else {
    out.push(type);
  }
  return out;
}

function classifyAsyncMode(type, checker) {
  if (!type) return "sync";
  if (type.isUnion()) {
    const branches = flattenUnionTypes(type);
    let hasAsync = false;
    let hasSync = false;
    for (const branch of branches) {
      if (branch.flags & ts.TypeFlags.Never) continue;
      if (isSinglePromiseLike(branch, checker)) hasAsync = true;
      else hasSync = true;
    }
    if (hasAsync && hasSync) return "mixed";
    if (hasAsync) return "async";
    return "sync";
  }
  return isSinglePromiseLike(type, checker) ? "async" : "sync";
}

function extractRestArrayElementType(paramType, checker) {
  if (checker.isArrayType(paramType)) {
    const args = checker.getTypeArguments(paramType);
    if (args.length > 0) return formatType(args[0], checker);
  }
  const numIndex = checker.getIndexTypeOfType(paramType, ts.IndexKind.Number);
  if (numIndex) return formatType(numIndex, checker);
  return formatType(paramType, checker);
}

function extractSignatureParams(signature, checker) {
  const rawParams = signature.getParameters();
  const params = [];
  let minArgs = 0;
  let hasUnboundedRest = false;

  for (let i = 0; i < rawParams.length; i += 1) {
    const param = rawParams[i];
    const decl = param.valueDeclaration;
    const isRest = Boolean(decl && ts.isParameter(decl) && decl.dotDotDotToken);
    const paramType = checker.getTypeOfSymbol(param);

    if (isRest) {
      if (checker.isTupleType(paramType)) {
        const target = paramType.target;
        const elementFlags = target?.elementFlags ?? [];
        const typeArgs = checker.getTypeArguments(paramType);
        for (let j = 0; j < elementFlags.length; j += 1) {
          const flag = elementFlags[j];
          const elemType = typeArgs[j];
          const isElemRest = Boolean(flag & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic));
          const isElemOptional = Boolean(flag & ts.ElementFlags.Optional);
          if (isElemRest) {
            hasUnboundedRest = true;
            params.push({
              optional: true,
              rest: true,
              type: elemType ? formatType(elemType, checker) : "unknown",
            });
          } else {
            params.push({
              optional: isElemOptional,
              rest: false,
              type: elemType ? formatParamType(elemType, isElemOptional, checker) : "unknown",
            });
            if (!isElemOptional && !hasUnboundedRest) {
              minArgs = params.length;
            } else if (!isElemOptional) {
              minArgs += 1;
            }
          }
        }
      } else {
        hasUnboundedRest = true;
        params.push({
          optional: true,
          rest: true,
          type: extractRestArrayElementType(paramType, checker),
        });
      }
      continue;
    }

    const isOptional = Boolean(
      (param.flags & ts.SymbolFlags.Optional) ||
      (decl && ts.isParameter(decl) && (decl.questionToken || decl.initializer)),
    );
    params.push({
      optional: isOptional,
      rest: false,
      type: formatParamType(paramType, isOptional, checker),
    });
    if (!isOptional) {
      minArgs = params.length;
    }
  }

  return {
    maxArgs: hasUnboundedRest ? null : params.length,
    minArgs,
    params,
  };
}

function extractTypeParamsList(typeParameters, checker) {
  if (!typeParameters || typeParameters.length === 0) return [];
  return typeParameters.map(tp => {
    const constraint = checker.getBaseConstraintOfType(tp);
    const decl = tp.symbol?.declarations?.find(ts.isTypeParameterDeclaration);
    return {
      constraint: constraint ? formatType(constraint, checker) : null,
      hasDefault: Boolean(decl?.default),
      name: tp.symbol?.getName() ?? "T",
    };
  });
}

function extractTypeParamsFromSymbol(sym, checker) {
  const decls = sym.getDeclarations() ?? [];
  for (const decl of decls) {
    if (
      (ts.isClassLike(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) &&
      decl.typeParameters &&
      decl.typeParameters.length > 0
    ) {
      return decl.typeParameters.map(tpDecl => {
        const tpType = checker.getTypeAtLocation(tpDecl);
        const constraint = tpDecl.constraint
          ? formatType(checker.getTypeFromTypeNode(tpDecl.constraint), checker)
          : checker.getBaseConstraintOfType(tpType)
            ? formatType(checker.getBaseConstraintOfType(tpType), checker)
            : null;
        return {
          constraint,
          hasDefault: Boolean(tpDecl.default),
          name: tpDecl.name.text,
        };
      });
    }
  }
  return [];
}

function extractTypePredicate(sig, checker) {
  const pred = checker.getTypePredicateOfSignature(sig);
  if (!pred) return null;
  let kind;
  switch (pred.kind) {
    case ts.TypePredicateKind.This:
      kind = "this";
      break;
    case ts.TypePredicateKind.Identifier:
      kind = "identifier";
      break;
    case ts.TypePredicateKind.AssertsThis:
      kind = "asserts_this";
      break;
    case ts.TypePredicateKind.AssertsIdentifier:
      kind = "asserts_identifier";
      break;
    default:
      return null;
  }
  const out = {
    kind,
    type: pred.type ? formatType(pred.type, checker) : null,
  };
  if (typeof pred.parameterIndex === "number") {
    out.parameterIndex = pred.parameterIndex;
  }
  return out;
}

function getConstructorAccess(sig) {
  const decl = sig.declaration;
  if (!decl) return "public";
  const mods = ts.getCombinedModifierFlags(decl);
  if (mods & ts.ModifierFlags.Private) return "private";
  if (mods & ts.ModifierFlags.Protected) return "protected";
  return "public";
}

function signatureKey(sig) {
  return JSON.stringify(sortKeysDeep(sig));
}

function extractCallSignatures(signatures, checker) {
  // Preserve TypeScript overload declaration order (do NOT sort overloads!).
  const seen = new Set();
  const ordered = [];
  for (const sig of signatures) {
    const { minArgs, maxArgs, params } = extractSignatureParams(sig, checker);
    const returnType = sig.getReturnType();
    const record = {
      asyncMode: classifyAsyncMode(returnType, checker),
      maxArgs,
      minArgs,
      params,
      returnType: formatType(returnType, checker),
      typeParams: extractTypeParamsList(sig.getTypeParameters(), checker),
    };
    const predicate = extractTypePredicate(sig, checker);
    if (predicate) record.typePredicate = predicate;
    const key = signatureKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(record);
  }
  return ordered;
}

function extractConstructorSignatures(signatures, checker) {
  const seen = new Set();
  const ordered = [];
  for (const sig of signatures) {
    const { minArgs, maxArgs, params } = extractSignatureParams(sig, checker);
    const record = {
      access: getConstructorAccess(sig),
      maxArgs,
      minArgs,
      params,
      typeParams: extractTypeParamsList(sig.getTypeParameters(), checker),
    };
    const key = signatureKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(record);
  }
  return ordered;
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

function isReadonlyPropertySymbol(prop) {
  const checkFlags = prop.links?.checkFlags ?? prop.checkFlags ?? 0;
  if (checkFlags & TS_CHECK_FLAG_READONLY) return true;
  if ((prop.flags & ts.SymbolFlags.GetAccessor) && !(prop.flags & ts.SymbolFlags.SetAccessor)) {
    return true;
  }
  const declarations = prop.getDeclarations() ?? [];
  if (declarations.length > 0 && declarations.every(decl => Boolean(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Readonly))) {
    return true;
  }
  return false;
}

function isDefaultLibSymbol(prop) {
  const declarations = prop.getDeclarations() ?? [];
  if (declarations.length === 0) return false;
  return declarations.every(decl => {
    const fileName = decl.getSourceFile().fileName.replaceAll("\\", "/");
    return fileName.includes("/typescript/lib/lib.") || /\/lib\.[^/]+\.d\.ts$/.test(fileName);
  });
}

function extractIndexSignatures(type, checker) {
  const infos = checker.getIndexInfosOfType(type) ?? [];
  const entries = infos.map(info => ({
    keyType: formatType(info.keyType, checker),
    readonly: Boolean(info.isReadonly),
    valueType: formatType(info.type, checker),
  }));
  entries.sort((a, b) => compareCodeUnit(a.keyType, b.keyType));
  return entries;
}

function extractPropertyMap(type, checker, { skipDefaultLib = false, skipPrototype = false, seenTypes = new Set() } = {}) {
  const properties = {};
  for (const prop of checker.getPropertiesOfType(type)) {
    const name = prop.getName();
    if (skipPrototype && name === "prototype") continue;
    if (!isPublicMemberSymbol(prop)) continue;
    if (skipDefaultLib && isDefaultLibSymbol(prop)) continue;

    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);
    const readonly = isReadonlyPropertySymbol(prop);
    const rawType = checker.getTypeOfSymbol(prop);
    const effectiveType = optional ? checker.getNonNullableType(rawType) : rawType;
    const isAccessor = Boolean(prop.flags & ts.SymbolFlags.GetAccessor);
    const callSigs = !isAccessor ? checker.getSignaturesOfType(effectiveType, ts.SignatureKind.Call) : [];
    const constructSigs = !isAccessor ? checker.getSignaturesOfType(effectiveType, ts.SignatureKind.Construct) : [];

    if (callSigs.length > 0 || constructSigs.length > 0) {
      const entry = {
        optional,
        readonly,
      };
      if (callSigs.length > 0) entry.signatures = extractCallSignatures(callSigs, checker);
      if (constructSigs.length > 0) entry.constructors = extractConstructorSignatures(constructSigs, checker);
      // P1-2: Recursively capture properties & index signatures on callable properties!
      if (!seenTypes.has(effectiveType)) {
        const nextSeen = new Set(seenTypes);
        nextSeen.add(effectiveType);
        const nestedProps = extractPropertyMap(effectiveType, checker, {
          seenTypes: nextSeen,
          skipDefaultLib: true,
          skipPrototype: true,
        });
        if (Object.keys(nestedProps).length > 0) entry.properties = nestedProps;
        const nestedIdx = extractIndexSignatures(effectiveType, checker);
        if (nestedIdx.length > 0) entry.indexSignatures = nestedIdx;
      }
      properties[name] = entry;
    } else {
      properties[name] = {
        optional,
        readonly,
        type: formatParamType(rawType, optional, checker),
      };
    }
  }
  return sortKeysDeep(properties);
}

function extractMembersAndMethods(type, checker, { skipDefaultLib = false, skipPrototype = false } = {}) {
  const properties = {};
  const methods = {};

  for (const prop of checker.getPropertiesOfType(type)) {
    const name = prop.getName();
    if (skipPrototype && name === "prototype") continue;
    if (!isPublicMemberSymbol(prop)) continue;
    if (skipDefaultLib && isDefaultLibSymbol(prop)) continue;

    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);
    const readonly = isReadonlyPropertySymbol(prop);
    const rawType = checker.getTypeOfSymbol(prop);
    const effectiveType = optional ? checker.getNonNullableType(rawType) : rawType;
    const isAccessor = Boolean(prop.flags & ts.SymbolFlags.GetAccessor);
    const callSigs = !isAccessor ? checker.getSignaturesOfType(effectiveType, ts.SignatureKind.Call) : [];
    const isMethod = Boolean(prop.flags & ts.SymbolFlags.Method) || callSigs.length > 0;

    if (isMethod && callSigs.length > 0) {
      const entry = {
        optional,
        readonly,
        signatures: extractCallSignatures(callSigs, checker),
      };
      const nestedProps = extractPropertyMap(effectiveType, checker, {
        seenTypes: new Set([effectiveType]),
        skipDefaultLib: true,
        skipPrototype: true,
      });
      if (Object.keys(nestedProps).length > 0) entry.properties = nestedProps;
      methods[name] = entry;
    } else {
      properties[name] = {
        optional,
        readonly,
        type: formatParamType(rawType, optional, checker),
      };
    }
  }

  return {
    methods: sortKeysDeep(methods),
    properties: sortKeysDeep(properties),
  };
}

function extractUnionVariants(type, checker) {
  const branches = flattenUnionTypes(type);
  const variants = [];
  const seenKeys = new Set();

  for (const branch of branches) {
    if (branch.flags & ts.TypeFlags.Never) continue;
    let variant;
    const isObj = isPlainObjectLikeType(branch, checker);
    const callSigs = isObj ? checker.getSignaturesOfType(branch, ts.SignatureKind.Call) : [];
    const constructSigs = isObj ? checker.getSignaturesOfType(branch, ts.SignatureKind.Construct) : [];
    const props = isObj
      ? extractPropertyMap(branch, checker, {
          skipDefaultLib: callSigs.length > 0 || constructSigs.length > 0,
          skipPrototype: callSigs.length > 0,
        })
      : {};
    const indexSignatures = isObj ? extractIndexSignatures(branch, checker) : [];

    if (callSigs.length > 0) {
      variant = {
        kind: "callable",
        signatures: extractCallSignatures(callSigs, checker),
        ...(Object.keys(props).length > 0 ? { properties: props } : {}),
        ...(indexSignatures.length > 0 ? { indexSignatures } : {}),
      };
    } else if (Object.keys(props).length > 0 || indexSignatures.length > 0) {
      variant = {
        indexSignatures,
        kind: "object",
        properties: props,
      };
    } else {
      variant = { kind: "type", type: formatType(branch, checker) };
    }

    const key = JSON.stringify(sortKeysDeep(variant));
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    variants.push({ key, variant: sortKeysDeep(variant) });
  }

  variants.sort((a, b) => compareCodeUnit(a.key, b.key));
  return variants.map(item => item.variant);
}

function isTypeOnlyDeclaration(decl) {
  if (!decl) return false;
  if (ts.isExportSpecifier(decl)) {
    return Boolean(decl.isTypeOnly || decl.parent?.parent?.isTypeOnly);
  }
  if (ts.isExportDeclaration(decl)) {
    return Boolean(decl.isTypeOnly);
  }
  if (ts.isNamespaceExport(decl)) {
    return Boolean(decl.parent && ts.isExportDeclaration(decl.parent) && decl.parent.isTypeOnly);
  }
  if (ts.isImportSpecifier(decl)) {
    return Boolean(decl.isTypeOnly || decl.parent?.parent?.isTypeOnly);
  }
  if (ts.isImportClause(decl)) {
    return Boolean(decl.isTypeOnly);
  }
  if (ts.isNamespaceImport(decl)) {
    return Boolean(decl.parent && ts.isImportClause(decl.parent) && decl.parent.isTypeOnly);
  }
  return false;
}

function hasAmbientModifierInChain(node) {
  let cur = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.canHaveModifiers(cur) && (ts.getCombinedModifierFlags(cur) & ts.ModifierFlags.Ambient)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function moduleBlockHasRuntimeCode(body) {
  if (!body) return false;
  if (ts.isModuleDeclaration(body)) return moduleBlockHasRuntimeCode(body.body);
  if (!ts.isModuleBlock(body)) return false;
  for (const stmt of body.statements) {
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
    if (hasAmbientModifierInChain(stmt)) continue;
    if (ts.isModuleDeclaration(stmt)) {
      if (moduleBlockHasRuntimeCode(stmt.body)) return true;
      continue;
    }
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) continue;
    return true;
  }
  return false;
}

function symbolEmitsRuntimeValue(sym) {
  if (!(sym.flags & ts.SymbolFlags.Value)) return false;
  const declarations = sym.getDeclarations() ?? [];
  if (declarations.length === 0) return false;

  for (const decl of declarations) {
    if (ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) continue;
    if (decl.getSourceFile().isDeclarationFile) continue;
    if (hasAmbientModifierInChain(decl)) continue;
    if (ts.isFunctionDeclaration(decl) && !decl.body) continue;
    if (ts.isModuleDeclaration(decl) && !moduleBlockHasRuntimeCode(decl.body)) continue;
    return true;
  }
  return false;
}

// P1-5, P2-G, P2-1: Cycle-safe per-(SourceFile, exportName) runtime export resolver.
function symbolHasRuntimeValue(symbol, sourceFile, checker, visiting, memo) {
  if (!symbol) return false;
  if (symbol.flags & ts.SymbolFlags.Alias) {
    const declarations = symbol.getDeclarations() ?? [];
    if (declarations.length > 0 && declarations.every(isTypeOnlyDeclaration)) {
      return false;
    }
    let checkedDirectHop = false;
    for (const decl of declarations) {
      if (isTypeOnlyDeclaration(decl)) continue;
      if (ts.isExportSpecifier(decl) && decl.parent?.parent?.moduleSpecifier) {
        checkedDirectHop = true;
        const targetModSym = checker.getSymbolAtLocation(decl.parent.parent.moduleSpecifier);
        const targetDecl = targetModSym?.valueDeclaration;
        if (targetDecl && ts.isSourceFile(targetDecl)) {
          const importedName = decl.propertyName ? decl.propertyName.text : decl.name.text;
          if (exportNameHasRuntimeValue(targetDecl, importedName, checker, visiting, memo)) return true;
        }
      } else if (ts.isImportSpecifier(decl) && decl.parent?.parent?.parent?.moduleSpecifier) {
        checkedDirectHop = true;
        const targetModSym = checker.getSymbolAtLocation(decl.parent.parent.parent.moduleSpecifier);
        const targetDecl = targetModSym?.valueDeclaration;
        if (targetDecl && ts.isSourceFile(targetDecl)) {
          const importedName = decl.propertyName ? decl.propertyName.text : decl.name.text;
          if (exportNameHasRuntimeValue(targetDecl, importedName, checker, visiting, memo)) return true;
        }
      } else if (ts.isNamespaceExport(decl) && decl.parent?.moduleSpecifier) {
        return true;
      } else if (ts.isNamespaceImport(decl) && decl.parent?.parent?.moduleSpecifier) {
        return true;
      }
    }
    if (checkedDirectHop) return false;

    const next = checker.getImmediateAliasedSymbol?.(symbol) ?? checker.getAliasedSymbol(symbol);
    if (!next || next === symbol) return false;
    return symbolHasRuntimeValue(next, sourceFile, checker, visiting, memo);
  }

  return symbolEmitsRuntimeValue(symbol);
}

function exportNameHasRuntimeValue(sourceFile, exportName, checker, visiting = new Set(), memo = new Map()) {
  if (!sourceFile) return false;
  const key = `${sourceFile.fileName}::${exportName}`;
  if (memo.has(key)) return memo.get(key);
  if (visiting.has(key)) return false;

  visiting.add(key);
  let result = false;

  const modSym = checker.getSymbolAtLocation(sourceFile);
  const directSym = modSym?.exports?.get(exportName);
  if (directSym && symbolHasRuntimeValue(directSym, sourceFile, checker, visiting, memo)) {
    result = true;
  }

  if (!result && exportName !== "default") {
    for (const stmt of sourceFile.statements) {
      if (!ts.isExportDeclaration(stmt) || stmt.exportClause || !stmt.moduleSpecifier) continue;
      if (stmt.isTypeOnly) continue;
      const targetModSym = checker.getSymbolAtLocation(stmt.moduleSpecifier);
      const targetDecl = targetModSym?.valueDeclaration;
      if (targetDecl && ts.isSourceFile(targetDecl)) {
        if (exportNameHasRuntimeValue(targetDecl, exportName, checker, visiting, memo)) {
          result = true;
          break;
        }
      }
    }
  }

  visiting.delete(key);
  if (result || visiting.size === 0) {
    memo.set(key, result);
  }
  return result;
}

function extractTsSymbol(exportSymbol, checker, hasValue, seenNamespaces = new Set(), runtimeMemo = new Map()) {
  let sym = exportSymbol;
  if (sym.flags & ts.SymbolFlags.Alias) {
    sym = checker.getAliasedSymbol(sym);
  }
  const flags = sym.getFlags();

  if (flags & ts.SymbolFlags.Class) {
    const ctorType = checker.getTypeOfSymbol(sym);
    const instanceType = checker.getDeclaredTypeOfSymbol(sym);
    const decls = sym.getDeclarations() ?? [];
    const isAbstract = decls.some(
      d => ts.isClassLike(d) && Boolean(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Abstract),
    );
    const constructors = extractConstructorSignatures(
      checker.getSignaturesOfType(ctorType, ts.SignatureKind.Construct),
      checker,
    );
    const { methods, properties } = extractMembersAndMethods(instanceType, checker);
    const { methods: staticMethods, properties: staticProperties } = extractMembersAndMethods(
      ctorType,
      checker,
      { skipDefaultLib: true, skipPrototype: true },
    );
    return {
      constructors,
      hasValue,
      indexSignatures: extractIndexSignatures(instanceType, checker),
      isAbstract,
      kind: "class",
      methods,
      properties,
      staticMethods,
      staticProperties,
      typeParams: extractTypeParamsFromSymbol(sym, checker),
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
      hasValue,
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
    const { methods, properties } = extractMembersAndMethods(type, checker, {
      skipDefaultLib: true,
      skipPrototype: true,
    });
    const entry = {
      hasValue,
      kind: "function",
      signatures,
    };
    if (Object.keys(properties).length > 0) entry.properties = properties;
    if (Object.keys(methods).length > 0) entry.methods = methods;
    return entry;
  }

  if (flags & (ts.SymbolFlags.BlockScopedVariable | ts.SymbolFlags.FunctionScopedVariable | ts.SymbolFlags.Property | ts.SymbolFlags.ExportValue)) {
    const type = checker.getTypeOfSymbol(sym);
    const callSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    const constructSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
    if (callSigs.length > 0 && constructSigs.length === 0) {
      const { methods, properties } = extractMembersAndMethods(type, checker, {
        skipDefaultLib: true,
        skipPrototype: true,
      });
      const entry = {
        hasValue,
        kind: "function",
        signatures: extractCallSignatures(callSigs, checker),
      };
      if (Object.keys(properties).length > 0) entry.properties = properties;
      if (Object.keys(methods).length > 0) entry.methods = methods;
      return entry;
    }

    const entry = {
      hasValue,
      kind: "variable",
      type: formatType(type, checker),
    };
    if (constructSigs.length > 0) {
      entry.constructors = extractConstructorSignatures(constructSigs, checker);
    }
    if (isPlainObjectLikeType(type, checker)) {
      const { methods, properties } = extractMembersAndMethods(type, checker, {
        skipDefaultLib: constructSigs.length > 0,
        skipPrototype: constructSigs.length > 0,
      });
      const indexSignatures = extractIndexSignatures(type, checker);
      if (Object.keys(properties).length > 0) entry.properties = properties;
      if (Object.keys(methods).length > 0) entry.methods = methods;
      if (indexSignatures.length > 0) entry.indexSignatures = indexSignatures;
    }
    return entry;
  }

  if (flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) {
    const exports = {};
    if (!seenNamespaces.has(sym)) {
      seenNamespaces.add(sym);
      const decl = sym.valueDeclaration;
      const nsSourceFile = decl && ts.isSourceFile(decl) ? decl : null;
      for (const member of checker.getExportsOfModule(sym)) {
        const memberHasValue = hasValue && (
          nsSourceFile
            ? exportNameHasRuntimeValue(nsSourceFile, member.getName(), checker, new Set(), runtimeMemo)
            : symbolHasRuntimeValue(member, null, checker, new Set(), runtimeMemo)
        );
        exports[member.getName()] = extractTsSymbol(member, checker, memberHasValue, seenNamespaces, runtimeMemo);
      }
      seenNamespaces.delete(sym);
    }
    return {
      exports: sortKeysDeep(exports),
      hasValue,
      kind: "namespace",
    };
  }

  if (flags & ts.SymbolFlags.Interface) {
    const type = checker.getDeclaredTypeOfSymbol(sym);
    const callSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    const constructSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
    const entry = {
      hasValue,
      indexSignatures: extractIndexSignatures(type, checker),
      kind: "interface",
      properties: extractPropertyMap(type, checker),
      typeParams: extractTypeParamsFromSymbol(sym, checker),
    };
    if (callSigs.length > 0) entry.signatures = extractCallSignatures(callSigs, checker);
    if (constructSigs.length > 0) entry.constructors = extractConstructorSignatures(constructSigs, checker);
    return entry;
  }

  if (flags & ts.SymbolFlags.TypeAlias) {
    const type = checker.getDeclaredTypeOfSymbol(sym);
    const typeParams = extractTypeParamsFromSymbol(sym, checker);
    if (type.isUnion() && !(type.flags & ts.TypeFlags.Boolean)) {
      const variants = extractUnionVariants(type, checker);
      if (variants.length > 0) {
        return {
          hasValue,
          kind: "type",
          typeParams,
          union: variants,
        };
      }
    }

    const callSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    const constructSigs = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
    const isObj = isPlainObjectLikeType(type, checker);
    const properties = isObj
      ? extractPropertyMap(type, checker, { skipDefaultLib: callSigs.length > 0 || constructSigs.length > 0 })
      : {};
    const indexSignatures = isObj ? extractIndexSignatures(type, checker) : [];

    const entry = {
      hasValue,
      kind: "type",
      typeParams,
    };
    const hasProps = Object.keys(properties).length > 0;
    const hasIdx = indexSignatures.length > 0;
    if (hasProps) entry.properties = properties;
    if (hasIdx) entry.indexSignatures = indexSignatures;
    if (callSigs.length > 0) entry.signatures = extractCallSignatures(callSigs, checker);
    if (constructSigs.length > 0) entry.constructors = extractConstructorSignatures(constructSigs, checker);
    if (!hasProps && !hasIdx && callSigs.length === 0 && constructSigs.length === 0) {
      entry.type = formatType(type, checker, { inTypeAlias: true });
    }
    return entry;
  }

  return { hasValue, kind: "variable", type: "unknown" };
}

function collectReferencedPrivateTypes({
  repoRoot,
  rootDirAbs,
  checker,
  exportedSymbols,
  publicExportedSymbolSet,
  runtimeMemo,
}) {
  const referencedTypes = {};
  const visitedTypes = new Set();
  const visitedSymbols = new Set();

  function isWorkspacePrivateTypeSymbol(sym) {
    if (!sym) return false;
    let resolved = sym;
    if (resolved.flags & ts.SymbolFlags.Alias) {
      resolved = checker.getAliasedSymbol(resolved);
    }
    if (!resolved || publicExportedSymbolSet.has(resolved)) return false;
    const name = resolved.getName();
    if (!name || name.startsWith("__") || name === "default") return false;
    if (!(resolved.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum))) {
      return false;
    }
    const decls = resolved.getDeclarations() ?? [];
    for (const decl of decls) {
      const sf = decl.getSourceFile();
      if (sf.isDeclarationFile) continue;
      const absFile = resolve(sf.fileName);
      const relFromSrc = relative(rootDirAbs, absFile).replaceAll("\\", "/");
      if (!relFromSrc.startsWith("../") && relFromSrc !== ".." && !absFile.includes("node_modules")) {
        return { declFile: absFile, symbol: resolved };
      }
    }
    return false;
  }

  function walkSymbolTypeParamConstraints(sym) {
    for (const decl of sym.getDeclarations() ?? []) {
      if (
        (ts.isClassLike(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl)) &&
        decl.typeParameters
      ) {
        for (const tpDecl of decl.typeParameters) {
          if (tpDecl.constraint) {
            walkType(checker.getTypeFromTypeNode(tpDecl.constraint));
          }
        }
      }
    }
  }

  function registerSymbol(sym) {
    const info = isWorkspacePrivateTypeSymbol(sym);
    if (!info) return;
    if (visitedSymbols.has(info.symbol)) return;
    visitedSymbols.add(info.symbol);

    const relFile = relative(repoRoot, info.declFile).replaceAll("\\", "/");
    const refKey = `${relFile}#${info.symbol.getName()}`;
    referencedTypes[refKey] = extractTsSymbol(info.symbol, checker, false, new Set(), runtimeMemo);

    walkSymbolTypeParamConstraints(info.symbol);
    const declaredType = checker.getDeclaredTypeOfSymbol(info.symbol);
    walkType(declaredType);
  }

  function walkSignature(sig) {
    for (const param of sig.getParameters()) {
      walkType(checker.getTypeOfSymbol(param));
    }
    walkType(sig.getReturnType());
    const pred = checker.getTypePredicateOfSignature(sig);
    if (pred?.type) walkType(pred.type);
    for (const tp of sig.getTypeParameters() ?? []) {
      const constraint = checker.getBaseConstraintOfType(tp);
      if (constraint) walkType(constraint);
    }
  }

  function walkType(type) {
    if (!type || visitedTypes.has(type)) return;
    visitedTypes.add(type);

    if (type.aliasSymbol) registerSymbol(type.aliasSymbol);
    const sym = type.getSymbol();
    if (sym) registerSymbol(sym);

    if (type.aliasTypeArguments) {
      for (const arg of type.aliasTypeArguments) walkType(arg);
    }
    if (type.isUnion() || type.isIntersection()) {
      for (const member of type.types) walkType(member);
      return;
    }

    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type);
      if (constraint) walkType(constraint);
      return;
    }

    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      for (const arg of checker.getTypeArguments(type)) walkType(arg);
      return;
    }

    if (type.flags & ts.TypeFlags.Object) {
      if (sym && BUILTIN_OBJECT_NAMES.has(sym.getName())) {
        for (const arg of checker.getTypeArguments(type)) walkType(arg);
        return;
      }
      if (type.target) {
        for (const arg of checker.getTypeArguments(type)) walkType(arg);
      }
      for (const base of type.getBaseTypes?.() ?? []) walkType(base);
      for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) walkSignature(sig);
      for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Construct)) walkSignature(sig);
      for (const idx of checker.getIndexInfosOfType(type) ?? []) walkType(idx.type);
      for (const prop of checker.getPropertiesOfType(type)) {
        if (!isPublicMemberSymbol(prop) || isDefaultLibSymbol(prop)) continue;
        walkType(checker.getTypeOfSymbol(prop));
      }
    }
  }

  for (const expSym of exportedSymbols) {
    let sym = expSym;
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    walkSymbolTypeParamConstraints(sym);
    if (sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class)) {
      walkType(checker.getDeclaredTypeOfSymbol(sym));
    }
    if (sym.flags & ts.SymbolFlags.Value) {
      walkType(checker.getTypeOfSymbol(sym));
    }
  }

  return sortKeysDeep(referencedTypes);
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
  const parsedConfig = ts.parseJsonConfigFileContent(
    readConfig.config,
    ts.sys,
    dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  if (parsedConfig.errors.length > 0) {
    throw new Error(
      parsedConfig.errors.map(err => ts.flattenDiagnosticMessageText(err.messageText, "\n")).join("\n"),
    );
  }

  const rootDirAbs = parsedConfig.options.rootDir
    ? resolve(parsedConfig.options.rootDir)
    : resolve(root, "src");
  const outDirRel = parsedConfig.options.outDir
    ? relative(root, resolve(parsedConfig.options.outDir)).replaceAll("\\", "/").replace(/\/$/, "")
    : null;

  const { dtsMap, jsMap, jsonMap } = buildEmittedPathMaps(root, parsedConfig);
  const subpathEntries = [];
  const jsonExports = {};

  for (const subpath of Object.keys(exportsMap).sort(compareCodeUnit)) {
    const rawTarget = exportsMap[subpath];
    if (rawTarget === null) continue;

    // P1-7: Validate syntax of every string leaf BEFORE path resolution.
    validateAllExportTargets(subpath, rawTarget);

    // P1-7: Evaluate exact Node ESM, Node CJS, and Node types condition trees preserving ancestry & null blockers.
    const nodeImportTarget = resolveExportConditionTree(rawTarget, NODE_IMPORT_CONDITIONS);
    const nodeRequireTarget = resolveExportConditionTree(rawTarget, NODE_REQUIRE_CONDITIONS);
    const nodeTypesTarget = resolveExportConditionTree(rawTarget, NODE_TYPES_CONDITIONS);

    const effectiveRuntimeTarget = typeof nodeImportTarget === "string"
      ? nodeImportTarget
      : (typeof nodeRequireTarget === "string" ? nodeRequireTarget : null);
    const effectiveTypesTarget = typeof nodeTypesTarget === "string" &&
      /\.(?:d\.ts|d\.mts|d\.cts)$/.test(nodeTypesTarget)
      ? nodeTypesTarget
      : null;

    if (!effectiveRuntimeTarget && !effectiveTypesTarget) {
      // Only non-Node conditions (e.g. browser-only) or null-blocked — still check if it's a JSON export or fail if TS types vanished.
      throw new Error(`Export subpath "${subpath}" has no reachable Node runtime or TypeScript declaration target`);
    }

    // Handle pure JSON / wildcard JSON subpaths (P1-8 & Round 4 P1-B)
    if (effectiveRuntimeTarget && effectiveRuntimeTarget.endsWith(".json") && !effectiveTypesTarget) {
      const normalized = effectiveRuntimeTarget.replace(/^\.\//, "");
      const activeRuntimeConditions = typeof nodeImportTarget === "string"
        ? NODE_IMPORT_CONDITIONS
        : NODE_REQUIRE_CONDITIONS;
      let matchedFiles;
      if (normalized.includes("*")) {
        matchedFiles = [...jsonMap.keys()]
          .filter(candidate => {
            const stem = matchWildcardStem(normalized, candidate);
            if (stem === null) return false;
            if (!subpath.includes("*")) return true;
            const concreteSubpath = subpath.replace("*", stem);
            const resolvedTarget = resolveConcreteExportSubpath(exportsMap, concreteSubpath, activeRuntimeConditions);
            return resolvedTarget === `./${candidate}`;
          })
          .sort(compareCodeUnit);
        if (matchedFiles.length === 0) {
          throw new Error(
            `Wildcard JSON export subpath "${subpath}" -> "${effectiveRuntimeTarget}" matches no reachable emitted JSON files in ${tsconfigPath}`,
          );
        }
      } else {
        const existsEmitted = jsonMap.has(normalized);
        const insideOutDir = Boolean(outDirRel && (normalized === outDirRel || normalized.startsWith(`${outDirRel}/`)));
        const existsDirect = !insideOutDir && existsSync(resolve(root, normalized));
        if (!existsEmitted && !existsDirect) {
          throw new Error(
            `JSON export subpath "${subpath}" -> "${effectiveRuntimeTarget}" does not exist in emitted outputs or repository`,
          );
        }
        matchedFiles = [normalized];
      }
      jsonExports[subpath] = {
        files: matchedFiles,
        target: effectiveRuntimeTarget,
      };
      continue;
    }

    if (effectiveRuntimeTarget && /\.(?:css|svg|png|wasm|txt|md)$/i.test(effectiveRuntimeTarget) && !effectiveTypesTarget) {
      continue;
    }

    // Validate JS runtime target and DTS declaration target independently against exact emitted outputs (P1-6)
    let tsSource = null;
    let hasRuntime = false;
    let hasTypes = false;
    const conditions = [];

    if (effectiveTypesTarget) {
      const normDts = effectiveTypesTarget.replace(/^\.\//, "");
      if (normDts.includes("*")) {
        throw new Error(`Cannot statically resolve wildcard TypeScript declaration subpath "${subpath}" -> "${effectiveTypesTarget}"`);
      }
      const dtsSource = dtsMap.get(normDts);
      if (!dtsSource) {
        throw new Error(
          `Export subpath "${subpath}" (types) -> "${effectiveTypesTarget}" does not match any declaration file emitted by ${tsconfigPath}`,
        );
      }
      tsSource = dtsSource;
      hasTypes = true;
      conditions.push("types");
    }

    if (typeof nodeImportTarget === "string") {
      const normJs = nodeImportTarget.replace(/^\.\//, "");
      if (normJs.endsWith(".json")) {
        const existsEmitted = jsonMap.has(normJs);
        const existsDirect = existsSync(resolve(root, normJs));
        if (!existsEmitted && !existsDirect) {
          throw new Error(`JSON export subpath "${subpath}" (import) -> "${nodeImportTarget}" does not exist`);
        }
        if (tsSource) {
          throw new Error(`Export subpath "${subpath}" mixes TypeScript declaration target (${tsSource}) with JSON runtime target`);
        }
      } else {
        if (normJs.includes("*")) {
          throw new Error(`Cannot statically resolve wildcard TypeScript export subpath "${subpath}" -> "${nodeImportTarget}"`);
        }
        const jsSource = jsMap.get(normJs);
        if (!jsSource) {
          throw new Error(
            `Export subpath "${subpath}" (import) -> "${nodeImportTarget}" does not match any JavaScript file emitted by ${tsconfigPath}`,
          );
        }
        if (tsSource && tsSource !== jsSource) {
          throw new Error(`Export subpath "${subpath}" has mismatched targets (${tsSource} vs ${jsSource})`);
        }
        tsSource = jsSource;
        hasRuntime = true;
        conditions.push("import");
      }
    }

    if (typeof nodeRequireTarget === "string" && nodeRequireTarget !== nodeImportTarget) {
      const normCjs = nodeRequireTarget.replace(/^\.\//, "");
      if (!normCjs.endsWith(".json")) {
        const cjsSource = jsMap.get(normCjs);
        if (!cjsSource) {
          throw new Error(
            `Export subpath "${subpath}" (require) -> "${nodeRequireTarget}" does not match any JavaScript file emitted by ${tsconfigPath}`,
          );
        }
        if (tsSource && tsSource !== cjsSource) {
          throw new Error(`Export subpath "${subpath}" has mismatched targets (${tsSource} vs ${cjsSource})`);
        }
        tsSource = cjsSource;
        hasRuntime = true;
        conditions.push("require");
      }
    }

    if (!tsSource) {
      throw new Error(`Export subpath "${subpath}" resolved to no TypeScript source file`);
    }

    subpathEntries.push({
      conditions: [...new Set(conditions)].sort(compareCodeUnit),
      hasRuntime,
      hasTypes,
      sourcePath: tsSource,
      subpath,
    });
  }

  const program = ts.createProgram(parsedConfig.fileNames, {
    ...parsedConfig.options,
    noEmit: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const runtimeMemo = new Map();

  const subpaths = {};
  const allExportedSymbols = [];
  const publicExportedSymbolSet = new Set();

  for (const { subpath, sourcePath, conditions, hasRuntime, hasTypes } of subpathEntries) {
    const sourceFile = program.getSourceFile(sourcePath);
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file ${sourcePath} for export subpath "${subpath}"`);
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    const exports = {};
    if (moduleSymbol) {
      for (const exp of checker.getExportsOfModule(moduleSymbol)) {
        const exportName = exp.getName();
        allExportedSymbols.push(exp);
        const resolved = (exp.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(exp) : exp;
        if (resolved) publicExportedSymbolSet.add(resolved);
        const hasValue = exportNameHasRuntimeValue(sourceFile, exportName, checker, new Set(), runtimeMemo);
        exports[exportName] = extractTsSymbol(exp, checker, hasValue, new Set(), runtimeMemo);
      }
    }
    subpaths[subpath] = {
      conditions,
      exports: sortKeysDeep(exports),
      hasRuntime,
      hasTypes,
    };
  }

  const referencedTypes = collectReferencedPrivateTypes({
    checker,
    exportedSymbols: allExportedSymbols,
    publicExportedSymbolSet,
    repoRoot: root,
    rootDirAbs,
    runtimeMemo,
  });

  return {
    jsonExports: sortKeysDeep(jsonExports),
    referencedTypes,
    subpaths: sortKeysDeep(subpaths),
  };
}

export function extractPythonApiSurface(repoRoot = process.cwd()) {
  const root = resolve(repoRoot);
  try {
    const output = execFileSync("python3", ["-c", PYTHON_EXTRACTOR_SCRIPT, root], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return sortKeysDeep(JSON.parse(output));
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "").trim() : "";
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    throw new Error(`Python API surface extraction failed: ${detail}`);
  }
}

export function extractApiSurface(repoRoot = process.cwd()) {
  return sortKeysDeep({
    python: extractPythonApiSurface(repoRoot),
    schemaVersion: SCHEMA_VERSION,
    typescript: extractTsApiSurface(repoRoot),
  });
}

function assertValid(condition, message) {
  if (!condition) throw new Error(`Invalid API surface baseline schema: ${message}`);
}

function isNonNegInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function validateTsParams(params, ctx) {
  assertValid(Array.isArray(params), `${ctx}.params must be an array`);
  for (let i = 0; i < params.length; i += 1) {
    const p = params[i];
    assertValid(isPlainObject(p), `${ctx}.params[${i}] must be an object`);
    assertValid(typeof p.optional === "boolean", `${ctx}.params[${i}].optional must be boolean`);
    assertValid(typeof p.rest === "boolean", `${ctx}.params[${i}].rest must be boolean`);
    assertValid(typeof p.type === "string" && p.type.length > 0, `${ctx}.params[${i}].type must be non-empty string`);
  }
}

function validateTsTypeParams(typeParams, ctx) {
  assertValid(Array.isArray(typeParams), `${ctx}.typeParams must be an array`);
  for (let i = 0; i < typeParams.length; i += 1) {
    const tp = typeParams[i];
    assertValid(isPlainObject(tp), `${ctx}.typeParams[${i}] must be an object`);
    assertValid(typeof tp.name === "string" && tp.name.length > 0, `${ctx}.typeParams[${i}].name must be non-empty string`);
    assertValid(tp.constraint === null || (typeof tp.constraint === "string" && tp.constraint.length > 0), `${ctx}.typeParams[${i}].constraint must be null or non-empty string`);
    assertValid(typeof tp.hasDefault === "boolean", `${ctx}.typeParams[${i}].hasDefault must be boolean`);
  }
}

function validateTsTypePredicate(pred, ctx) {
  assertValid(isPlainObject(pred), `${ctx}.typePredicate must be an object`);
  assertValid(TYPE_PREDICATE_KINDS.has(pred.kind), `${ctx}.typePredicate.kind is invalid`);
  assertValid(pred.type === null || (typeof pred.type === "string" && pred.type.length > 0), `${ctx}.typePredicate.type must be null or non-empty string`);
  if (pred.kind === "identifier" || pred.kind === "asserts_identifier") {
    assertValid(isNonNegInt(pred.parameterIndex), `${ctx}.typePredicate.parameterIndex must be non-negative integer`);
  }
}

function validateTsIndexSignatures(indices, ctx) {
  assertValid(Array.isArray(indices), `${ctx}.indexSignatures must be an array`);
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i];
    const iCtx = `${ctx}.indexSignatures[${i}]`;
    assertValid(isPlainObject(idx), `${iCtx} must be an object`);
    assertValid(typeof idx.keyType === "string" && idx.keyType.length > 0, `${iCtx}.keyType must be non-empty string`);
    assertValid(typeof idx.valueType === "string" && idx.valueType.length > 0, `${iCtx}.valueType must be non-empty string`);
    assertValid(typeof idx.readonly === "boolean", `${iCtx}.readonly must be boolean`);
  }
}

function validateTsCallSignature(sig, ctx) {
  assertValid(isPlainObject(sig), `${ctx} must be an object`);
  assertValid(ASYNC_MODES.has(sig.asyncMode), `${ctx}.asyncMode must be sync|async|mixed`);
  assertValid(isNonNegInt(sig.minArgs), `${ctx}.minArgs must be a non-negative integer`);
  assertValid(
    sig.maxArgs === null || (isNonNegInt(sig.maxArgs) && sig.maxArgs >= sig.minArgs),
    `${ctx}.maxArgs must be null or integer >= minArgs`,
  );
  validateTsParams(sig.params, ctx);
  const hasRest = sig.params.some(p => p.rest);
  assertValid(hasRest ? sig.maxArgs === null : sig.maxArgs === sig.params.length, `${ctx}.maxArgs is inconsistent with params`);
  assertValid(sig.minArgs <= sig.params.length, `${ctx}.minArgs exceeds params.length`);
  validateTsTypeParams(sig.typeParams, ctx);
  assertValid(typeof sig.returnType === "string" && sig.returnType.length > 0, `${ctx}.returnType must be non-empty string`);
  if (Object.hasOwn(sig, "typePredicate")) {
    validateTsTypePredicate(sig.typePredicate, ctx);
  }
}

function validateTsConstructorSignature(sig, ctx) {
  assertValid(isPlainObject(sig), `${ctx} must be an object`);
  assertValid(CTOR_ACCESS_LEVELS.has(sig.access), `${ctx}.access must be public|protected|private`);
  assertValid(isNonNegInt(sig.minArgs), `${ctx}.minArgs must be a non-negative integer`);
  assertValid(
    sig.maxArgs === null || (isNonNegInt(sig.maxArgs) && sig.maxArgs >= sig.minArgs),
    `${ctx}.maxArgs must be null or integer >= minArgs`,
  );
  validateTsParams(sig.params, ctx);
  const hasRest = sig.params.some(p => p.rest);
  assertValid(hasRest ? sig.maxArgs === null : sig.maxArgs === sig.params.length, `${ctx}.maxArgs is inconsistent with params`);
  assertValid(sig.minArgs <= sig.params.length, `${ctx}.minArgs exceeds params.length`);
  validateTsTypeParams(sig.typeParams, ctx);
}

function validateTsPropertyMap(props, ctx) {
  assertValid(isPlainObject(props), `${ctx} must be an object`);
  for (const [name, prop] of Object.entries(props)) {
    const pCtx = `${ctx}.${name}`;
    assertValid(isPlainObject(prop), `${pCtx} must be an object`);
    assertValid(typeof prop.optional === "boolean", `${pCtx}.optional must be boolean`);
    assertValid(typeof prop.readonly === "boolean", `${pCtx}.readonly must be boolean`);
    const hasSigs = Object.hasOwn(prop, "signatures");
    const hasCtors = Object.hasOwn(prop, "constructors");
    const hasType = Object.hasOwn(prop, "type");
    assertValid(hasSigs || hasCtors || hasType, `${pCtx} must declare type, signatures, or constructors`);
    if (hasSigs) {
      assertValid(Array.isArray(prop.signatures) && prop.signatures.length > 0, `${pCtx}.signatures must be non-empty array`);
      prop.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${pCtx}.signatures[${i}]`));
    }
    if (hasCtors) {
      assertValid(Array.isArray(prop.constructors) && prop.constructors.length > 0, `${pCtx}.constructors must be non-empty array`);
      prop.constructors.forEach((sig, i) => validateTsConstructorSignature(sig, `${pCtx}.constructors[${i}]`));
    }
    if (hasType) {
      assertValid(typeof prop.type === "string" && prop.type.length > 0, `${pCtx}.type must be non-empty string`);
    }
    if (Object.hasOwn(prop, "properties")) {
      validateTsPropertyMap(prop.properties, `${pCtx}.properties`);
    }
    if (Object.hasOwn(prop, "indexSignatures")) {
      validateTsIndexSignatures(prop.indexSignatures, pCtx);
    }
  }
}

function validateTsMethodMap(methods, ctx) {
  assertValid(isPlainObject(methods), `${ctx} must be an object`);
  for (const [name, method] of Object.entries(methods)) {
    const mCtx = `${ctx}.${name}`;
    assertValid(isPlainObject(method), `${mCtx} must be an object`);
    assertValid(typeof method.optional === "boolean", `${mCtx}.optional must be boolean`);
    assertValid(typeof method.readonly === "boolean", `${mCtx}.readonly must be boolean`);
    assertValid(Array.isArray(method.signatures) && method.signatures.length > 0, `${mCtx}.signatures must be non-empty array`);
    method.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${mCtx}.signatures[${i}]`));
    if (Object.hasOwn(method, "properties")) {
      validateTsPropertyMap(method.properties, `${mCtx}.properties`);
    }
  }
}

function validateTsSymbol(sym, ctx) {
  assertValid(isPlainObject(sym), `${ctx} must be an object`);
  assertValid(TS_KINDS.has(sym.kind), `${ctx}.kind is invalid (${String(sym.kind)})`);
  assertValid(typeof sym.hasValue === "boolean", `${ctx}.hasValue must be boolean`);

  switch (sym.kind) {
    case "function":
      assertValid(Array.isArray(sym.signatures) && sym.signatures.length > 0, `${ctx}.signatures must be non-empty array`);
      sym.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${ctx}.signatures[${i}]`));
      if (Object.hasOwn(sym, "properties")) validateTsPropertyMap(sym.properties, `${ctx}.properties`);
      if (Object.hasOwn(sym, "methods")) validateTsMethodMap(sym.methods, `${ctx}.methods`);
      break;
    case "class":
      assertValid(typeof sym.isAbstract === "boolean", `${ctx}.isAbstract must be boolean`);
      assertValid(Array.isArray(sym.constructors), `${ctx}.constructors must be an array`);
      sym.constructors.forEach((sig, i) => validateTsConstructorSignature(sig, `${ctx}.constructors[${i}]`));
      validateTsTypeParams(sym.typeParams, ctx);
      validateTsIndexSignatures(sym.indexSignatures, ctx);
      validateTsPropertyMap(sym.properties, `${ctx}.properties`);
      validateTsMethodMap(sym.methods, `${ctx}.methods`);
      validateTsPropertyMap(sym.staticProperties, `${ctx}.staticProperties`);
      validateTsMethodMap(sym.staticMethods, `${ctx}.staticMethods`);
      break;
    case "interface":
      validateTsTypeParams(sym.typeParams, ctx);
      validateTsIndexSignatures(sym.indexSignatures, ctx);
      validateTsPropertyMap(sym.properties, `${ctx}.properties`);
      if (Object.hasOwn(sym, "signatures")) {
        assertValid(Array.isArray(sym.signatures) && sym.signatures.length > 0, `${ctx}.signatures must be non-empty array`);
        sym.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${ctx}.signatures[${i}]`));
      }
      if (Object.hasOwn(sym, "constructors")) {
        assertValid(Array.isArray(sym.constructors) && sym.constructors.length > 0, `${ctx}.constructors must be non-empty array`);
        sym.constructors.forEach((sig, i) => validateTsConstructorSignature(sig, `${ctx}.constructors[${i}]`));
      }
      break;
    case "enum":
      assertValid(Array.isArray(sym.members) && sym.members.every(m => typeof m === "string"), `${ctx}.members must be string[]`);
      break;
    case "type": {
      validateTsTypeParams(sym.typeParams, ctx);
      const hasUnion = Object.hasOwn(sym, "union");
      const hasProps = Object.hasOwn(sym, "properties");
      const hasIdx = Object.hasOwn(sym, "indexSignatures");
      const hasSigs = Object.hasOwn(sym, "signatures");
      const hasCtors = Object.hasOwn(sym, "constructors");
      const hasType = Object.hasOwn(sym, "type");
      assertValid(
        hasUnion || hasProps || hasIdx || hasSigs || hasCtors || hasType,
        `${ctx} must declare union, properties, indexSignatures, signatures, constructors, or type`,
      );

      if (hasUnion) {
        assertValid(Array.isArray(sym.union) && sym.union.length > 0, `${ctx}.union must be non-empty array`);
        sym.union.forEach((variant, i) => {
          const vCtx = `${ctx}.union[${i}]`;
          assertValid(isPlainObject(variant), `${vCtx} must be an object`);
          if (variant.kind === "object") {
            validateTsPropertyMap(variant.properties, `${vCtx}.properties`);
            validateTsIndexSignatures(variant.indexSignatures, vCtx);
          } else if (variant.kind === "callable") {
            assertValid(Array.isArray(variant.signatures) && variant.signatures.length > 0, `${vCtx}.signatures must be non-empty array`);
            variant.signatures.forEach((sig, j) => validateTsCallSignature(sig, `${vCtx}.signatures[${j}]`));
            if (Object.hasOwn(variant, "properties")) validateTsPropertyMap(variant.properties, `${vCtx}.properties`);
            if (Object.hasOwn(variant, "indexSignatures")) validateTsIndexSignatures(variant.indexSignatures, vCtx);
          } else if (variant.kind === "type") {
            assertValid(typeof variant.type === "string" && variant.type.length > 0, `${vCtx}.type must be non-empty string`);
          } else {
            assertValid(false, `${vCtx}.kind must be object|callable|type`);
          }
        });
      }
      if (hasProps) {
        validateTsPropertyMap(sym.properties, `${ctx}.properties`);
        assertValid(Object.keys(sym.properties).length > 0, `${ctx}.properties must be non-empty on type alias`);
      }
      if (hasIdx) {
        validateTsIndexSignatures(sym.indexSignatures, ctx);
        assertValid(sym.indexSignatures.length > 0, `${ctx}.indexSignatures must be non-empty when present on type alias`);
      }
      if (hasSigs) {
        assertValid(Array.isArray(sym.signatures) && sym.signatures.length > 0, `${ctx}.signatures must be non-empty array`);
        sym.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${ctx}.signatures[${i}]`));
      }
      if (hasCtors) {
        assertValid(Array.isArray(sym.constructors) && sym.constructors.length > 0, `${ctx}.constructors must be non-empty array`);
        sym.constructors.forEach((sig, i) => validateTsConstructorSignature(sig, `${ctx}.constructors[${i}]`));
      }
      if (hasType) {
        assertValid(typeof sym.type === "string" && sym.type.length > 0, `${ctx}.type must be non-empty string`);
      }
      break;
    }
    case "variable":
      assertValid(typeof sym.type === "string" && sym.type.length > 0, `${ctx}.type must be non-empty string`);
      if (Object.hasOwn(sym, "constructors")) {
        assertValid(Array.isArray(sym.constructors) && sym.constructors.length > 0, `${ctx}.constructors must be non-empty array`);
        sym.constructors.forEach((sig, i) => validateTsConstructorSignature(sig, `${ctx}.constructors[${i}]`));
      }
      if (Object.hasOwn(sym, "properties")) validateTsPropertyMap(sym.properties, `${ctx}.properties`);
      if (Object.hasOwn(sym, "methods")) validateTsMethodMap(sym.methods, `${ctx}.methods`);
      if (Object.hasOwn(sym, "indexSignatures")) validateTsIndexSignatures(sym.indexSignatures, ctx);
      break;
    case "namespace":
      assertValid(isPlainObject(sym.exports), `${ctx}.exports must be an object`);
      for (const [name, child] of Object.entries(sym.exports)) {
        validateTsSymbol(child, `${ctx}.${name}`);
      }
      break;
    default:
      break;
  }
}

function validatePythonSignature(sig, ctx, expectedAsync = null) {
  assertValid(isPlainObject(sig), `${ctx} must be an object`);
  assertValid(typeof sig.isAsync === "boolean", `${ctx}.isAsync must be boolean`);
  if (expectedAsync !== null) {
    assertValid(sig.isAsync === expectedAsync, `${ctx}.isAsync must match symbol kind`);
  }
  assertValid(isNonNegInt(sig.minPosArgs), `${ctx}.minPosArgs must be non-negative integer`);
  assertValid(
    sig.maxPosArgs === null || (isNonNegInt(sig.maxPosArgs) && sig.maxPosArgs >= sig.minPosArgs),
    `${ctx}.maxPosArgs must be null or integer >= minPosArgs`,
  );
  assertValid(typeof sig.hasVarArgs === "boolean", `${ctx}.hasVarArgs must be boolean`);
  assertValid(typeof sig.hasKwargs === "boolean", `${ctx}.hasKwargs must be boolean`);
  assertValid(Array.isArray(sig.requiredKwOnlyArgs) && sig.requiredKwOnlyArgs.every(a => typeof a === "string"), `${ctx}.requiredKwOnlyArgs must be string[]`);
  assertValid(Array.isArray(sig.acceptedArgs) && sig.acceptedArgs.every(a => typeof a === "string"), `${ctx}.acceptedArgs must be string[]`);
  assertValid(Array.isArray(sig.params), `${ctx}.params must be an array`);
  sig.params.forEach((param, i) => {
    const pCtx = `${ctx}.params[${i}]`;
    assertValid(isPlainObject(param), `${pCtx} must be an object`);
    assertValid(typeof param.name === "string" && param.name.length > 0, `${pCtx}.name must be non-empty string`);
    assertValid(PY_PARAM_KINDS.has(param.kind), `${pCtx}.kind must be posonly|pos_or_kw|kwonly`);
    assertValid(typeof param.hasDefault === "boolean", `${pCtx}.hasDefault must be boolean`);
  });
  const posCount = sig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw").length;
  assertValid(sig.minPosArgs <= posCount, `${ctx}.minPosArgs exceeds positional param count`);
  assertValid(sig.hasVarArgs ? sig.maxPosArgs === null : sig.maxPosArgs === posCount, `${ctx}.maxPosArgs is inconsistent with positional params`);
}

function validatePythonFields(fields, ctx) {
  assertValid(isPlainObject(fields), `${ctx} must be an object`);
  for (const [name, field] of Object.entries(fields)) {
    assertValid(isPlainObject(field), `${ctx}.${name} must be an object`);
    assertValid(typeof field.optional === "boolean", `${ctx}.${name}.optional must be boolean`);
  }
}

function validatePythonSymbol(sym, ctx) {
  assertValid(isPlainObject(sym), `${ctx} must be an object`);
  assertValid(PY_KINDS.has(sym.kind), `${ctx}.kind is invalid (${String(sym.kind)})`);

  switch (sym.kind) {
    case "function":
      validatePythonSignature(sym.signature, `${ctx}.signature`, false);
      break;
    case "async_function":
      validatePythonSignature(sym.signature, `${ctx}.signature`, true);
      break;
    case "class":
      assertValid(Object.hasOwn(sym, "init") && (sym.init === null || isPlainObject(sym.init)), `${ctx}.init must be null or signature`);
      if (sym.init !== null) validatePythonSignature(sym.init, `${ctx}.init`);
      assertValid(isPlainObject(sym.methods), `${ctx}.methods must be an object`);
      for (const [name, mSig] of Object.entries(sym.methods)) {
        validatePythonSignature(mSig, `${ctx}.methods.${name}`);
      }
      assertValid(Array.isArray(sym.properties) && sym.properties.every(p => typeof p === "string"), `${ctx}.properties must be string[]`);
      if (Object.hasOwn(sym, "fields")) validatePythonFields(sym.fields, `${ctx}.fields`);
      break;
    case "typed_dict":
      validatePythonFields(sym.fields, `${ctx}.fields`);
      break;
    case "variable":
      break;
    default:
      break;
  }
}

export function validateApiSurface(surface, label = "surface", { allowEmpty = false } = {}) {
  assertValid(isPlainObject(surface), `${label} must be a JSON object`);
  assertValid(surface.schemaVersion === SCHEMA_VERSION, `${label}.schemaVersion must be ${SCHEMA_VERSION}`);
  assertValid(isPlainObject(surface.typescript) && isPlainObject(surface.typescript.subpaths), `${label}.typescript.subpaths must be an object`);
  assertValid(isPlainObject(surface.typescript.jsonExports), `${label}.typescript.jsonExports must be an object`);
  assertValid(isPlainObject(surface.typescript.referencedTypes), `${label}.typescript.referencedTypes must be an object`);
  assertValid(isPlainObject(surface.python) && isPlainObject(surface.python.modules), `${label}.python.modules must be an object`);

  const tsSubpathEntries = Object.entries(surface.typescript.subpaths);
  const tsJsonEntries = Object.entries(surface.typescript.jsonExports);
  const pyModuleEntries = Object.entries(surface.python.modules);
  if (!allowEmpty) {
    assertValid(
      tsSubpathEntries.length > 0 || tsJsonEntries.length > 0 || pyModuleEntries.length > 0,
      `${label} must declare at least one TypeScript subpath, JSON export, or Python module`,
    );
  }

  for (const [subpath, entry] of tsSubpathEntries) {
    const spCtx = `${label}.typescript.subpaths[${subpath}]`;
    assertValid(isPlainObject(entry) && isPlainObject(entry.exports), `${spCtx}.exports must be an object`);
    assertValid(typeof entry.hasRuntime === "boolean", `${spCtx}.hasRuntime must be boolean`);
    assertValid(typeof entry.hasTypes === "boolean", `${spCtx}.hasTypes must be boolean`);
    assertValid(Array.isArray(entry.conditions) && entry.conditions.every(c => typeof c === "string"), `${spCtx}.conditions must be string[]`);
    for (const [name, sym] of Object.entries(entry.exports)) {
      validateTsSymbol(sym, `${spCtx}.exports.${name}`);
    }
  }

  for (const [subpath, entry] of tsJsonEntries) {
    const jCtx = `${label}.typescript.jsonExports[${subpath}]`;
    assertValid(isPlainObject(entry), `${jCtx} must be an object`);
    assertValid(typeof entry.target === "string" && entry.target.startsWith("./"), `${jCtx}.target must start with "./"`);
    assertValid(Array.isArray(entry.files) && entry.files.length > 0 && entry.files.every(f => typeof f === "string" && f.length > 0), `${jCtx}.files must be non-empty string[]`);
  }

  for (const [refKey, sym] of Object.entries(surface.typescript.referencedTypes)) {
    validateTsSymbol(sym, `${label}.typescript.referencedTypes[${refKey}]`);
  }

  for (const [modName, entry] of pyModuleEntries) {
    assertValid(isPlainObject(entry) && isPlainObject(entry.exports), `${label}.python.modules[${modName}].exports must be an object`);
    for (const [name, sym] of Object.entries(entry.exports)) {
      validatePythonSymbol(sym, `${label}.python.modules[${modName}].exports.${name}`);
    }
  }
}

function parseGenericInstantiation(typeStr) {
  const s = stripOuterParens(typeStr);
  const openIdx = s.indexOf("<");
  if (openIdx <= 0 || !s.endsWith(">")) return null;
  const name = s.slice(0, openIdx).trim();
  if (!/^[A-Za-z_$][\w$.]*$/.test(name)) return null;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < s.length - 1; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "<") depth += 1;
    else if (ch === ">" && s[i - 1] !== "=") {
      depth -= 1;
      if (depth === 0) return null;
    }
  }
  const inner = s.slice(openIdx + 1, -1).trim();
  const args = splitTopLevel(inner, ",");
  return { args, name };
}

function parseInlineObjectType(typeStr) {
  const s = stripOuterParens(typeStr);
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const body = s.slice(1, -1).trim();
  if (!body) return {};
  const entries = splitTopLevel(body, ";");
  const props = {};
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const isReadonly = entry.startsWith("readonly ");
    const withoutReadonly = isReadonly ? entry.slice(9).trim() : entry;
    if (withoutReadonly.startsWith("[") || withoutReadonly.startsWith("(") || withoutReadonly.startsWith("<")) {
      return null;
    }
    let colonIdx = -1;
    let quote = null;
    for (let i = 0; i < withoutReadonly.length; i += 1) {
      const ch = withoutReadonly[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "<" || ch === "{" || ch === "[") return null;
      if (ch === ":") {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx <= 0) return null;
    let rawKey = withoutReadonly.slice(0, colonIdx).trim();
    const optional = rawKey.endsWith("?");
    if (optional) rawKey = rawKey.slice(0, -1).trim();
    const key = (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
      ? rawKey.slice(1, -1)
      : rawKey;
    const propType = withoutReadonly.slice(colonIdx + 1).trim();
    if (!key || !propType) return null;
    props[key] = { optional, readonly: isReadonly, type: propType };
  }
  return props;
}

function isStringLiteralText(s) {
  return (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith("`") && s.endsWith("`"));
}

function isNumberLiteralText(s) {
  return /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s);
}

function isBigIntLiteralText(s) {
  return /^-?\d+n$/.test(s);
}

function isPrimitiveSubtype(sub, sup) {
  if (sup === "string" && isStringLiteralText(sub)) return true;
  if (sup === "number" && isNumberLiteralText(sub)) return true;
  if (sup === "bigint" && isBigIntLiteralText(sub)) return true;
  if (sup === "boolean" && (sub === "true" || sub === "false")) return true;
  return false;
}

function isParamTypeCompatible(baseType, curType) {
  const base = stripOuterParens(baseType);
  const cur = stripOuterParens(curType);
  if (base === cur) return true;
  if (cur === "any" || cur === "unknown") return true;
  if (base === "never") return true;
  if (isPrimitiveSubtype(base, cur)) return true;

  const baseUnion = splitTopLevel(base, "|").map(stripOuterParens);
  const curUnion = splitTopLevel(cur, "|").map(stripOuterParens);
  if (baseUnion.length > 1 || curUnion.length > 1) {
    return baseUnion.every(bPart => curUnion.some(cPart => isParamTypeCompatible(bPart, cPart)));
  }

  const baseInter = splitTopLevel(base, "&").map(stripOuterParens);
  const curInter = splitTopLevel(cur, "&").map(stripOuterParens);
  if (baseInter.length > 1 || curInter.length > 1) {
    return curInter.every(cPart => baseInter.some(bPart => isParamTypeCompatible(bPart, cPart)));
  }

  const baseGen = parseGenericInstantiation(base);
  const curGen = parseGenericInstantiation(cur);
  if (baseGen && curGen && baseGen.name === curGen.name && baseGen.args.length === curGen.args.length) {
    return baseGen.args.every((bArg, idx) => isParamTypeCompatible(bArg, curGen.args[idx]));
  }

  const baseObj = parseInlineObjectType(base);
  const curObj = parseInlineObjectType(cur);
  if (baseObj && curObj) {
    for (const [k, bProp] of Object.entries(baseObj)) {
      if (!Object.hasOwn(curObj, k)) return false;
      const cProp = curObj[k];
      if (bProp.optional && !cProp.optional) return false;
      if (!isParamTypeCompatible(bProp.type, cProp.type)) return false;
    }
    for (const [k, cProp] of Object.entries(curObj)) {
      if (!Object.hasOwn(baseObj, k) && !cProp.optional) return false;
    }
    return true;
  }

  return false;
}

function isReturnTypeCompatible(baseType, curType) {
  const base = stripOuterParens(baseType);
  const cur = stripOuterParens(curType);
  if (base === cur) return true;
  if (base === "any" || base === "unknown") return true;
  if (cur === "never") return true;
  if (isPrimitiveSubtype(cur, base)) return true;

  const baseUnion = splitTopLevel(base, "|").map(stripOuterParens);
  const curUnion = splitTopLevel(cur, "|").map(stripOuterParens);
  if (baseUnion.length > 1 || curUnion.length > 1) {
    return curUnion.every(cPart => baseUnion.some(bPart => isReturnTypeCompatible(bPart, cPart)));
  }

  const baseInter = splitTopLevel(base, "&").map(stripOuterParens);
  const curInter = splitTopLevel(cur, "&").map(stripOuterParens);
  if (baseInter.length > 1 || curInter.length > 1) {
    return baseInter.every(bPart => curInter.some(cPart => isReturnTypeCompatible(bPart, cPart)));
  }

  const baseGen = parseGenericInstantiation(base);
  const curGen = parseGenericInstantiation(cur);
  if (baseGen && curGen && baseGen.name === curGen.name && baseGen.args.length === curGen.args.length) {
    if (baseGen.name === "Promise" || baseGen.name === "PromiseLike" || baseGen.name === "Readonly" || baseGen.name === "ReadonlyArray") {
      return baseGen.args.every((bArg, idx) => isReturnTypeCompatible(bArg, curGen.args[idx]));
    }
  }

  const baseObj = parseInlineObjectType(base);
  const curObj = parseInlineObjectType(cur);
  if (baseObj && curObj) {
    for (const [k, bProp] of Object.entries(baseObj)) {
      if (!Object.hasOwn(curObj, k)) return false;
      const cProp = curObj[k];
      if (!bProp.optional && cProp.optional) return false;
      if (!bProp.readonly && cProp.readonly) return false;
      if (!isReturnTypeCompatible(bProp.type, cProp.type)) return false;
    }
    return true;
  }

  return false;
}

function getParamAtPosition(params, index) {
  if (index < params.length && !params[index].rest) {
    return params[index];
  }
  for (let i = 0; i <= Math.min(index, params.length - 1); i += 1) {
    if (params[i].rest) return params[i];
  }
  return null;
}

function areTsParamsCompatible(baseParams, curParams) {
  for (let i = 0; i < baseParams.length; i += 1) {
    const bp = baseParams[i];
    if (bp.rest) {
      const restCovering = curParams.slice(i);
      const curRest = curParams.find((p, idx) => idx <= i && p.rest);
      if (curRest) {
        if (!isParamTypeCompatible(bp.type, curRest.type)) return false;
      } else {
        if (restCovering.length === 0 || !restCovering.some(p => p.rest)) return false;
        for (const cp of restCovering) {
          if (!isParamTypeCompatible(bp.type, cp.type)) return false;
        }
      }
      continue;
    }

    const cp = getParamAtPosition(curParams, i);
    if (!cp) return false;
    if (bp.optional && !cp.optional && !cp.rest) {
      if (!isParamTypeCompatible(`${bp.type} | undefined`, cp.type)) return false;
    } else if (!isParamTypeCompatible(bp.type, cp.type)) {
      return false;
    }
  }
  return true;
}

function areTsTypeParamsCompatible(baseTypeParams, curTypeParams) {
  const baseList = baseTypeParams ?? [];
  const curList = curTypeParams ?? [];
  if (curList.length < baseList.length) return false;

  for (let i = 0; i < baseList.length; i += 1) {
    const btp = baseList[i];
    const ctp = curList[i];
    if (btp.constraint === null) {
      if (ctp.constraint !== null && ctp.constraint !== "unknown" && ctp.constraint !== "any") {
        return false;
      }
    } else if (ctp.constraint !== null && !isParamTypeCompatible(btp.constraint, ctp.constraint)) {
      return false;
    }
  }

  for (let j = baseList.length; j < curList.length; j += 1) {
    if (!curList[j].hasDefault) return false;
  }

  return true;
}

function isTypePredicateCompatible(basePred, curPred) {
  if (!basePred) return true;
  if (!curPred) return false;
  if (basePred.kind !== curPred.kind) return false;
  if (basePred.parameterIndex !== curPred.parameterIndex) return false;
  if (basePred.type === null) return true;
  if (curPred.type === null) return false;
  return isReturnTypeCompatible(basePred.type, curPred.type);
}

function isTsCallArityAndParamsCompatible(baseSig, curSig) {
  if (curSig.minArgs > baseSig.minArgs) return false;
  if (curSig.maxArgs !== null && (baseSig.maxArgs === null || curSig.maxArgs < baseSig.maxArgs)) return false;
  if (!areTsTypeParamsCompatible(baseSig.typeParams, curSig.typeParams)) return false;
  return areTsParamsCompatible(baseSig.params, curSig.params);
}

function isTsSignatureCompatible(baseSig, curSig, checkAsync) {
  if (!checkAsync && CTOR_ACCESS_RANK[curSig.access] < CTOR_ACCESS_RANK[baseSig.access]) return false;
  if (!isTsCallArityAndParamsCompatible(baseSig, curSig)) return false;
  if (checkAsync) {
    if (baseSig.asyncMode !== curSig.asyncMode) return false;
    if (!isReturnTypeCompatible(baseSig.returnType, curSig.returnType)) return false;
    if (!isTypePredicateCompatible(baseSig.typePredicate, curSig.typePredicate)) return false;
  }
  return true;
}

function sameTsSignatureShape(a, b, checkAsync) {
  return (
    a.minArgs === b.minArgs &&
    a.maxArgs === b.maxArgs &&
    (!checkAsync || a.asyncMode === b.asyncMode) &&
    (checkAsync || a.access === b.access) &&
    JSON.stringify(a.params) === JSON.stringify(b.params) &&
    JSON.stringify(a.typeParams ?? []) === JSON.stringify(b.typeParams ?? []) &&
    (!checkAsync || a.returnType === b.returnType) &&
    (!checkAsync || JSON.stringify(a.typePredicate ?? null) === JSON.stringify(b.typePredicate ?? null))
  );
}

function areAritiesOverlapping(a, b) {
  const maxA = a.maxArgs === null ? Number.POSITIVE_INFINITY : a.maxArgs;
  const maxB = b.maxArgs === null ? Number.POSITIVE_INFINITY : b.maxArgs;
  return Math.max(a.minArgs, b.minArgs) <= Math.min(maxA, maxB);
}

function areObviouslyDisjointPrimitives(typeA, typeB) {
  const prims = new Set(["string", "number", "boolean", "bigint", "symbol", "null", "undefined"]);
  const a = stripOuterParens(typeA);
  const b = stripOuterParens(typeB);
  const aKind = isStringLiteralText(a) ? "string" : isNumberLiteralText(a) ? "number" : (a === "true" || a === "false") ? "boolean" : prims.has(a) ? a : null;
  const bKind = isStringLiteralText(b) ? "string" : isNumberLiteralText(b) ? "number" : (b === "true" || b === "false") ? "boolean" : prims.has(b) ? b : null;
  return Boolean(aKind && bKind && aKind !== bKind);
}

function areParamsObviouslyDisjoint(paramsA, paramsB) {
  const len = Math.min(paramsA.length, paramsB.length);
  for (let i = 0; i < len; i += 1) {
    if (paramsA[i].rest || paramsB[i].rest) break;
    if (areObviouslyDisjointPrimitives(paramsA[i].type, paramsB[i].type)) return true;
  }
  return false;
}

function formatTsSig(sig, checkAsync) {
  const max = sig.maxArgs === null ? "∞" : String(sig.maxArgs);
  const prefix = checkAsync ? `${sig.asyncMode} ` : `${sig.access} `;
  const paramList = sig.params.map(p => `${p.rest ? "..." : ""}${p.type}${p.optional && !p.rest ? "?" : ""}`).join(", ");
  const ret = checkAsync ? ` => ${sig.returnType}` : "";
  return `${prefix}(${paramList}) [${sig.minArgs}..${max}]${ret}`;
}

function compareTsSignatures(ref, baseSigs, curSigs, breaking, additive, { checkAsync = true } = {}) {
  const baseList = Array.isArray(baseSigs) ? baseSigs : [];
  const curList = Array.isArray(curSigs) ? curSigs : [];
  let hadBreaking = false;

  const curToBaseIndex = curList.map(curSig => {
    const exactIdx = baseList.findIndex(baseSig => sameTsSignatureShape(baseSig, curSig, checkAsync));
    if (exactIdx !== -1) return exactIdx;
    return baseList.findIndex(baseSig => isTsSignatureCompatible(baseSig, curSig, checkAsync));
  });

  for (let i = 0; i < baseList.length; i += 1) {
    const baseSig = baseList[i];
    const matchIdx = curList.findIndex(curSig => isTsSignatureCompatible(baseSig, curSig, checkAsync));
    if (matchIdx === -1) {
      hadBreaking = true;
      breaking.push(`TS incompatible signature on ${ref}: baseline ${formatTsSig(baseSig, checkAsync)} has no compatible current signature`);
      continue;
    }

    for (let k = 0; k < matchIdx; k += 1) {
      const earlierCur = curList[k];
      if (isTsSignatureCompatible(baseSig, earlierCur, checkAsync)) continue;
      const intercepts = isTsCallArityAndParamsCompatible(baseSig, earlierCur);
      const invertedLaterOverload =
        curToBaseIndex[k] > i &&
        areAritiesOverlapping(baseSig, earlierCur) &&
        !areParamsObviouslyDisjoint(baseSig.params, earlierCur.params);

      if (intercepts || invertedLaterOverload) {
        hadBreaking = true;
        breaking.push(
          `TS overload order shadowed on ${ref}: baseline overload #${i + 1} (${formatTsSig(baseSig, checkAsync)}) is shadowed by earlier overload #${k + 1} (${formatTsSig(earlierCur, checkAsync)})`,
        );
        break;
      }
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

function compareTsTypeParams(ref, baseTypeParams, curTypeParams, breaking, additive) {
  const baseList = baseTypeParams ?? [];
  const curList = curTypeParams ?? [];
  if (!areTsTypeParamsCompatible(baseList, curList)) {
    breaking.push(`TS generic type parameters narrowed/incompatible on ${ref}`);
    return;
  }
  if (curList.length > baseList.length) {
    additive.push(`TS optional generic type parameter added on ${ref}`);
  }
}

function compareTsIndexSignatures(ref, baseIndices, curIndices, breaking, additive, { rejectNewRequired = true } = {}) {
  const baseMap = new Map((baseIndices ?? []).map(i => [i.keyType, i]));
  const curMap = new Map((curIndices ?? []).map(i => [i.keyType, i]));

  for (const [keyType, baseIdx] of [...baseMap.entries()].sort((a, b) => compareCodeUnit(a[0], b[0]))) {
    const curIdx = curMap.get(keyType);
    if (!curIdx) {
      breaking.push(`TS index signature removed: ${ref}[${keyType}]`);
      continue;
    }
    if (!baseIdx.readonly && curIdx.readonly) {
      breaking.push(`TS index signature became readonly: ${ref}[${keyType}]`);
    } else if (baseIdx.readonly && !curIdx.readonly) {
      additive.push(`TS index signature relaxed readonly -> mutable: ${ref}[${keyType}]`);
    }
    const readOk = isReturnTypeCompatible(baseIdx.valueType, curIdx.valueType);
    const writeRequired = !baseIdx.readonly || rejectNewRequired;
    const writeOk = !writeRequired || isParamTypeCompatible(baseIdx.valueType, curIdx.valueType);
    if (!readOk || !writeOk) {
      breaking.push(`TS index signature value type changed incompatibly on ${ref}[${keyType}]: ${baseIdx.valueType} -> ${curIdx.valueType}`);
    }
  }

  for (const keyType of [...curMap.keys()].sort(compareCodeUnit)) {
    if (!baseMap.has(keyType)) {
      additive.push(`TS index signature added: ${ref}[${keyType}]`);
    }
  }
}

function compareTsProperties(ref, baseProps, curProps, breaking, additive, { rejectNewRequired = false } = {}) {
  const baseMap = baseProps ?? {};
  const curMap = curProps ?? {};

  for (const propName of Object.keys(baseMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curMap, propName)) {
      breaking.push(`TS property removed: ${ref}.${propName}`);
      continue;
    }
    const baseProp = baseMap[propName];
    const curProp = curMap[propName];

    // P1-3: Both optional -> required AND required -> optional break consumers on exported/referenced types.
    if (baseProp.optional === true && curProp.optional === false) {
      breaking.push(`TS property narrowed optional -> required: ${ref}.${propName}`);
    } else if (baseProp.optional === false && curProp.optional === true) {
      breaking.push(`TS property changed required -> optional: ${ref}.${propName}`);
    }

    // P1-4: Mutable -> readonly breaks assignment consumers; readonly -> mutable is additive.
    if (baseProp.readonly === false && curProp.readonly === true) {
      breaking.push(`TS property became readonly: ${ref}.${propName}`);
    } else if (baseProp.readonly === true && curProp.readonly === false) {
      additive.push(`TS property relaxed readonly -> mutable: ${ref}.${propName}`);
    }

    if (baseProp.signatures || curProp.signatures) {
      if (baseProp.signatures && !curProp.signatures) {
        breaking.push(`TS callable property changed to non-callable: ${ref}.${propName}`);
      } else if (!baseProp.signatures && curProp.signatures) {
        breaking.push(`TS non-callable property changed to callable: ${ref}.${propName}`);
      } else {
        compareTsSignatures(`${ref}.${propName}`, baseProp.signatures, curProp.signatures, breaking, additive, {
          checkAsync: true,
        });
      }
      // P1-2: Recursively compare nested properties & index signatures on callable properties!
      if (baseProp.properties || curProp.properties) {
        compareTsProperties(`${ref}.${propName}`, baseProp.properties ?? {}, curProp.properties ?? {}, breaking, additive, {
          rejectNewRequired,
        });
      }
      if (baseProp.indexSignatures || curProp.indexSignatures) {
        compareTsIndexSignatures(`${ref}.${propName}`, baseProp.indexSignatures ?? [], curProp.indexSignatures ?? [], breaking, additive, {
          rejectNewRequired,
        });
      }
    } else if (baseProp.constructors || curProp.constructors) {
      if (baseProp.constructors && !curProp.constructors) {
        breaking.push(`TS constructable property changed to non-constructable: ${ref}.${propName}`);
      } else if (!baseProp.constructors && curProp.constructors) {
        breaking.push(`TS non-constructable property changed to constructable: ${ref}.${propName}`);
      } else {
        compareTsSignatures(`${ref}.${propName}.constructor`, baseProp.constructors, curProp.constructors, breaking, additive, {
          checkAsync: false,
        });
      }
      if (baseProp.properties || curProp.properties) {
        compareTsProperties(`${ref}.${propName}`, baseProp.properties ?? {}, curProp.properties ?? {}, breaking, additive, {
          rejectNewRequired,
        });
      }
    } else if (baseProp.type && curProp.type) {
      // Round 4 P1-D: Readable properties require covariant read compatibility (cur <: base);
      // mutable (!readonly) or structural interface/type properties also require write compatibility (base <: cur).
      const readOk = isReturnTypeCompatible(baseProp.type, curProp.type);
      const writeRequired = !baseProp.readonly || rejectNewRequired;
      const writeOk = !writeRequired || isParamTypeCompatible(baseProp.type, curProp.type);
      if (!readOk || !writeOk) {
        const reason = !readOk && !writeOk
          ? "changed incompatibly"
          : (!readOk ? "widened incompatibly for readers" : "narrowed incompatibly for writers");
        breaking.push(`TS property type ${reason} on ${ref}.${propName}: ${baseProp.type} -> ${curProp.type}`);
      }
    }
  }

  for (const propName of Object.keys(curMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseMap, propName)) {
      if (rejectNewRequired && curMap[propName].optional === false) {
        breaking.push(`TS required property added: ${ref}.${propName}`);
      } else {
        additive.push(`TS property added: ${ref}.${propName}`);
      }
    }
  }
}

function compareTsMethods(ref, baseMethods, curMethods, breaking, additive) {
  const baseMap = baseMethods ?? {};
  const curMap = curMethods ?? {};

  for (const methodName of Object.keys(baseMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curMap, methodName)) {
      breaking.push(`TS method removed: ${ref}.${methodName}`);
      continue;
    }
    const baseMethod = baseMap[methodName];
    const curMethod = curMap[methodName];
    if (baseMethod.optional === true && curMethod.optional === false) {
      breaking.push(`TS method narrowed optional -> required: ${ref}.${methodName}`);
    } else if (baseMethod.optional === false && curMethod.optional === true) {
      breaking.push(`TS method changed required -> optional: ${ref}.${methodName}`);
    }
    if (baseMethod.readonly === false && curMethod.readonly === true) {
      breaking.push(`TS method became readonly: ${ref}.${methodName}`);
    } else if (baseMethod.readonly === true && curMethod.readonly === false) {
      additive.push(`TS method relaxed readonly -> mutable: ${ref}.${methodName}`);
    }
    compareTsSignatures(`${ref}.${methodName}`, baseMethod.signatures, curMethod.signatures, breaking, additive, {
      checkAsync: true,
    });
    if (baseMethod.properties || curMethod.properties) {
      compareTsProperties(`${ref}.${methodName}`, baseMethod.properties ?? {}, curMethod.properties ?? {}, breaking, additive, {
        rejectNewRequired: false,
      });
    }
  }

  for (const methodName of Object.keys(curMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseMap, methodName)) {
      additive.push(`TS method added: ${ref}.${methodName}`);
    }
  }
}

function compareTsMembers(ref, baseMembers, curMembers, breaking, additive) {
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
}

function isUnionVariantCompatible(baseVar, curVar) {
  if (curVar.kind === "type" && (curVar.type === "any" || curVar.type === "unknown")) return true;
  if (baseVar.kind !== curVar.kind) return false;
  if (baseVar.kind === "type") {
    return isParamTypeCompatible(baseVar.type, curVar.type);
  }
  if (baseVar.kind === "callable") {
    const trialBreaking = [];
    const trialAdditive = [];
    compareTsSignatures("variant", baseVar.signatures, curVar.signatures, trialBreaking, trialAdditive, {
      checkAsync: true,
    });
    compareTsProperties("variant", baseVar.properties ?? {}, curVar.properties ?? {}, trialBreaking, trialAdditive, {
      rejectNewRequired: true,
    });
    compareTsIndexSignatures("variant", baseVar.indexSignatures ?? [], curVar.indexSignatures ?? [], trialBreaking, trialAdditive);
    return trialBreaking.length === 0;
  }
  const trialBreaking = [];
  const trialAdditive = [];
  compareTsProperties("variant", baseVar.properties, curVar.properties, trialBreaking, trialAdditive, {
    rejectNewRequired: true,
  });
  compareTsIndexSignatures("variant", baseVar.indexSignatures ?? [], curVar.indexSignatures ?? [], trialBreaking, trialAdditive);
  return trialBreaking.length === 0;
}

function formatUnionVariant(variant) {
  if (variant.kind === "type") return variant.type;
  if (variant.kind === "callable") return `callable(${variant.signatures.map(s => formatTsSig(s, true)).join(" | ")})`;
  const props = Object.entries(variant.properties)
    .map(([k, v]) => `${k}${v.optional ? "?" : ""}: ${v.type ?? "callable"}`)
    .join("; ");
  return `{ ${props} }`;
}

function typeAliasToUnionVariants(sym) {
  if (Array.isArray(sym.union)) return sym.union;
  if (Array.isArray(sym.signatures) && sym.signatures.length > 0) {
    return [{
      kind: "callable",
      signatures: sym.signatures,
      ...(sym.properties ? { properties: sym.properties } : {}),
      ...(sym.indexSignatures ? { indexSignatures: sym.indexSignatures } : {}),
    }];
  }
  if (sym.properties || sym.indexSignatures) {
    return [{
      indexSignatures: sym.indexSignatures ?? [],
      kind: "object",
      properties: sym.properties ?? {},
    }];
  }
  if (typeof sym.type === "string" && sym.type.length > 0) {
    return [{ kind: "type", type: sym.type }];
  }
  return null;
}

function compareTsUnion(ref, baseUnion, curUnion, breaking, additive) {
  if (!Array.isArray(baseUnion) || baseUnion.length === 0 || !Array.isArray(curUnion) || curUnion.length === 0) {
    breaking.push(`TS incompatible type representation transition on ${ref}`);
    return;
  }

  let hadBreaking = false;
  for (const baseVar of baseUnion) {
    const matched = curUnion.some(curVar => isUnionVariantCompatible(baseVar, curVar));
    if (!matched) {
      hadBreaking = true;
      breaking.push(`TS union variant removed/narrowed on ${ref}: ${formatUnionVariant(baseVar)}`);
    }
  }

  if (!hadBreaking) {
    const baseKeys = new Set(baseUnion.map(v => JSON.stringify(sortKeysDeep(v))));
    for (const curVar of curUnion) {
      const key = JSON.stringify(sortKeysDeep(curVar));
      if (!baseKeys.has(key)) {
        additive.push(`TS union variant added/widened on ${ref}: ${formatUnionVariant(curVar)}`);
      }
    }
  }
}

function compareTsSymbol(ref, baseSym, curSym, breaking, additive) {
  if (baseSym.hasValue === true && curSym.hasValue === false) {
    breaking.push(`TS runtime value export removed (changed to type-only or ambient): ${ref}`);
  } else if (baseSym.hasValue === false && curSym.hasValue === true) {
    additive.push(`TS runtime value export added: ${ref}`);
  }

  if (baseSym.kind !== curSym.kind) {
    breaking.push(`TS kind changed on ${ref}: ${baseSym.kind} -> ${curSym.kind}`);
    return;
  }

  switch (baseSym.kind) {
    case "function":
      compareTsSignatures(ref, baseSym.signatures, curSym.signatures, breaking, additive, { checkAsync: true });
      if (baseSym.properties || curSym.properties) {
        compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive, { rejectNewRequired: false });
      }
      if (baseSym.methods || curSym.methods) {
        compareTsMethods(ref, baseSym.methods, curSym.methods, breaking, additive);
      }
      break;
    case "class":
      if (!baseSym.isAbstract && curSym.isAbstract) {
        breaking.push(`TS concrete class became abstract: ${ref}`);
      } else if (baseSym.isAbstract && !curSym.isAbstract) {
        additive.push(`TS abstract class became concrete: ${ref}`);
      }
      compareTsTypeParams(ref, baseSym.typeParams, curSym.typeParams, breaking, additive);
      compareTsSignatures(`${ref}.constructor`, baseSym.constructors, curSym.constructors, breaking, additive, {
        checkAsync: false,
      });
      compareTsIndexSignatures(ref, baseSym.indexSignatures, curSym.indexSignatures, breaking, additive, {
        rejectNewRequired: false,
      });
      compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive, { rejectNewRequired: false });
      compareTsMethods(ref, baseSym.methods, curSym.methods, breaking, additive);
      compareTsProperties(`${ref}[static]`, baseSym.staticProperties, curSym.staticProperties, breaking, additive, {
        rejectNewRequired: false,
      });
      compareTsMethods(`${ref}[static]`, baseSym.staticMethods, curSym.staticMethods, breaking, additive);
      break;
    case "interface":
      compareTsTypeParams(ref, baseSym.typeParams, curSym.typeParams, breaking, additive);
      compareTsIndexSignatures(ref, baseSym.indexSignatures, curSym.indexSignatures, breaking, additive, {
        rejectNewRequired: true,
      });
      compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive, { rejectNewRequired: true });
      if (baseSym.signatures || curSym.signatures) {
        if (baseSym.signatures && !curSym.signatures) {
          breaking.push(`TS interface call signature removed: ${ref}`);
        } else if (!baseSym.signatures && curSym.signatures) {
          breaking.push(`TS interface gained required call signature: ${ref}`);
        } else {
          compareTsSignatures(ref, baseSym.signatures, curSym.signatures, breaking, additive, { checkAsync: true });
        }
      }
      if (baseSym.constructors || curSym.constructors) {
        if (baseSym.constructors && !curSym.constructors) {
          breaking.push(`TS interface construct signature removed: ${ref}`);
        } else if (!baseSym.constructors && curSym.constructors) {
          breaking.push(`TS interface gained required construct signature: ${ref}`);
        } else {
          compareTsSignatures(`${ref}.constructor`, baseSym.constructors, curSym.constructors, breaking, additive, {
            checkAsync: false,
          });
        }
      }
      break;
    case "type": {
      compareTsTypeParams(ref, baseSym.typeParams, curSym.typeParams, breaking, additive);
      if (baseSym.union || curSym.union) {
        const baseAsUnion = typeAliasToUnionVariants(baseSym);
        const curAsUnion = typeAliasToUnionVariants(curSym);
        compareTsUnion(ref, baseAsUnion, curAsUnion, breaking, additive);
        break;
      }

      const baseHasStructural = Boolean(baseSym.properties || baseSym.indexSignatures || baseSym.signatures || baseSym.constructors);
      const curHasStructural = Boolean(curSym.properties || curSym.indexSignatures || curSym.signatures || curSym.constructors);
      if (baseHasStructural !== curHasStructural) {
        if (baseHasStructural && curSym.type && (curSym.type === "any" || curSym.type === "unknown")) {
          additive.push(`TS type alias widened on ${ref}: -> ${curSym.type}`);
        } else {
          breaking.push(`TS type alias representation changed incompatibly on ${ref}`);
        }
        break;
      }

      if (baseHasStructural) {
        compareTsProperties(ref, baseSym.properties ?? {}, curSym.properties ?? {}, breaking, additive, {
          rejectNewRequired: true,
        });
        compareTsIndexSignatures(ref, baseSym.indexSignatures ?? [], curSym.indexSignatures ?? [], breaking, additive);
        if (baseSym.signatures || curSym.signatures) {
          if (baseSym.signatures && !curSym.signatures) {
            breaking.push(`TS type alias call signature removed: ${ref}`);
          } else if (!baseSym.signatures && curSym.signatures) {
            breaking.push(`TS type alias gained required call signature: ${ref}`);
          } else {
            compareTsSignatures(ref, baseSym.signatures, curSym.signatures, breaking, additive, { checkAsync: true });
          }
        }
        if (baseSym.constructors || curSym.constructors) {
          if (baseSym.constructors && !curSym.constructors) {
            breaking.push(`TS type alias construct signature removed: ${ref}`);
          } else if (!baseSym.constructors && curSym.constructors) {
            breaking.push(`TS type alias gained required construct signature: ${ref}`);
          } else {
            compareTsSignatures(`${ref}.constructor`, baseSym.constructors, curSym.constructors, breaking, additive, {
              checkAsync: false,
            });
          }
        }
      } else if (baseSym.type && curSym.type && !isParamTypeCompatible(baseSym.type, curSym.type)) {
        breaking.push(`TS type alias changed incompatibly on ${ref}: ${baseSym.type} -> ${curSym.type}`);
      }
      break;
    }
    case "enum":
      compareTsMembers(ref, baseSym.members, curSym.members, breaking, additive);
      break;
    case "variable": {
      const hasObjectMembers = Boolean(baseSym.properties || baseSym.methods || baseSym.indexSignatures);
      if (baseSym.constructors || curSym.constructors) {
        compareTsSignatures(`${ref}.constructor`, baseSym.constructors ?? [], curSym.constructors ?? [], breaking, additive, {
          checkAsync: false,
        });
      }
      if (hasObjectMembers) {
        compareTsProperties(ref, baseSym.properties ?? {}, curSym.properties ?? {}, breaking, additive, {
          rejectNewRequired: false,
        });
        compareTsMethods(ref, baseSym.methods ?? {}, curSym.methods ?? {}, breaking, additive);
        compareTsIndexSignatures(ref, baseSym.indexSignatures ?? [], curSym.indexSignatures ?? [], breaking, additive, {
          rejectNewRequired: false,
        });
      } else if (!isReturnTypeCompatible(baseSym.type, curSym.type)) {
        breaking.push(`TS variable type changed incompatibly on ${ref}: ${baseSym.type} -> ${curSym.type}`);
      }
      break;
    }
    case "namespace": {
      const baseExports = baseSym.exports ?? {};
      const curExports = curSym.exports ?? {};
      for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
        if (!Object.hasOwn(curExports, name)) {
          breaking.push(`TS export removed: ${ref}.${name}`);
        } else {
          compareTsSymbol(`${ref}.${name}`, baseExports[name], curExports[name], breaking, additive);
        }
      }
      for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
        if (!Object.hasOwn(baseExports, name)) {
          additive.push(`TS export added: ${ref}.${name}`);
        }
      }
      break;
    }
    default:
      break;
  }
}

const IMPLICIT_PYTHON_OBJECT_INIT = {
  acceptedArgs: [],
  hasKwargs: false,
  hasVarArgs: false,
  isAsync: false,
  maxPosArgs: 0,
  minPosArgs: 0,
  params: [],
  requiredKwOnlyArgs: [],
};

function comparePythonSignature(ref, baseSig, curSig, breaking, additive) {
  if (!baseSig || !curSig) {
    if (baseSig && !curSig) breaking.push(`Python signature missing on ${ref}`);
    return;
  }

  const startBreaking = breaking.length;

  if (Boolean(baseSig.isAsync) !== Boolean(curSig.isAsync)) {
    breaking.push(`Python async mismatch on ${ref}: ${Boolean(baseSig.isAsync)} -> ${Boolean(curSig.isAsync)}`);
  }

  if (baseSig.hasVarArgs && !curSig.hasVarArgs) {
    breaking.push(`Python variadic *args removed on ${ref}`);
  } else if (baseSig.maxPosArgs === null && curSig.maxPosArgs !== null) {
    breaking.push(`Python variadic *args removed on ${ref} (maxPosArgs null -> ${curSig.maxPosArgs})`);
  } else if (baseSig.maxPosArgs !== null && curSig.maxPosArgs !== null && curSig.maxPosArgs < baseSig.maxPosArgs) {
    breaking.push(`Python maxPosArgs decreased on ${ref}: ${baseSig.maxPosArgs} -> ${curSig.maxPosArgs}`);
  }

  if (baseSig.hasKwargs && !curSig.hasKwargs) {
    breaking.push(`Python **kwargs removed on ${ref}`);
  }

  const basePos = baseSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw");
  const curPos = curSig.params.filter(p => p.kind === "posonly" || p.kind === "pos_or_kw");
  const baseKw = new Map(baseSig.params.filter(p => p.kind === "kwonly").map(p => [p.name, p]));
  const curKw = new Map(curSig.params.filter(p => p.kind === "kwonly").map(p => [p.name, p]));
  const curPosOrKw = new Map(curSig.params.filter(p => p.kind === "pos_or_kw").map(p => [p.name, p]));

  for (let i = 0; i < curPos.length; i += 1) {
    const cp = curPos[i];
    if (cp.hasDefault) continue;
    if (i < baseSig.minPosArgs) continue;
    const promotedFromReqKw = cp.kind === "pos_or_kw" && baseKw.get(cp.name)?.hasDefault === false;
    if (!promotedFromReqKw) {
      breaking.push(`Python new required positional parameter on ${ref}: ${cp.name}`);
    }
  }

  for (let i = 0; i < basePos.length; i += 1) {
    const bp = basePos[i];
    const cp = curPos[i];
    if (!cp) {
      if (!curSig.hasVarArgs) {
        breaking.push(`Python positional parameter removed on ${ref} at index ${i}: ${bp.name}`);
      } else if (bp.kind === "pos_or_kw" && !curSig.hasKwargs && !curKw.has(bp.name)) {
        breaking.push(`Python keyword-addressable positional parameter removed on ${ref}: ${bp.name}`);
      }
      continue;
    }

    if (bp.kind === "pos_or_kw" && cp.kind === "posonly") {
      breaking.push(`Python parameter narrowed pos_or_kw -> posonly on ${ref}: ${bp.name}`);
    } else if (bp.kind === "posonly" && cp.kind === "pos_or_kw" && baseSig.hasKwargs) {
      breaking.push(`Python posonly parameter widened to pos_or_kw alongside **kwargs on ${ref}: ${cp.name}`);
    } else if (bp.kind === "pos_or_kw" && cp.name !== bp.name) {
      breaking.push(`Python positional parameter renamed/reordered on ${ref} at index ${i}: ${bp.name} -> ${cp.name}`);
    }

    if (bp.hasDefault && !cp.hasDefault) {
      breaking.push(`Python parameter narrowed optional -> required on ${ref}: ${bp.name}`);
    }
  }

  for (const [name, cp] of curKw) {
    if (!cp.hasDefault) {
      const bp = baseKw.get(name);
      if (!bp || bp.hasDefault) {
        breaking.push(`Python new required kw-only arg on ${ref}: ${name}`);
      }
    }
  }

  for (const [name, bp] of baseKw) {
    const curMatch = curKw.get(name) ?? curPosOrKw.get(name);
    if (!curMatch) {
      if (!curSig.hasKwargs) {
        breaking.push(`Python kw-only arg removed on ${ref}: ${name}`);
      }
    } else if (bp.hasDefault && !curMatch.hasDefault) {
      breaking.push(`Python kw-only arg narrowed optional -> required on ${ref}: ${name}`);
    }
  }

  if (!curSig.hasKwargs) {
    const curAccepted = new Set(curSig.acceptedArgs);
    for (const arg of [...new Set(baseSig.acceptedArgs)].sort(compareCodeUnit)) {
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
  if (!baseSig.hasVarArgs && curSig.hasVarArgs) {
    additive.push(`Python *args added on ${ref}`);
  }
  if (!baseSig.hasKwargs && curSig.hasKwargs) {
    additive.push(`Python **kwargs added on ${ref}`);
  }
  for (let i = 0; i < Math.min(basePos.length, curPos.length); i += 1) {
    if (basePos[i].kind === "posonly" && curPos[i].kind === "pos_or_kw") {
      additive.push(`Python parameter widened posonly -> pos_or_kw on ${ref}: ${curPos[i].name}`);
    }
  }
  const baseReqKw = new Set(baseSig.requiredKwOnlyArgs);
  const curReqKw = new Set(curSig.requiredKwOnlyArgs);
  for (const arg of [...baseReqKw].sort(compareCodeUnit)) {
    if (!curReqKw.has(arg)) {
      additive.push(`Python kw-only arg relaxed/promoted on ${ref}: ${arg}`);
    }
  }
  const baseAccepted = new Set(baseSig.acceptedArgs);
  for (const arg of [...new Set(curSig.acceptedArgs)].sort(compareCodeUnit)) {
    if (!baseAccepted.has(arg) && !curReqKw.has(arg)) {
      additive.push(`Python accepted arg added on ${ref}: ${arg}`);
    }
  }
}

function comparePythonFields(ref, baseFields, curFields, breaking, additive, { rejectNewRequired = true } = {}) {
  const baseMap = baseFields ?? {};
  const curMap = curFields ?? {};

  for (const name of Object.keys(baseMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curMap, name)) {
      breaking.push(`Python field removed: ${ref}.${name}`);
    } else if (baseMap[name].optional === true && curMap[name].optional === false) {
      breaking.push(`Python field narrowed optional -> required: ${ref}.${name}`);
    } else if (baseMap[name].optional === false && curMap[name].optional === true) {
      breaking.push(`Python field changed required -> optional: ${ref}.${name}`);
    }
  }

  for (const name of Object.keys(curMap).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseMap, name)) {
      if (rejectNewRequired && curMap[name].optional === false) {
        breaking.push(`Python required field added: ${ref}.${name}`);
      } else {
        additive.push(`Python optional field added: ${ref}.${name}`);
      }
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

  if (baseSym.kind === "typed_dict") {
    comparePythonFields(ref, baseSym.fields, curSym.fields, breaking, additive, { rejectNewRequired: true });
    return;
  }

  if (baseSym.kind === "class") {
    if (baseSym.init || curSym.init) {
      comparePythonSignature(
        `${ref}.__init__`,
        baseSym.init ?? IMPLICIT_PYTHON_OBJECT_INIT,
        curSym.init ?? IMPLICIT_PYTHON_OBJECT_INIT,
        breaking,
        additive,
      );
    }

    const baseProps = new Set(baseSym.properties ?? []);
    const curProps = new Set(curSym.properties ?? []);
    for (const prop of [...baseProps].sort(compareCodeUnit)) {
      if (!curProps.has(prop)) {
        breaking.push(`Python @property removed: ${ref}.${prop}`);
      }
    }
    for (const prop of [...curProps].sort(compareCodeUnit)) {
      if (!baseProps.has(prop)) {
        additive.push(`Python @property added: ${ref}.${prop}`);
      }
    }

    if (baseSym.fields || curSym.fields) {
      comparePythonFields(ref, baseSym.fields, curSym.fields, breaking, additive, { rejectNewRequired: false });
    }

    const baseMethods = baseSym.methods ?? {};
    const curMethods = curSym.methods ?? {};
    for (const methodName of Object.keys(baseMethods).sort(compareCodeUnit)) {
      if (!Object.hasOwn(curMethods, methodName)) {
        breaking.push(`Python method removed: ${ref}.${methodName}`);
      } else {
        comparePythonSignature(`${ref}.${methodName}`, baseMethods[methodName], curMethods[methodName], breaking, additive);
      }
    }
    for (const methodName of Object.keys(curMethods).sort(compareCodeUnit)) {
      if (!Object.hasOwn(baseMethods, methodName)) {
        additive.push(`Python method added: ${ref}.${methodName}`);
      }
    }
  }
}

export function compareApiSurfaces(baseline, current) {
  validateApiSurface(baseline, "baseline", { allowEmpty: false });
  validateApiSurface(current, "current", { allowEmpty: true });

  const breaking = [];
  const additive = [];

  const baseSubpaths = baseline.typescript.subpaths;
  const curSubpaths = current.typescript.subpaths;

  for (const subpath of Object.keys(baseSubpaths).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curSubpaths, subpath)) {
      breaking.push(`TS subpath removed: ${subpath}`);
      continue;
    }
    const baseSub = baseSubpaths[subpath];
    const curSub = curSubpaths[subpath];
    if (baseSub.hasRuntime && !curSub.hasRuntime) {
      breaking.push(`TS subpath runtime export condition removed: ${subpath}`);
    } else if (!baseSub.hasRuntime && curSub.hasRuntime) {
      additive.push(`TS subpath runtime export condition added: ${subpath}`);
    }
    if (baseSub.hasTypes && !curSub.hasTypes) {
      breaking.push(`TS subpath types export condition removed: ${subpath}`);
    } else if (!baseSub.hasTypes && curSub.hasTypes) {
      additive.push(`TS subpath types export condition added: ${subpath}`);
    }

    const curCondSet = new Set(curSub.conditions);
    for (const cond of baseSub.conditions) {
      if (cond === "types") continue;
      if (!curCondSet.has(cond) && !curCondSet.has("default")) {
        breaking.push(`TS subpath condition "${cond}" removed: ${subpath}`);
      }
    }

    const baseExports = baseSub.exports;
    const curExports = curSub.exports;
    for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
      if (!Object.hasOwn(curExports, name)) {
        breaking.push(`TS export removed: ${subpath}#${name}`);
      } else {
        compareTsSymbol(`${subpath}#${name}`, baseExports[name], curExports[name], breaking, additive);
      }
    }
    for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
      if (!Object.hasOwn(baseExports, name)) {
        additive.push(`TS export added: ${subpath}#${name}`);
      }
    }
  }

  for (const subpath of Object.keys(curSubpaths).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseSubpaths, subpath)) {
      additive.push(`TS subpath added: ${subpath}`);
    }
  }

  // P1-8: Compare published JSON & wildcard JSON exports
  const baseJson = baseline.typescript.jsonExports;
  const curJson = current.typescript.jsonExports;
  for (const subpath of Object.keys(baseJson).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curJson, subpath)) {
      breaking.push(`TS JSON export subpath removed: ${subpath}`);
      continue;
    }
    const baseFiles = new Set(baseJson[subpath].files);
    const curFiles = new Set(curJson[subpath].files);
    for (const file of [...baseFiles].sort(compareCodeUnit)) {
      if (!curFiles.has(file)) {
        breaking.push(`TS JSON export file removed: ${subpath} (${file})`);
      }
    }
    for (const file of [...curFiles].sort(compareCodeUnit)) {
      if (!baseFiles.has(file)) {
        additive.push(`TS JSON export file added: ${subpath} (${file})`);
      }
    }
  }
  for (const subpath of Object.keys(curJson).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseJson, subpath)) {
      additive.push(`TS JSON export subpath added: ${subpath}`);
    }
  }

  // P1-1: Compare non-exported/private referenced types reachable from public APIs.
  // If a previously private referenced type was promoted to a public export, compare against the promoted export
  // instead of falsely reporting removal (and still catch breaking mutations during promotion).
  const baseRefs = baseline.typescript.referencedTypes;
  const curRefs = current.typescript.referencedTypes;
  for (const refKey of Object.keys(baseRefs).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curRefs, refKey)) {
      const hashIdx = refKey.lastIndexOf("#");
      const symName = hashIdx >= 0 ? refKey.slice(hashIdx + 1) : refKey;
      const promotedTargets = [];
      for (const sp of Object.keys(curSubpaths).sort(compareCodeUnit)) {
        if (Object.hasOwn(curSubpaths[sp].exports, symName)) {
          promotedTargets.push(curSubpaths[sp].exports[symName]);
        }
      }
      if (promotedTargets.length > 0) {
        const anyCompatible = promotedTargets.some(target => {
          const trialBreaking = [];
          compareTsSymbol(`[ref]${refKey}`, baseRefs[refKey], target, trialBreaking, []);
          return trialBreaking.length === 0;
        });
        if (!anyCompatible) {
          compareTsSymbol(`[ref]${refKey}`, baseRefs[refKey], promotedTargets[0], breaking, additive);
        }
      } else {
        breaking.push(`TS referenced type removed: ${refKey}`);
      }
    } else {
      compareTsSymbol(`[ref]${refKey}`, baseRefs[refKey], curRefs[refKey], breaking, additive);
    }
  }
  for (const refKey of Object.keys(curRefs).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseRefs, refKey)) {
      additive.push(`TS referenced type added: ${refKey}`);
    }
  }

  const baseModules = baseline.python.modules;
  const curModules = current.python.modules;

  for (const modName of Object.keys(baseModules).sort(compareCodeUnit)) {
    if (!Object.hasOwn(curModules, modName)) {
      breaking.push(`Python module removed: ${modName}`);
      continue;
    }
    const baseExports = baseModules[modName].exports;
    const curExports = curModules[modName].exports;
    for (const name of Object.keys(baseExports).sort(compareCodeUnit)) {
      if (!Object.hasOwn(curExports, name)) {
        breaking.push(`Python export removed: ${modName}.${name}`);
      } else {
        comparePythonSymbol(`${modName}.${name}`, baseExports[name], curExports[name], breaking, additive);
      }
    }
    for (const name of Object.keys(curExports).sort(compareCodeUnit)) {
      if (!Object.hasOwn(baseExports, name)) {
        additive.push(`Python export added: ${modName}.${name}`);
      }
    }
  }

  for (const modName of Object.keys(curModules).sort(compareCodeUnit)) {
    if (!Object.hasOwn(baseModules, modName)) {
      additive.push(`Python module added: ${modName}`);
    }
  }

  return {
    additive,
    breaking,
    ok: breaking.length === 0,
  };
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

  let baseline;
  try {
    baseline = JSON.parse(readFileSync(resolvedBaseline, "utf8"));
    validateApiSurface(baseline, resolvedBaseline);
  } catch (error) {
    if (update && allowBreaking) {
      writeFileSync(resolvedBaseline, formatApiSurface(current), "utf8");
      return {
        additive: [],
        baseline: null,
        baselinePath: resolvedBaseline,
        breaking: [`Replaced invalid baseline via --allow-breaking: ${error instanceof Error ? error.message : String(error)}`],
        current,
        exitCode: 0,
        ok: true,
        updated: true,
      };
    }
    throw error;
  }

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
