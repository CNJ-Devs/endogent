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

    # In Python functools.partial, binding any positional-or-keyword param by keyword
    # makes it and all subsequent pos_or_kw params keyword-only and drops *args.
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
    return names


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

    # Sequential symbol table: each entry is (kind_tag, payload)
    # kind_tag in: "def", "class_raw", "var", "alias", "reexport", "external"
    bindings = {}
    authored_names = set()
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
    required_names = {"Required"}
    not_required_names = {"NotRequired"}
    annotated_names = {"Annotated"}
    classvar_names = {"ClassVar"}
    local_td_classes = {}

    for node in tree.body:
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
        elif isinstance(node, ast.FunctionDef):
            bindings[node.name] = ("def", {
                "kind": "function",
                "signature": extract_signature(node, strip_receiver=False),
            })
            authored_names.add(node.name)
        elif isinstance(node, ast.AsyncFunctionDef):
            bindings[node.name] = ("def", {
                "kind": "async_function",
                "signature": extract_signature(node, strip_receiver=False),
            })
            authored_names.add(node.name)
        elif isinstance(node, ast.ClassDef):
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
                if isinstance(t, ast.Name):
                    if t.id == "__all__":
                        raise ValueError(f"{path}: deleting __all__ is unsupported")
                    bindings.pop(t.id, None)
                    authored_names.discard(t.id)
                    local_td_classes.pop(t.id, None)
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) and t.value.id == "__all__":
                    raise ValueError(f"{path}: subscript assignment to __all__ is unsupported")
            names = []
            for target in node.targets:
                names.extend(collect_target_names(target))
            if "__all__" in names:
                explicit_all = eval_string_seq(node.value, path)
                handled_all_ids.add(id(node))
            for name in names:
                if name == "__all__":
                    continue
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
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
            if name == "__all__":
                if node.value is None:
                    raise ValueError(f"{path}: uninitialized __all__ annotation is unsupported")
                explicit_all = eval_string_seq(node.value, path)
                handled_all_ids.add(id(node))
            else:
                authored_names.add(name)
                if node.value is not None:
                    parsed_alias = parse_partial_expr(node.value, partial_names, functools_modules)
                    if parsed_alias is not None:
                        bindings[name] = ("alias", parsed_alias)
                    else:
                        bindings[name] = ("var", {"kind": "variable"})
                elif name not in bindings:
                    bindings[name] = ("var", {"kind": "variable"})
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            if node.target.id == "__all__":
                if not isinstance(node.op, ast.Add) or explicit_all is None:
                    raise ValueError(f"{path}: unsupported __all__ augmented assignment")
                explicit_all = explicit_all + eval_string_seq(node.value, path)
                handled_all_ids.add(id(node))
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            fn = node.value.func
            if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "__all__":
                if explicit_all is None:
                    raise ValueError(f"{path}: __all__.{fn.attr}() called before __all__ definition")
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

    check_unhandled_all_mutations(tree, path, handled_all_ids)

    return {
        "authored_names": authored_names,
        "bindings": bindings,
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

    def resolve_class_raw(mod_name, sym_name, seen):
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

function collectConditionTargets(target, activeCondition = "default", out = []) {
  if (typeof target === "string") {
    out.push({ condition: activeCondition, target });
    return out;
  }
  if (!isPlainObject(target)) return out;
  for (const [key, val] of Object.entries(target)) {
    if (val === null) continue;
    const cond = key === "types" || key === "import" || key === "require" || key === "default" ? key : activeCondition;
    collectConditionTargets(val, cond, out);
  }
  return out;
}

function normalizeExportsMap(exportsField) {
  if (typeof exportsField === "string") return { ".": exportsField };
  if (!isPlainObject(exportsField)) {
    throw new Error("package.json must declare an exports field");
  }
  const keys = Object.keys(exportsField);
  if (keys.length === 0) return {};
  if (keys.every(key => !key.startsWith("."))) {
    return { ".": exportsField };
  }
  return exportsField;
}

function buildEmittedPathMaps(repoRoot, parsedConfig) {
  const outDirRel = parsedConfig.options.outDir
    ? relative(repoRoot, parsedConfig.options.outDir).replaceAll("\\", "/")
    : "dist";
  const rootDirRel = parsedConfig.options.rootDir
    ? relative(repoRoot, parsedConfig.options.rootDir).replaceAll("\\", "/")
    : "src";
  const outPrefix = outDirRel ? `${outDirRel.replace(/\/+$/, "")}/` : "";
  const rootAbs = rootDirRel ? resolve(repoRoot, rootDirRel) : resolve(repoRoot);
  const emitsDeclaration = parsedConfig.options.declaration !== false;

  const jsMap = new Map();
  const dtsMap = new Map();
  const jsonMap = new Map();

  for (const fileName of parsedConfig.fileNames) {
    const absPath = resolve(fileName);
    const relFromRoot = relative(rootAbs, absPath).replaceAll("\\", "/");
    if (relFromRoot.startsWith("../") || relFromRoot === "..") continue;

    if (relFromRoot.endsWith(".json")) {
      jsonMap.set(outPrefix + relFromRoot, absPath);
      continue;
    }
    if (/\.(?:d\.ts|d\.mts|d\.cts)$/.test(relFromRoot)) continue;

    if (relFromRoot.endsWith(".mts")) {
      const stem = relFromRoot.slice(0, -4);
      jsMap.set(`${outPrefix}${stem}.mjs`, absPath);
      if (emitsDeclaration) dtsMap.set(`${outPrefix}${stem}.d.mts`, absPath);
    } else if (relFromRoot.endsWith(".cts")) {
      const stem = relFromRoot.slice(0, -4);
      jsMap.set(`${outPrefix}${stem}.cjs`, absPath);
      if (emitsDeclaration) dtsMap.set(`${outPrefix}${stem}.d.cts`, absPath);
    } else if (relFromRoot.endsWith(".tsx")) {
      const stem = relFromRoot.slice(0, -4);
      jsMap.set(`${outPrefix}${stem}.js`, absPath);
      if (emitsDeclaration) dtsMap.set(`${outPrefix}${stem}.d.ts`, absPath);
    } else if (relFromRoot.endsWith(".ts")) {
      const stem = relFromRoot.slice(0, -3);
      jsMap.set(`${outPrefix}${stem}.js`, absPath);
      if (emitsDeclaration) dtsMap.set(`${outPrefix}${stem}.d.ts`, absPath);
    }
  }

  return { dtsMap, jsMap, jsonMap };
}

function wildcardMatches(pattern, candidate) {
  const idx = pattern.indexOf("*");
  if (idx === -1) return pattern === candidate;
  const prefix = pattern.slice(0, idx);
  const suffix = pattern.slice(idx + 1);
  return candidate.startsWith(prefix) && candidate.endsWith(suffix) && candidate.length >= prefix.length + suffix.length;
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

function isDefaultLibSymbol(prop) {
  const declarations = prop.getDeclarations() ?? [];
  if (declarations.length === 0) return false;
  return declarations.every(decl => {
    const fileName = decl.getSourceFile().fileName.replaceAll("\\", "/");
    return fileName.includes("/typescript/lib/lib.") || /\/lib\.[^/]+\.d\.ts$/.test(fileName);
  });
}

function extractPropertyMap(type, checker, { skipDefaultLib = false, skipPrototype = false } = {}) {
  const properties = {};
  for (const prop of checker.getPropertiesOfType(type)) {
    const name = prop.getName();
    if (skipPrototype && name === "prototype") continue;
    if (!isPublicMemberSymbol(prop)) continue;
    if (skipDefaultLib && isDefaultLibSymbol(prop)) continue;

    const optional = Boolean(prop.flags & ts.SymbolFlags.Optional);
    const rawType = checker.getTypeOfSymbol(prop);
    const effectiveType = optional ? checker.getNonNullableType(rawType) : rawType;
    const callSigs = checker.getSignaturesOfType(effectiveType, ts.SignatureKind.Call);

    if (callSigs.length > 0 && !(prop.flags & ts.SymbolFlags.GetAccessor)) {
      properties[name] = {
        optional,
        signatures: extractCallSignatures(callSigs, checker),
      };
    } else {
      properties[name] = {
        optional,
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
      properties[name] = {
        optional,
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
    const callSigs = isPlainObjectLikeType(branch, checker)
      ? checker.getSignaturesOfType(branch, ts.SignatureKind.Call)
      : [];
    const constructSigs = isPlainObjectLikeType(branch, checker)
      ? checker.getSignaturesOfType(branch, ts.SignatureKind.Construct)
      : [];
    const props = isPlainObjectLikeType(branch, checker)
      ? extractPropertyMap(branch, checker, { skipDefaultLib: callSigs.length > 0 || constructSigs.length > 0, skipPrototype: callSigs.length > 0 })
      : {};

    if (callSigs.length > 0) {
      variant = {
        kind: "callable",
        signatures: extractCallSignatures(callSigs, checker),
        ...(Object.keys(props).length > 0 ? { properties: props } : {}),
      };
    } else if (Object.keys(props).length > 0) {
      variant = { kind: "object", properties: props };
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

function aliasChainHasRuntimeValue(symbol, checker, seen = new Set(), runtimeCache = new Map()) {
  if (!symbol || seen.has(symbol)) return false;
  seen.add(symbol);

  if (symbol.flags & ts.SymbolFlags.Alias) {
    const declarations = symbol.getDeclarations() ?? [];
    if (declarations.length > 0 && declarations.every(isTypeOnlyDeclaration)) {
      return false;
    }

    // Check module re-export/import hops through intermediate SourceFiles (catches P2-G `export type *`).
    let checkedModuleHop = false;
    for (const decl of declarations) {
      if (isTypeOnlyDeclaration(decl)) continue;
      if (ts.isExportSpecifier(decl) && decl.parent?.parent?.moduleSpecifier) {
        checkedModuleHop = true;
        const targetModSym = checker.getSymbolAtLocation(decl.parent.parent.moduleSpecifier);
        const targetDecl = targetModSym?.valueDeclaration;
        if (targetDecl && ts.isSourceFile(targetDecl)) {
          const importedName = decl.propertyName ? decl.propertyName.text : decl.name.text;
          const targetValues = collectRuntimeValueExportNames(targetDecl, checker, new Set(), runtimeCache);
          if (targetValues.has(importedName)) return true;
        }
      } else if (ts.isImportSpecifier(decl) && decl.parent?.parent?.parent?.moduleSpecifier) {
        checkedModuleHop = true;
        const targetModSym = checker.getSymbolAtLocation(decl.parent.parent.parent.moduleSpecifier);
        const targetDecl = targetModSym?.valueDeclaration;
        if (targetDecl && ts.isSourceFile(targetDecl)) {
          const importedName = decl.propertyName ? decl.propertyName.text : decl.name.text;
          const targetValues = collectRuntimeValueExportNames(targetDecl, checker, new Set(), runtimeCache);
          if (targetValues.has(importedName)) return true;
        }
      } else if (ts.isNamespaceExport(decl) && decl.parent?.moduleSpecifier) {
        return true;
      } else if (ts.isNamespaceImport(decl) && decl.parent?.parent?.moduleSpecifier) {
        return true;
      }
    }
    if (checkedModuleHop) return false;

    const next = checker.getImmediateAliasedSymbol?.(symbol) ?? checker.getAliasedSymbol(symbol);
    if (!next || next === symbol) return false;
    return aliasChainHasRuntimeValue(next, checker, seen, runtimeCache);
  }

  return Boolean(symbol.flags & ts.SymbolFlags.Value);
}

function collectRuntimeValueExportNames(sourceFile, checker, visited = new Set(), runtimeCache = new Map()) {
  if (!sourceFile) return new Set();
  if (runtimeCache.has(sourceFile.fileName)) return runtimeCache.get(sourceFile.fileName);
  if (visited.has(sourceFile.fileName)) return new Set();
  visited.add(sourceFile.fileName);

  const names = new Set();
  const modSym = checker.getSymbolAtLocation(sourceFile);
  if (modSym?.exports) {
    modSym.exports.forEach((sym, rawKey) => {
      const name = String(rawKey);
      if (name === "__export") return;
      if (aliasChainHasRuntimeValue(sym, checker, new Set(), runtimeCache)) {
        names.add(name);
      }
    });
  }

  for (const stmt of sourceFile.statements) {
    if (!ts.isExportDeclaration(stmt) || stmt.exportClause || !stmt.moduleSpecifier) continue;
    if (stmt.isTypeOnly) continue;
    const targetModSym = checker.getSymbolAtLocation(stmt.moduleSpecifier);
    const targetDecl = targetModSym?.valueDeclaration;
    if (targetDecl && ts.isSourceFile(targetDecl)) {
      for (const name of collectRuntimeValueExportNames(targetDecl, checker, visited, runtimeCache)) {
        if (name !== "default") names.add(name);
      }
    }
  }

  runtimeCache.set(sourceFile.fileName, names);
  return names;
}

function extractTsSymbol(exportSymbol, checker, hasValue, seenNamespaces = new Set(), runtimeCache = new Map()) {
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
      if (Object.keys(properties).length > 0) entry.properties = properties;
      if (Object.keys(methods).length > 0) entry.methods = methods;
    }
    return entry;
  }

  if (flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule)) {
    const exports = {};
    if (!seenNamespaces.has(sym)) {
      seenNamespaces.add(sym);
      const decl = sym.valueDeclaration;
      const nsRuntimeValues = decl && ts.isSourceFile(decl)
        ? collectRuntimeValueExportNames(decl, checker, new Set(), runtimeCache)
        : null;
      for (const member of checker.getExportsOfModule(sym)) {
        const memberHasValue = hasValue && (
          nsRuntimeValues
            ? nsRuntimeValues.has(member.getName())
            : aliasChainHasRuntimeValue(member, checker, new Set(), runtimeCache)
        );
        exports[member.getName()] = extractTsSymbol(member, checker, memberHasValue, seenNamespaces, runtimeCache);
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
    const properties = isPlainObjectLikeType(type, checker)
      ? extractPropertyMap(type, checker, { skipDefaultLib: callSigs.length > 0 || constructSigs.length > 0 })
      : {};

    const entry = {
      hasValue,
      kind: "type",
      typeParams,
    };
    const hasProps = Object.keys(properties).length > 0;
    if (hasProps) entry.properties = properties;
    if (callSigs.length > 0) entry.signatures = extractCallSignatures(callSigs, checker);
    if (constructSigs.length > 0) entry.constructors = extractConstructorSignatures(constructSigs, checker);
    if (!hasProps && callSigs.length === 0 && constructSigs.length === 0) {
      entry.type = formatType(type, checker, { inTypeAlias: true });
    }
    return entry;
  }

  return { hasValue, kind: "variable", type: "unknown" };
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

  const { dtsMap, jsMap, jsonMap } = buildEmittedPathMaps(root, parsedConfig);
  const subpathEntries = [];

  for (const subpath of Object.keys(exportsMap).sort(compareCodeUnit)) {
    const rawTarget = exportsMap[subpath];
    if (rawTarget === null) continue;
    const condTargets = collectConditionTargets(rawTarget);
    if (condTargets.length === 0) {
      throw new Error(`Export subpath "${subpath}" has no resolvable entry target`);
    }

    let tsSource = null;
    let hasRuntime = false;
    let hasTypes = false;
    let sawJsonRuntime = false;
    const conditions = new Set();
    let onlyJsonOrAsset = true;

    for (const { condition, target } of condTargets) {
      const normalized = target.replace(/^\.\//, "");
      if (/\.(?:css|svg|png|wasm|txt|md)$/i.test(normalized)) {
        continue;
      }

      if (normalized.endsWith(".json")) {
        if (normalized.includes("*")) {
          const matched = [...jsonMap.keys()].some(candidate => wildcardMatches(normalized, candidate));
          if (!matched) {
            throw new Error(
              `Wildcard JSON export subpath "${subpath}" (${condition}) -> "${target}" matches no JSON source files in ${tsconfigPath}`,
            );
          }
        } else {
          const existsEmitted = jsonMap.has(normalized);
          const existsDirect = existsSync(resolve(root, normalized));
          if (!existsEmitted && !existsDirect) {
            throw new Error(
              `JSON export subpath "${subpath}" (${condition}) -> "${target}" does not exist in emitted build outputs or repository`,
            );
          }
          if (condition !== "types") {
            sawJsonRuntime = true;
          }
        }
        continue;
      }

      onlyJsonOrAsset = false;
      if (normalized.includes("*")) {
        throw new Error(`Cannot statically resolve wildcard TypeScript export subpath "${subpath}" (${condition}) -> "${target}"`);
      }

      if (condition === "types") {
        const resolvedSource = dtsMap.get(normalized);
        if (!resolvedSource) {
          throw new Error(
            `Export subpath "${subpath}" (types) -> "${target}" does not match any declaration file emitted by ${tsconfigPath}`,
          );
        }
        if (tsSource && tsSource !== resolvedSource) {
          throw new Error(`Export subpath "${subpath}" has mismatched targets (${tsSource} vs ${resolvedSource})`);
        }
        tsSource = resolvedSource;
        hasTypes = true;
        conditions.add("types");
      } else {
        const resolvedSource = jsMap.get(normalized);
        if (!resolvedSource) {
          throw new Error(
            `Export subpath "${subpath}" (${condition}) -> "${target}" does not match any JavaScript file emitted by ${tsconfigPath}`,
          );
        }
        if (tsSource && tsSource !== resolvedSource) {
          throw new Error(`Export subpath "${subpath}" has mismatched targets (${tsSource} vs ${resolvedSource})`);
        }
        tsSource = resolvedSource;
        hasRuntime = true;
        conditions.add(condition);
      }
    }

    if (onlyJsonOrAsset) continue;
    if (sawJsonRuntime && tsSource) {
      throw new Error(`Export subpath "${subpath}" mixes TypeScript declaration target (${tsSource}) with JSON runtime target`);
    }
    if (!tsSource) {
      throw new Error(`Export subpath "${subpath}" resolved to no TypeScript source file`);
    }
    subpathEntries.push({
      conditions: [...conditions].sort(compareCodeUnit),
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
  const runtimeCache = new Map();

  const subpaths = {};
  for (const { subpath, sourcePath, conditions, hasRuntime, hasTypes } of subpathEntries) {
    const sourceFile = program.getSourceFile(sourcePath);
    if (!sourceFile) {
      throw new Error(`TypeScript program did not load source file ${sourcePath} for export subpath "${subpath}"`);
    }
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    const runtimeValues = collectRuntimeValueExportNames(sourceFile, checker, new Set(), runtimeCache);
    const exports = {};
    if (moduleSymbol) {
      for (const exp of checker.getExportsOfModule(moduleSymbol)) {
        const exportName = exp.getName();
        exports[exportName] = extractTsSymbol(exp, checker, runtimeValues.has(exportName), new Set(), runtimeCache);
      }
    }
    subpaths[subpath] = {
      conditions,
      exports: sortKeysDeep(exports),
      hasRuntime,
      hasTypes,
    };
  }

  return { subpaths: sortKeysDeep(subpaths) };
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
    const hasSigs = Object.hasOwn(prop, "signatures");
    const hasType = Object.hasOwn(prop, "type");
    assertValid(hasSigs || hasType, `${pCtx} must declare either type or signatures`);
    if (hasSigs) {
      assertValid(Array.isArray(prop.signatures) && prop.signatures.length > 0, `${pCtx}.signatures must be non-empty array`);
      prop.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${pCtx}.signatures[${i}]`));
    }
    if (hasType) {
      assertValid(typeof prop.type === "string" && prop.type.length > 0, `${pCtx}.type must be non-empty string`);
    }
  }
}

function validateTsMethodMap(methods, ctx) {
  assertValid(isPlainObject(methods), `${ctx} must be an object`);
  for (const [name, method] of Object.entries(methods)) {
    const mCtx = `${ctx}.${name}`;
    assertValid(isPlainObject(method), `${mCtx} must be an object`);
    assertValid(typeof method.optional === "boolean", `${mCtx}.optional must be boolean`);
    assertValid(Array.isArray(method.signatures) && method.signatures.length > 0, `${mCtx}.signatures must be non-empty array`);
    method.signatures.forEach((sig, i) => validateTsCallSignature(sig, `${mCtx}.signatures[${i}]`));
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
      validateTsPropertyMap(sym.properties, `${ctx}.properties`);
      validateTsMethodMap(sym.methods, `${ctx}.methods`);
      validateTsPropertyMap(sym.staticProperties, `${ctx}.staticProperties`);
      validateTsMethodMap(sym.staticMethods, `${ctx}.staticMethods`);
      break;
    case "interface":
      validateTsTypeParams(sym.typeParams, ctx);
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
      const hasSigs = Object.hasOwn(sym, "signatures");
      const hasCtors = Object.hasOwn(sym, "constructors");
      const hasType = Object.hasOwn(sym, "type");
      assertValid(hasUnion || hasProps || hasSigs || hasCtors || hasType, `${ctx} must declare union, properties, signatures, constructors, or type`);

      if (hasUnion) {
        assertValid(Array.isArray(sym.union) && sym.union.length > 0, `${ctx}.union must be non-empty array`);
        sym.union.forEach((variant, i) => {
          const vCtx = `${ctx}.union[${i}]`;
          assertValid(isPlainObject(variant), `${vCtx} must be an object`);
          if (variant.kind === "object") {
            validateTsPropertyMap(variant.properties, `${vCtx}.properties`);
          } else if (variant.kind === "callable") {
            assertValid(Array.isArray(variant.signatures) && variant.signatures.length > 0, `${vCtx}.signatures must be non-empty array`);
            variant.signatures.forEach((sig, j) => validateTsCallSignature(sig, `${vCtx}.signatures[${j}]`));
            if (Object.hasOwn(variant, "properties")) validateTsPropertyMap(variant.properties, `${vCtx}.properties`);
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
  assertValid(isPlainObject(surface.python) && isPlainObject(surface.python.modules), `${label}.python.modules must be an object`);

  const tsSubpathEntries = Object.entries(surface.typescript.subpaths);
  const pyModuleEntries = Object.entries(surface.python.modules);
  if (!allowEmpty) {
    assertValid(
      tsSubpathEntries.length > 0 || pyModuleEntries.length > 0,
      `${label} must declare at least one TypeScript subpath or Python module`,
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
    const withoutReadonly = entry.startsWith("readonly ") ? entry.slice(9).trim() : entry;
    // Bail on index signatures, call signatures, or method shorthand
    if (withoutReadonly.startsWith("[") || withoutReadonly.startsWith("(") || withoutReadonly.startsWith("<")) {
      return null;
    }
    // Find first top-level colon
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
    props[key] = { optional, type: propType };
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

  // Map each current signature to its earliest exact/compatible baseline index (for inversion detection).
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

    // Check whether any earlier overload k < matchIdx shadows baseSig with a weaker/incompatible contract.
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
    if (baseProp.optional === true && curProp.optional === false) {
      breaking.push(`TS property narrowed optional -> required: ${ref}.${propName}`);
    } else if (baseProp.optional === false && curProp.optional === true) {
      additive.push(`TS property widened required -> optional: ${ref}.${propName}`);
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
    } else if (baseProp.type && curProp.type && !isParamTypeCompatible(baseProp.type, curProp.type)) {
      breaking.push(`TS property type narrowed/changed on ${ref}.${propName}: ${baseProp.type} -> ${curProp.type}`);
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
      additive.push(`TS method widened required -> optional: ${ref}.${methodName}`);
    }
    compareTsSignatures(`${ref}.${methodName}`, baseMethod.signatures, curMethod.signatures, breaking, additive, {
      checkAsync: true,
    });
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
    return trialBreaking.length === 0;
  }
  const trialBreaking = [];
  const trialAdditive = [];
  compareTsProperties("variant", baseVar.properties, curVar.properties, trialBreaking, trialAdditive, {
    rejectNewRequired: true,
  });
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
    }];
  }
  if (sym.properties) {
    return [{ kind: "object", properties: sym.properties }];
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
    breaking.push(`TS runtime value export removed (changed to type-only): ${ref}`);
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
      compareTsProperties(ref, baseSym.properties, curSym.properties, breaking, additive, { rejectNewRequired: false });
      compareTsMethods(ref, baseSym.methods, curSym.methods, breaking, additive);
      compareTsProperties(`${ref}[static]`, baseSym.staticProperties, curSym.staticProperties, breaking, additive, {
        rejectNewRequired: false,
      });
      compareTsMethods(`${ref}[static]`, baseSym.staticMethods, curSym.staticMethods, breaking, additive);
      break;
    case "interface":
      compareTsTypeParams(ref, baseSym.typeParams, curSym.typeParams, breaking, additive);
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

      const baseHasStructural = Boolean(baseSym.properties || baseSym.signatures || baseSym.constructors);
      const curHasStructural = Boolean(curSym.properties || curSym.signatures || curSym.constructors);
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
      const hasObjectMembers = Boolean(baseSym.properties || baseSym.methods);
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

  // Check every required positional param in curPos: allowed only if already required positionally
  // at the same slot OR if it was previously a required kwonly arg promoted to pos_or_kw (P2-E).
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
      // P2-E: f(x, /, **kw) -> f(x, **kw) breaks f(1, x=2) with TypeError!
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
      additive.push(`Python field widened required -> optional: ${ref}.${name}`);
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
      // Constructor requirements for dataclass fields are enforced by `init` above;
      // non-init attributes (field(init=False)) are additive for callers.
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
