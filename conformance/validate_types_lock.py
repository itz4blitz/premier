import json
import re
import hashlib
from pathlib import Path

SPEC_DIR = Path(__file__).resolve().parent.parent / "docs" / "specs"
SCHEMA_PATH = SPEC_DIR / "types-lock.v1.schema.json"
EXAMPLE_PATH = SPEC_DIR / "types-lock.v1.example.json"

schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
example = json.loads(EXAMPLE_PATH.read_text(encoding="utf-8"))

def resolve_ref(root, ref: str):
    if not ref.startswith("#/"):
        raise ValueError(f"Unsupported external $ref: {ref}")
    parts = ref[2:].split("/")
    cur = root
    for p in parts:
        p = p.replace("~1", "/").replace("~0", "~")
        cur = cur[p]
    return cur

def check_type(val, expected):
    if isinstance(expected, list):
        return any(check_type(val, t) for t in expected)
    if expected == "null":
        return val is None
    if expected == "boolean":
        return isinstance(val, bool)
    if expected == "integer":
        return isinstance(val, int) and not isinstance(val, bool)
    if expected == "number":
        return isinstance(val, (int, float)) and not isinstance(val, bool)
    if expected == "string":
        return isinstance(val, str)
    if expected == "array":
        return isinstance(val, list)
    if expected == "object":
        return isinstance(val, dict)
    return False

def validate(val, sch, root, path="$"):
    errors = []
    if isinstance(sch, bool):
        if not sch:
            errors.append(f"{path}: disallowed by false schema")
        return errors

    if "$ref" in sch:
        target = resolve_ref(root, sch["$ref"])
        errors.extend(validate(val, target, root, path))

    if "const" in sch:
        if val != sch["const"] or type(val) is not type(sch["const"]):
            errors.append(f"{path}: expected const {sch['const']!r}, got {val!r}")

    if "enum" in sch:
        if val not in sch["enum"]:
            errors.append(f"{path}: {val!r} not in enum {sch['enum']!r}")

    if "type" in sch:
        if not check_type(val, sch["type"]):
            errors.append(f"{path}: expected type {sch['type']}, got {type(val).__name__} ({val!r})")
            return errors

    if isinstance(val, str):
        if "minLength" in sch and len(val) < sch["minLength"]:
            errors.append(f"{path}: string len {len(val)} < minLength {sch['minLength']}")
        if "maxLength" in sch and len(val) > sch["maxLength"]:
            errors.append(f"{path}: string len {len(val)} > maxLength {sch['maxLength']}")
        if "pattern" in sch:
            if not re.search(sch["pattern"], val):
                errors.append(f"{path}: {val!r} does not match pattern {sch['pattern']!r}")

    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if "minimum" in sch and val < sch["minimum"]:
            errors.append(f"{path}: {val} < minimum {sch['minimum']}")
        if "maximum" in sch and val > sch["maximum"]:
            errors.append(f"{path}: {val} > maximum {sch['maximum']}")
        if "exclusiveMinimum" in sch and val <= sch["exclusiveMinimum"]:
            errors.append(f"{path}: {val} <= exclusiveMinimum {sch['exclusiveMinimum']}")

    if isinstance(val, list):
        if "minItems" in sch and len(val) < sch["minItems"]:
            errors.append(f"{path}: array len {len(val)} < minItems {sch['minItems']}")
        if "maxItems" in sch and len(val) > sch["maxItems"]:
            errors.append(f"{path}: array len {len(val)} > maxItems {sch['maxItems']}")
        if sch.get("uniqueItems"):
            seen = [json.dumps(x, sort_keys=True) for x in val]
            if len(seen) != len(set(seen)):
                errors.append(f"{path}: duplicate items violate uniqueItems")
        if "prefixItems" in sch:
            for idx, sub in enumerate(sch["prefixItems"]):
                if idx < len(val):
                    errors.extend(validate(val[idx], sub, root, f"{path}[{idx}]"))
        if "items" in sch:
            start = len(sch.get("prefixItems", []))
            for idx in range(start, len(val)):
                errors.extend(validate(val[idx], sch["items"], root, f"{path}[{idx}]"))

    if isinstance(val, dict):
        if "required" in sch:
            for req in sch["required"]:
                if req not in val:
                    errors.append(f"{path}: missing required property {req!r}")
        if "minProperties" in sch and len(val) < sch["minProperties"]:
            errors.append(f"{path}: object has {len(val)} props < minProperties {sch['minProperties']}")
        if "dependentRequired" in sch:
            for k, deps in sch["dependentRequired"].items():
                if k in val:
                    for d in deps:
                        if d not in val:
                            errors.append(f"{path}: property {k!r} requires {d!r}")
        props = sch.get("properties", {})
        pat_props = sch.get("patternProperties", {})
        add_props = sch.get("additionalProperties", True)
        for k, v in val.items():
            matched = False
            if k in props:
                matched = True
                errors.extend(validate(v, props[k], root, f"{path}.{k}"))
            for pat, sub in pat_props.items():
                if re.search(pat, k):
                    matched = True
                    errors.extend(validate(v, sub, root, f"{path}.{k}"))
            if not matched:
                if add_props is False:
                    errors.append(f"{path}: unexpected additional property {k!r}")
                elif isinstance(add_props, dict):
                    errors.extend(validate(v, add_props, root, f"{path}.{k}"))
        if "propertyNames" in sch:
            for k in val.keys():
                errors.extend(validate(k, sch["propertyNames"], root, f"{path}.<key:{k}>"))

    if "allOf" in sch:
        for i, sub in enumerate(sch["allOf"]):
            errors.extend(validate(val, sub, root, path))

    if "anyOf" in sch:
        sub_errs = [validate(val, sub, root, path) for sub in sch["anyOf"]]
        if not any(len(e) == 0 for e in sub_errs):
            errors.append(f"{path}: failed all anyOf branches (first branch: {sub_errs[0][:2]})")

    if "oneOf" in sch:
        sub_errs = [validate(val, sub, root, path) for sub in sch["oneOf"]]
        passes = sum(1 for e in sub_errs if len(e) == 0)
        if passes != 1:
            errors.append(f"{path}: expected exactly 1 oneOf match, got {passes} (branch0={sub_errs[0][:2]})")

    if "if" in sch:
        cond_errs = validate(val, sch["if"], root, path)
        if len(cond_errs) == 0 and "then" in sch:
            errors.extend(validate(val, sch["then"], root, path))
        elif len(cond_errs) > 0 and "else" in sch:
            errors.extend(validate(val, sch["else"], root, path))

    if "not" in sch:
        if len(validate(val, sch["not"], root, path)) == 0:
            errors.append(f"{path}: matched forbidden 'not' schema")

    return errors

errs = validate(example, schema, schema)
print(f"Schema validation errors: {len(errs)}")
for e in errs[:30]:
    print("  ERROR:", e)

# Also verify STIR internal typeId cross-references in example!
types_map = example.get("types", {})
print(f"Defined STIR types in example: {len(types_map)}")
print(f"Workflows: {list(example.get('workflows', {}).keys())}")
print(f"Cells: {list(example.get('cells', {}).keys())}")
print(f"RPCs: {list(example.get('rpc', {}).keys())}")
print(f"Events: {list(example.get('events', {}).keys())}")
print(f"Tables: {list(example.get('tables', {}).keys())}")

# Verify JCS integrity hash
def utf16_key(s: str):
    b = s.encode("utf-16-be")
    return [int.from_bytes(b[i:i+2], "big") for i in range(0, len(b), 2)]

def jcs(v):
    if v is None: return "null"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, int): return str(v)
    if isinstance(v, float): return str(int(v)) if v == int(v) else json.dumps(v)
    if isinstance(v, str): return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list): return "[" + ",".join(jcs(x) for x in v) + "]"
    if isinstance(v, dict):
        items = sorted(v.items(), key=lambda kv: utf16_key(kv[0]))
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + jcs(val) for k, val in items) + "}"
    raise TypeError(type(v))

without_int = {k: v for k, v in example.items() if k != "integrity"}
expected_int = "lock1:" + hashlib.sha256(jcs(without_int).encode("utf-8")).hexdigest()
assert example["integrity"] == expected_int, f"Integrity mismatch: {example['integrity']} != {expected_int}"
print(f"Integrity hash VERIFIED: {expected_int}")

# Walk all strings matching ^t1:[0-9a-f]{64}$ outside types keys and verify they exist in types_map
missing_refs = set()
def walk_refs(obj, key_path="$"):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if key_path == "$.types":
                walk_refs(v, f"{key_path}.{k}")
            else:
                walk_refs(v, f"{key_path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            walk_refs(v, f"{key_path}[{i}]")
    elif isinstance(obj, str):
        if re.fullmatch(r"t1:[0-9a-f]{64}", obj) and obj not in types_map:
            missing_refs.add((key_path, obj))

walk_refs(example)
print(f"Dangling t1:<sha256> refs: {len(missing_refs)}")
for m in sorted(missing_refs)[:10]:
    print("  MISSING REF:", m)

if errs or missing_refs:
    raise SystemExit(1)
print("ALL VALIDATIONS PASSED 100%!")
