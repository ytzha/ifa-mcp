"""IFA physical-memory address auditing, without connecting to a PLC.

IFA FC03 and FC04 both address M words. Protocol areas are therefore not
independent storage spaces. All comparisons use M/I/Q and half-open bit ranges.
An inventory is supplied evidence, not proof of the currently downloaded PLC
program. This module never infers that a zero-valued address is free.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
import re
from typing import Any

from .codec import register_count


_ADDRESS = re.compile(r"^%([MIQ])([XBWD])(\d+)(?:\.(\d+))?$", re.IGNORECASE)
_LIMITS = {"M": 65536 * 16, "I": 65536, "Q": 65536}
_WIDTHS = {"X": 1, "B": 8, "W": 16, "D": 32}
_MAPPED_FIELDS = {"name", "type", "address", "area", "access", "count", "word_order",
                  "byte_order", "description", "plc_address", "plc_symbol", "binding"}
_PROJECT_FIELDS = {"coverage", "revision", "variables", "unresolved"}
_INVENTORY_FIELDS = {"name", "plc_address", "type", "count", "size_bits"}
_MAPPING_ADDRESS_FORMS = {"holding": r"%M[WD]\d+", "input": r"%M[WD]\d+",
                          "coil": r"%QX\d+\.[0-7]", "discrete": r"%IX\d+\.[0-7]"}
_MAX_CONFLICTS = 256


def _object(value: Any, fields: set[str], label: str) -> dict:
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be an object")
    extra = set(value) - fields
    if extra:
        raise ValueError(f"Unknown {label} fields: {sorted(extra)}")
    return value


def _integer(value: Any, low: int, high: int, label: str) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{label} must be an integer in [{low}, {high}]")
    return value


def _name(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 512 or value != value.strip():
        raise ValueError(f"{label} must be a nonblank string of at most 512 characters")
    return value


def normalize_plc_address(address: str, size_bits: int | None = None) -> dict:
    """Normalize an explicit IFA address to one M/I/Q half-open bit range.

    X notation indexes bytes plus a bit. B/W/D indexes bytes/words/doublewords.
    Explicit size_bits is the full occupied length, including arrays or known
    compiler padding. Unknown forms (including ML and indirect expressions) fail.
    """
    if not isinstance(address, str) or len(address) > 128:
        raise ValueError("PLC address must be a string such as %MW100 or %MX200.3")
    address = address.strip().upper()
    match = _ADDRESS.fullmatch(address)
    if match is None:
        raise ValueError(f"Unknown PLC address layout: {address!r}")
    space, kind, number, bit = match.groups()
    index = int(number)
    if kind == "X":
        if bit is None or not 0 <= int(bit) <= 7:
            raise ValueError("X addresses require a byte index and bit 0..7")
        start = index * 8 + int(bit)
    else:
        if bit is not None:
            raise ValueError("Only X addresses accept a .bit suffix")
        start = index * _WIDTHS[kind]
    length = _WIDTHS[kind] if size_bits is None else _integer(size_bits, 1, _LIMITS[space], "size_bits")
    if start + length > _LIMITS[space]:
        raise ValueError(f"{address} with {length} bits exceeds the documented {space} address space")
    return {"space": space, "start_bit": start, "end_bit": start + length, "reference": address}


def _intersection(a: dict, b: dict) -> dict | None:
    if a["space"] != b["space"]:
        return None
    start, end = max(a["start_bit"], b["start_bit"]), min(a["end_bit"], b["end_bit"])
    return {"space": a["space"], "start_bit": start, "end_bit": end} if start < end else None


def _ref(entry: dict) -> dict:
    return {key: entry[key] for key in ("name", "reference", "space", "start_bit", "end_bit") if key in entry}


def _mapping_entry(row: dict) -> tuple[dict, dict | None]:
    _object(row, _MAPPED_FIELDS, "mapped variable")
    name = _name(row.get("name"), "variable.name")
    data_type = _name(row.get("type"), f"{name}.type").upper()
    width = register_count(data_type)
    count = _integer(row.get("count", 1), 1, 65536, f"{name}.count")
    address = _integer(row.get("address"), 0, 65535, f"{name}.address")
    area = row.get("area", "holding")
    if area not in ("holding", "input", "coil", "discrete"):
        raise ValueError(f"{name}: unknown Modbus area")
    if row.get("access", "r") not in ("r", "rw"):
        raise ValueError(f"{name}: access must be r or rw")
    if area in ("input", "discrete") and row.get("access", "r") != "r":
        raise ValueError(f"{name}: input and discrete are read-only")
    binding = row.get("binding", "existing")
    if binding not in ("existing", "mirror"):
        raise ValueError(f"{name}: binding must be existing or mirror")
    symbol = row.get("plc_symbol")
    symbol = name if symbol is None else _name(symbol, f"{name}.plc_symbol")
    for order in ("word_order", "byte_order"):
        if row.get(order, "big") not in ("big", "little"):
            raise ValueError(f"{name}: {order} must be big or little")
    if not isinstance(row.get("description", ""), str):
        raise ValueError(f"{name}: description must be a string")
    if area in ("coil", "discrete"):
        if data_type != "BOOL":
            raise ValueError(f"{name}: coil/discrete require BOOL")
        space, start, size = ("Q" if area == "coil" else "I"), address, count
    else:
        space, start, size = "M", address * 16, count * width * 16
    entry = {"name": name, "plc_symbol": symbol, "binding": binding,
             "type": data_type, "count": count, "area": area, "address": address,
             "space": space, "start_bit": start, "end_bit": start + size,
             "reference": f"{area}[{address}:{address + (count if area in ('coil', 'discrete') else count * width)}]"}
    if entry["end_bit"] > _LIMITS[space]:
        return entry, {"scope": "mapping", "kind": "address_overflow", "left": _ref(entry),
                       "message": f"{name}: full variable span exceeds {space} memory"}
    if row.get("plc_address") is not None:
        entry["plc_address"] = row["plc_address"]
        try:
            plc = normalize_plc_address(row["plc_address"], size)
        except ValueError as exc:
            return entry, {"scope": "mapping", "kind": "invalid_plc_address", "left": _ref(entry),
                           "message": str(exc), "plc_address": row["plc_address"]}
        if re.fullmatch(_MAPPING_ADDRESS_FORMS[area], plc["reference"]) is None:
            return entry, {"scope": "mapping", "kind": "plc_address_kind_mismatch", "left": _ref(entry),
                           "right": {"name": symbol, **plc},
                           "message": f"{name}: register mappings require MW/MD; coil requires QX; discrete requires IX. Bit/byte storage is not a whole register"}
        if (plc["space"], plc["start_bit"]) != (space, start):
            return entry, {"scope": "mapping", "kind": "plc_address_mismatch", "left": _ref(entry),
                           "right": {"name": symbol, **plc},
                           "message": f"{name}: PLC address and Modbus PDU address refer to different physical memory"}
    return entry, None


def _inventory_entry(row: dict) -> tuple[dict | None, str | None]:
    _object(row, _INVENTORY_FIELDS, "project variable")
    name = _name(row.get("name"), "project variable.name")
    count = _integer(row.get("count", 1), 1, 1048576, f"{name}.count")
    data_type = row.get("type")
    if data_type is not None:
        data_type = _name(data_type, f"{name}.type").upper()
    explicit = "size_bits" in row
    size = _integer(row["size_bits"], 1, 1048576, f"{name}.size_bits") if explicit else None
    nominal = None
    if data_type in ("BYTE", "SINT", "USINT"):
        nominal = count * 8
    elif data_type == "BOOL":
        if not explicit and count != 1:
            return None, f"{name}: BOOL array storage is unknown; supply compiler-derived total size_bits"
        if not explicit and not re.fullmatch(r"%[MIQ]X\d+\.[0-7]", str(row.get("plc_address", "")).strip(), re.IGNORECASE):
            return None, f"{name}: BOOL without explicit storage requires an X byte.bit address"
        nominal = count
    elif data_type is not None:
        try:
            nominal = register_count(data_type) * 16 * count
        except ValueError:
            pass
    if not explicit:
        if nominal is None:
            return None, f"{name}: unknown type/layout; supply compiler-derived total size_bits"
        size = nominal
    elif nominal is not None and size < nominal:
        return None, f"{name}: supplied size_bits is smaller than the declared type/count"
    try:
        interval = normalize_plc_address(row.get("plc_address"), size)
    except ValueError as exc:
        return None, f"{name}: {exc}"
    return {"name": name, "type": data_type, "count": count, "explicit_size": explicit,
            **interval}, None


def _index(entries: list[dict]) -> dict:
    result = {}
    for space in ("M", "I", "Q"):
        ordered = sorted((entry for entry in entries if entry["space"] == space), key=lambda x: x["start_bit"])
        starts, max_ends, maximum = [], [], -1
        for entry in ordered:
            starts.append(entry["start_bit"])
            maximum = max(maximum, entry["end_bit"])
            max_ends.append(maximum)
        result[space] = (ordered, starts, max_ends)
    return result


def _overlaps(entry: dict, indexed: dict):
    ordered, starts, max_ends = indexed[entry["space"]]
    first = bisect_right(max_ends, entry["start_bit"])
    last = bisect_left(starts, entry["end_bit"])
    for other in ordered[first:last]:
        intersection = _intersection(entry, other)
        if intersection is not None:
            yield other, intersection


def audit_mapping(variables: list[dict], project_memory: dict | None = None) -> dict:
    """Check a map internally and against an explicitly supplied project snapshot.

    Invalid schemas raise ValueError. Address conflicts and unresolved project
    layout are returned as evidence. Existing bindings must match their source
    symbol; mirror bindings represent new allocation and cannot reuse occupancy.
    No inventory means ok only describes internal checking, never allocation safety.
    """
    if not isinstance(variables, list) or not 1 <= len(variables) <= 4096:
        raise ValueError("variables must contain 1..4096 entries")
    entries, conflicts, unresolved, warnings = [], [], [], []
    conflict_count = 0
    internal_ok = True

    def add_conflict(item: dict) -> None:
        nonlocal conflict_count, internal_ok
        conflict_count += 1
        if item["scope"] == "mapping":
            internal_ok = False
        if len(conflicts) < _MAX_CONFLICTS:
            conflicts.append(item)

    names = set()
    for row in variables:
        entry, error = _mapping_entry(row)
        if entry["name"] in names:
            raise ValueError(f"Duplicate mapping name: {entry['name']}")
        names.add(entry["name"])
        entries.append(entry)
        if error:
            add_conflict(error)
    indexed = _index(entries)
    positions = {id(entry): i for i, entry in enumerate(entries)}
    for entry in entries:
        for other, intersection in _overlaps(entry, indexed):
            if positions[id(other)] <= positions[id(entry)]:
                continue
            add_conflict({"scope": "mapping", "kind": "physical_overlap", "left": _ref(entry),
                          "right": _ref(other), "intersection": intersection,
                          "message": "Mapped variables overlap in IFA physical memory, regardless of function code"})

    project_status = "not_supplied"
    project_revision = None
    inventory = []
    if project_memory is None:
        warnings.append("No project memory inventory supplied: internal checks do not prove addresses are unused in the PLC project")
    else:
        _object(project_memory, _PROJECT_FIELDS, "project_memory")
        coverage = project_memory.get("coverage")
        if coverage not in ("partial", "complete"):
            raise ValueError("project_memory.coverage must be partial or complete")
        project_revision = _name(project_memory.get("revision"), "project_memory.revision")
        rows = project_memory.get("variables")
        if not isinstance(rows, list) or len(rows) > 20000:
            raise ValueError("project_memory.variables must be an array of at most 20000 entries")
        supplied_unresolved = project_memory.get("unresolved", [])
        if not isinstance(supplied_unresolved, list) or len(supplied_unresolved) > 4096:
            raise ValueError("project_memory.unresolved must be an array of at most 4096 strings")
        unresolved.extend(_name(x, "project_memory.unresolved item") for x in supplied_unresolved)
        by_name = {}
        for row in rows:
            item, issue = _inventory_entry(row)
            name = row["name"]
            if name in by_name:
                unresolved.append(f"{name}: duplicate project symbol; use unique complete symbol paths")
            if issue:
                unresolved.append(issue)
                by_name[name] = None
            else:
                inventory.append(item)
                by_name[name] = item
        inventory_index = _index(inventory)
        for entry in entries:
            symbol = entry["plc_symbol"]
            own = by_name.get(symbol)
            if entry["binding"] == "existing":
                if own is not None:
                    if re.fullmatch(_MAPPING_ADDRESS_FORMS[entry["area"]], own["reference"]) is None:
                        add_conflict({"scope": "project", "kind": "existing_symbol_address_kind_mismatch",
                                      "left": _ref(entry), "right": _ref(own),
                                      "message": "Source declaration must use MW/MD for registers, QX for coils or IX for discrete inputs; total size_bits does not change its address kind"})
                    same_range = all(own[k] == entry[k] for k in ("space", "start_bit", "end_bit"))
                    same_type = own["type"] is None or own["type"] == entry["type"]
                    same_count = own["type"] is None or own["count"] == entry["count"]
                    own_matches = same_range and same_type and same_count
                    if not own_matches:
                        add_conflict({"scope": "project", "kind": "existing_symbol_mismatch",
                                      "left": _ref(entry), "right": _ref(own),
                                      "mapped_type": entry["type"], "project_type": own["type"],
                                      "mapped_count": entry["count"], "project_count": own["count"],
                                      "message": "Existing binding must match the declared symbol's full physical range, type and count"})
                    if own["type"] is None:
                        unresolved.append(f"{entry['name']}: source symbol {symbol!r} has no type/count information sufficient to verify existing value decoding; total size_bits only establishes occupancy")
                    elif own["type"] == "BOOL" and entry["area"] in ("holding", "input"):
                        unresolved.append(f"{entry['name']}: native BOOL storage cannot be verified as whole-register 0/1 values from total size_bits; use a typed WORD/UINT mirror or a defined QX/IX bit mapping")
                elif symbol in by_name:
                    unresolved.append(f"{entry['name']}: source symbol {symbol!r} has unresolved storage")
                elif coverage == "complete":
                    add_conflict({"scope": "project", "kind": "existing_symbol_missing", "left": _ref(entry),
                                  "message": f"Source symbol {symbol!r} is absent from the supplied complete inventory"})
                else:
                    unresolved.append(f"{entry['name']}: source symbol {symbol!r} is absent from the partial inventory")
            elif coverage != "complete":
                unresolved.append(f"{entry['name']}: a partial inventory cannot establish space for a new mirror")
            for other, intersection in _overlaps(entry, inventory_index):
                if entry["binding"] == "existing" and other is own:
                    # Its own mismatched declaration already has a precise error.
                    continue
                add_conflict({"scope": "project", "kind": "project_overlap", "left": _ref(entry),
                              "right": _ref(other), "intersection": intersection,
                              "message": "New mirror overlaps existing occupancy" if entry["binding"] == "mirror"
                              else "Existing source also overlaps another declared project object"})
        if coverage == "partial":
            warnings.append("Project inventory is partial; unlisted variables, external address contracts and indirect accesses remain unknown")
        project_status = "checked_against_supplied_complete_inventory" if coverage == "complete" and not unresolved else "partial"
        warnings.append("Project revision and completeness are supplied metadata; no connection to the downloaded PLC program was performed")
    unresolved = list(dict.fromkeys(unresolved))
    warnings = list(dict.fromkeys(warnings))
    return {"ok": conflict_count == 0 and not unresolved, "internal_ok": internal_ok,
            "project_status": project_status, "project_revision": project_revision,
            "entries": entries, "conflicts": conflicts, "conflict_count": conflict_count,
            "conflicts_truncated": conflict_count > len(conflicts),
            "unresolved": unresolved, "warnings": warnings,
            "memory_model": "IFA M/I/Q physical memory; holding and input both reference M",
            "interval_convention": "[start_bit, end_bit)",
            "live_project_verified": False}
