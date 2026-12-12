"""Named variables on top of an explicitly supplied, zero-based address map.

There is no symbol discovery in Modbus. This file never guesses PLC addresses.
The operation lock prevents this process's writes interleaving with a sample.
Other Modbus clients and PLC tasks can still change memory at any time.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from fractions import Fraction
import hashlib
import json
import math
from pathlib import Path
import threading
import time
from typing import Any

from .addressing import audit_mapping
from .codec import decode_registers, encode_registers, register_count
from .modbus import ModbusError, ModbusTcpClient


class OperationCancelled(RuntimeError):
    """Host cancelled an operation; any already-sent request may still finish."""


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _int(value: Any, low: int, high: int, field: str) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{field} must be an integer in [{low}, {high}]")
    return value


def _seconds(value: Any, low: float, high: float, field: str) -> float:
    if type(value) not in (int, float) or not low <= value <= high or not math.isfinite(value):
        raise ValueError(f"{field} must be a finite number in [{low}, {high}]")
    return float(value)


def _known(obj: dict, allowed: set[str], label: str) -> None:
    if not isinstance(obj, dict):
        raise ValueError(f"{label} must be an object")
    extra = set(obj) - allowed
    if extra:
        raise ValueError(f"Unknown {label} fields: {sorted(extra)}")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON field: {key}")
        result[key] = value
    return result


def read_config_file(config_path: str | Path) -> tuple[dict, str]:
    text = Path(config_path).read_text(encoding="utf-8-sig")
    config = json.loads(text, object_pairs_hook=_unique_object,
                        parse_constant=lambda value: (_ for _ in ()).throw(
                            ValueError(f"Invalid JSON number: {value}")))
    _known(config, {"schema_version", "endpoint", "defaults", "variables", "project_memory", "debug_write_allowlist"}, "config")
    if type(config.get("schema_version")) is not int or config["schema_version"] != 1:
        raise ValueError("schema_version must be 1")
    defaults = config.get("defaults", {})
    _known(defaults, {"word_order", "byte_order"}, "defaults")
    for key in ("word_order", "byte_order"):
        if defaults.get(key, "big") not in ("big", "little"):
            raise ValueError(f"defaults.{key} must be big or little")
    return config, text


def audit_config_file(config_path: str | Path) -> dict:
    """Check a map without creating a socket or requiring a configured endpoint.

    A complete *supplied* inventory is still not an online PLC build identity.
    """
    config, text = read_config_file(config_path)
    rows = config.get("variables")
    report = audit_mapping(rows, config.get("project_memory"))
    report.update({"config_path": str(Path(config_path).resolve()),
                   "config_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                   "online_project_match": "not_verified",
                   "network_io_performed": False})
    return report


@dataclass(frozen=True)
class Variable:
    name: str
    type: str
    address: int
    area: str = "holding"
    access: str = "r"
    count: int = 1
    word_order: str = "big"
    byte_order: str = "big"
    description: str = ""
    plc_address: str | None = None
    plc_symbol: str | None = None
    binding: str = "existing"

    @property
    def width(self) -> int:
        return 1 if self.area in ("coil", "discrete") else register_count(self.type)

    @property
    def span(self) -> int:
        return self.count * self.width

    def decode(self, raw: list) -> Any:
        if self.area in ("coil", "discrete"):
            items = raw
        else:
            items = [decode_registers(raw[i:i+self.width], self.type, self.word_order,
                                      self.byte_order)
                     for i in range(0, self.span, self.width)]
        return items[0] if self.count == 1 else items

    def encode(self, value: Any) -> list:
        items = [value] if self.count == 1 else value
        if not isinstance(items, list) or len(items) != self.count:
            raise ValueError(f"{self.name} requires {self.count} values")
        if self.area in ("coil", "discrete"):
            if any(type(v) is not bool for v in items):
                raise ValueError(f"{self.name} requires boolean values")
            return items
        result = []
        for item in items:
            result.extend(encode_registers(item, self.type, self.word_order, self.byte_order))
        return result


class Runtime:
    def __init__(self, config_path: str | Path, *, loaded: tuple[dict, str] | None = None):
        self.path = Path(config_path).resolve()
        config, text = loaded if loaded is not None else read_config_file(self.path)
        endpoint = config.get("endpoint")
        _known(endpoint, {"host", "port", "unit_id", "timeout_s"}, "endpoint")
        host = endpoint.get("host")
        if not isinstance(host, str) or not host.strip() or host != host.strip():
            raise ValueError("Set endpoint.host to the IP selected in the IFA simulation panel")
        self.endpoint = {"host": host, "port": _int(endpoint.get("port", 502), 1, 65535, "port"),
                         "unit_id": _int(endpoint.get("unit_id", 1), 1, 255, "unit_id"),
                         "timeout_s": _seconds(endpoint.get("timeout_s", 1), .05, 5, "timeout_s")}
        defaults = config.get("defaults", {})
        _known(defaults, {"word_order", "byte_order"}, "defaults")
        for key in ("word_order", "byte_order"):
            if defaults.get(key, "big") not in ("big", "little"):
                raise ValueError(f"defaults.{key} must be big or little")
        rows = config.get("variables")
        if not isinstance(rows, list) or not 1 <= len(rows) <= 4096:
            raise ValueError("variables must contain 1..4096 entries")
        self.variables: dict[str, Variable] = {}
        for row in rows:
            _known(row, set(Variable.__dataclass_fields__), "variable")
            merged = {**defaults, **row}
            name = merged.get("name")
            if not isinstance(name, str) or not 1 <= len(name) <= 160 or name != name.strip():
                raise ValueError("Variable name must be a nonblank string of at most 160 characters")
            if name in self.variables:
                raise ValueError(f"Duplicate variable name: {name}")
            data_type = merged.get("type")
            if not isinstance(data_type, str):
                raise ValueError(f"{name}: type is required")
            merged["type"] = data_type.upper()
            register_count(merged["type"])
            _int(merged.get("address"), 0, 65535, f"{name}.address")
            _int(merged.get("count", 1), 1, 2000, f"{name}.count")
            variable = Variable(**merged)
            if variable.area not in ("holding", "input", "coil", "discrete"):
                raise ValueError(f"{name}: invalid area")
            if variable.access not in ("r", "rw"):
                raise ValueError(f"{name}: access must be r or rw")
            if variable.area in ("input", "discrete") and variable.access != "r":
                raise ValueError(f"{name}: input/discrete areas are read-only")
            if variable.area in ("coil", "discrete") and variable.type != "BOOL":
                raise ValueError(f"{name}: bit areas require BOOL")
            if variable.word_order not in ("big", "little") or variable.byte_order not in ("big", "little"):
                raise ValueError(f"{name}: word_order/byte_order must be big or little")
            if not isinstance(variable.description, str):
                raise ValueError(f"{name}: description must be a string")
            limit = (1968 if variable.access == "rw" else 2000) if variable.area in ("coil", "discrete") else (123 if variable.access == "rw" else 125)
            if variable.span > limit or variable.address + variable.span > 65536:
                raise ValueError(f"{name}: span exceeds one request or address space")
            self.variables[name] = variable
        self.mapping_report = audit_mapping([asdict(v) for v in self.variables.values()],
                                            config.get("project_memory"))
        if self.mapping_report["conflicts"] or self.mapping_report["unresolved"]:
            problems = self.mapping_report["conflicts"] + self.mapping_report["unresolved"]
            raise ValueError("Address map validation failed: " + json.dumps(problems[:8], ensure_ascii=False))
        if any(v.binding == "mirror" for v in self.variables.values()):
            raise ValueError("binding=mirror is an allocation proposal, not an existing PLC variable; "
                             "audit it offline, create the PLC variables, then refresh the inventory and use binding=existing")
        self.config_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
        self.client = ModbusTcpClient(host, self.endpoint["port"], self.endpoint["unit_id"],
                                      self.endpoint["timeout_s"])
        self.lock = threading.RLock()
        self._operation_state = threading.local()

    @contextmanager
    def operation(self, cancel_event: threading.Event):
        """Bind host cancellation to this worker thread without changing public calls.

        Cancellation is checked before each new protocol request. It cannot undo
        bytes already sent or an operation the PLC has already accepted.
        """
        previous = getattr(self._operation_state, "cancel_event", None)
        self._operation_state.cancel_event = cancel_event
        try:
            self._check_cancelled()
            yield
        finally:
            self._operation_state.cancel_event = previous

    def _check_cancelled(self) -> None:
        event = getattr(self._operation_state, "cancel_event", None)
        if event is not None and event.is_set():
            raise OperationCancelled("Operation cancelled; already-sent writes are not undone")

    def _pause(self, seconds: float) -> None:
        event = getattr(self._operation_state, "cancel_event", None)
        if event is None:
            time.sleep(seconds)
        elif event.wait(seconds):
            self._check_cancelled()

    def close(self) -> None:
        with self.lock:
            self.client.close()

    def describe(self) -> dict:
        return {"endpoint": self.endpoint, "config_path": str(self.path),
                "config_sha256": self.config_hash, "variable_count": len(self.variables),
                "socket_open": self.client.connected,
                "plc_running": "unknown; socket state is not PLC RUN state",
                "mapping_validation": {"internal_ok": self.mapping_report["internal_ok"],
                                       "project_status": self.mapping_report["project_status"],
                                       "online_project_match": "not_verified",
                                       "warnings": self.mapping_report["warnings"]}}

    def list_variables(self, contains: str = "") -> dict:
        if not isinstance(contains, str):
            raise ValueError("contains must be a string")
        return {"variables": [asdict(v) for v in self.variables.values()
                              if contains.lower() in v.name.lower()],
                "address_convention": "zero-based Modbus PDU address"}

    def _select(self, names: list[str]) -> list[Variable]:
        if not isinstance(names, list) or not 1 <= len(names) <= 64:
            raise ValueError("Supply 1..64 variable names")
        if any(not isinstance(n, str) for n in names) or len(set(names)) != len(names):
            raise ValueError("Variable names must be unique strings")
        missing = [name for name in names if name not in self.variables]
        if missing:
            raise ValueError(f"Unmapped variables: {missing}; add their verified addresses to the config")
        return [self.variables[name] for name in names]

    def read(self, names: list[str], *, max_windows: int | None = None) -> dict:
        with self.lock:
            return self._read(names, max_windows=max_windows)

    def _read(self, names: list[str], *, max_windows: int | None = None) -> dict:
        self._check_cancelled()
        selected = self._select(names)
        start = time.monotonic()
        began = timestamp()
        groups: list[dict] = []
        for v in sorted(selected, key=lambda item: (item.area, item.address)):
            limit = 2000 if v.area in ("coil", "discrete") else 125
            if groups and groups[-1]["area"] == v.area and groups[-1]["end"] == v.address and v.address + v.span - groups[-1]["address"] <= limit:
                groups[-1]["end"] = v.address + v.span
                groups[-1]["variables"].append(v)
            else:
                groups.append({"area": v.area, "address": v.address,
                               "end": v.address + v.span, "variables": [v]})
        if max_windows is not None and len(groups) > max_windows:
            raise ValueError(f"Read requires {len(groups)} windows (limit {max_windows}). Split the variable list.")
        values, raw, windows = {}, {}, []
        for group in groups:
            self._check_cancelled()
            read_started = timestamp()
            a, count, area = group["address"], group["end"] - group["address"], group["area"]
            if area in ("coil", "discrete"):
                block = self.client.read_bits(a, count, area)
            else:
                block = self.client.read_registers(a, count, area)
            read_finished = timestamp()
            for v in group["variables"]:
                first = v.address - a
                data = block[first:first + v.span]
                raw[v.name] = data
                values[v.name] = v.decode(data)
            windows.append({"area": area, "address": a, "count": count,
                            "started_at": read_started, "finished_at": read_finished})
        return {"values": {n: values[n] for n in names}, "raw": {n: raw[n] for n in names},
                "started_at": began, "finished_at": timestamp(),
                "duration_ms": round((time.monotonic() - start) * 1000, 3),
                "read_windows": windows, "atomic_plc_snapshot": False,
                "config_sha256": self.config_hash}

    def raw_read(self, address: int, count: int, area: str = "holding") -> dict:
        # A read-only diagnostic for calibrating actual map and byte/word order.
        with self.lock:
            self._check_cancelled()
            started = timestamp()
            data = self.client.read_bits(address, count, area) if area in ("coil", "discrete") else self.client.read_registers(address, count, area)
            return {"area": area, "address": address, "count": count, "raw": data,
                    "started_at": started, "finished_at": timestamp()}

    def _prepare_writes(self, writes: list[dict]) -> list[tuple[Variable, list]]:
        if not isinstance(writes, list) or not 1 <= len(writes) <= 64:
            raise ValueError("writes must contain 1..64 {name, value} objects")
        for item in writes:
            _known(item, {"name", "value"}, "write")
            if "value" not in item:
                raise ValueError("Each write requires value")
        selected = self._select([item.get("name") for item in writes])
        prepared = []
        for v, item in zip(selected, writes):
            if v.access != "rw":
                raise ValueError(f"{v.name} is read-only in this map")
            prepared.append((v, v.encode(item["value"])))
        return prepared

    def write(self, writes: list[dict], readback: bool = True) -> dict:
        if type(readback) is not bool:
            raise ValueError("readback must be a boolean")
        with self.lock:
            prepared = self._prepare_writes(writes)  # Validate everything before any I/O.
            completed = []
            for v, raw in prepared:
                self._check_cancelled()
                try:
                    if v.area == "coil":
                        self.client.write_coils(v.address, raw)
                    else:
                        self.client.write_registers(v.address, raw)
                except ModbusError as exc:
                    return {"ok": False, "completed": completed, "failed_variable": v.name,
                            "error": {"code": exc.code, "message": str(exc), "details": exc.details},
                            "remaining_not_attempted": [item[0].name for item in prepared[len(completed)+1:]],
                            "atomic_write": False, "automatically_retried": False}
                completed.append({"name": v.name, "requested_raw": raw, "acknowledged": True})
            result = {"ok": True, "completed": completed, "atomic_write": False,
                      "automatically_retried": False,
                      "note": "Protocol acknowledgement/readback does not prove PLC logic consumed the value"}
            if readback:
                try:
                    observed = self._read([v.name for v, _ in prepared])
                    result["readback"] = observed
                    result["readback_matches"] = {v.name: observed["raw"][v.name] == raw for v, raw in prepared}
                    result["readback_ok"] = all(result["readback_matches"].values())
                except (ModbusError, ValueError) as exc:
                    result["readback_ok"] = False
                    result["readback_error"] = {"message": str(exc), "code": getattr(exc, "code", "invalid_value"),
                                                "details": getattr(exc, "details", {}), "write_acknowledged": True}
            return result

    @staticmethod
    def _condition(value: Any, op: str, expected: Any, tolerance: float) -> bool:
        if op in ("eq", "ne"):
            if type(value) in (int, float) and type(expected) in (int, float):
                # Python compares an int and float without first rounding the
                # integer. Subtraction would round away low bits above 2**53.
                equal = value == expected if tolerance == 0 else abs(Fraction(value) - Fraction(expected)) <= Fraction(tolerance)
            else:
                equal = type(value) is type(expected) and value == expected
            return equal if op == "eq" else not equal
        if type(value) not in (int, float) or type(expected) not in (int, float):
            raise ValueError("Ordering comparisons require numeric scalars")
        return {"lt": value < expected, "le": value <= expected,
                "gt": value > expected, "ge": value >= expected}[op]

    def validate_condition(self, name: str, op: str, expected: Any, tolerance: float) -> None:
        variable = self._select([name])[0]
        if op not in ("eq", "ne", "lt", "le", "gt", "ge"):
            raise ValueError("op must be eq/ne/lt/le/gt/ge")
        _seconds(tolerance, 0, 1e100, "tolerance")
        if variable.count != 1:
            raise ValueError("Conditions require a scalar variable")
        if variable.type == "BOOL":
            if type(expected) is not bool or op not in ("eq", "ne"):
                raise ValueError("BOOL conditions require boolean expected and eq/ne")
        elif type(expected) not in (int, float) or (type(expected) is float and not math.isfinite(expected)):
            raise ValueError("expected must be a finite numeric scalar")

    def wait_for(self, name: str, op: str, expected: Any, timeout_ms: int = 3000,
                 interval_ms: int = 100, tolerance: float = 0) -> dict:
        self.validate_condition(name, op, expected, tolerance)
        _int(timeout_ms, 0, 30000, "timeout_ms")
        _int(interval_ms, 20, 5000, "interval_ms")
        with self.lock:
            started = time.monotonic()
            deadline = started + timeout_ms / 1000
            attempts = 0
            while True:
                self._check_cancelled()
                # Once a previous observation exists, expiry must not start a
                # fresh network request. An already in-flight read may finish.
                now = time.monotonic()
                if attempts and now >= deadline:
                    return {"matched": False, "timed_out": True,
                            "condition_observed": matched, "name": name, "value": value,
                            "expected": expected, "op": op, "attempts": attempts,
                            "elapsed_ms": round((now - started) * 1000, 3),
                            "observation": observed,
                            "note": "Host polling; short PLC pulses may be missed. An in-flight request may finish after the deadline."}
                observed = self._read([name])
                attempts += 1
                value = observed["values"][name]
                now = time.monotonic()
                matched = self._condition(value, op, expected, tolerance)
                # timeout_ms=0 means exactly one immediate observation.
                met_in_time = matched and (timeout_ms == 0 or now <= deadline)
                if met_in_time or now >= deadline:
                    return {"matched": met_in_time, "timed_out": not met_in_time,
                            "condition_observed": matched, "name": name, "value": value,
                            "expected": expected, "op": op, "attempts": attempts,
                            "elapsed_ms": round((now - started) * 1000, 3),
                            "observation": observed,
                            "note": "Host polling; short PLC pulses may be missed. An in-flight request may finish after the deadline."}
                self._pause(min(interval_ms / 1000, max(0, deadline - now)))

    def sample(self, names: list[str], duration_ms: int = 2000, interval_ms: int = 100) -> dict:
        self._select(names)
        _int(duration_ms, 0, 30000, "duration_ms")
        _int(interval_ms, 20, 5000, "interval_ms")
        if duration_ms // interval_ms + 1 > 501:
            raise ValueError("At most 501 samples per call; increase interval_ms")
        with self.lock:
            started = time.monotonic()
            deadline = started + duration_ms / 1000
            rows = []
            while True:
                self._check_cancelled()
                if rows and time.monotonic() > deadline:
                    break
                row = self._read(names)
                rows.append({"elapsed_ms": round((time.monotonic() - started) * 1000, 3),
                             "values": row["values"], "started_at": row["started_at"],
                             "finished_at": row["finished_at"], "duration_ms": row["duration_ms"]})
                now = time.monotonic()
                next_target = now + interval_ms / 1000
                if next_target > deadline or len(rows) >= 501:
                    break
                self._pause(max(0, next_target - time.monotonic()))
            return {"samples": rows, "count": len(rows), "requested_duration_ms": duration_ms,
                    "requested_interval_ms": interval_ms,
                    "elapsed_ms": round((time.monotonic() - started) * 1000, 3),
                    "atomic_plc_snapshot": False,
                    "note": "Interval is minimum delay between completed reads; this is not scan-synchronous sampling"}

    def run_test(self, steps: list[dict]) -> dict:
        """Bounded write/wait/assert script. A failed step stops the script."""
        if not isinstance(steps, list) or not 1 <= len(steps) <= 32:
            raise ValueError("steps must contain 1..32 items")
        budget_ms = 0
        for step in steps:
            _known(step, {"action", "writes", "name", "op", "expected", "timeout_ms", "interval_ms", "tolerance"}, "step")
            action = step.get("action")
            if action == "write":
                _known(step, {"action", "writes"}, "write step")
                self._prepare_writes(step.get("writes"))
            elif action in ("wait", "assert"):
                if "expected" not in step:
                    raise ValueError("Condition step requires expected")
                _known(step, {"action", "name", "op", "expected", "timeout_ms", "interval_ms", "tolerance"}, "condition step")
                self.validate_condition(step.get("name"), step.get("op", "eq"), step["expected"], step.get("tolerance", 0))
                if action == "assert" and "timeout_ms" in step:
                    raise ValueError("assert is one observation; use wait for a timeout")
                budget_ms += _int(step.get("timeout_ms", 3000) if action == "wait" else 0, 0, 30000, "timeout_ms")
                _int(step.get("interval_ms", 100), 20, 5000, "interval_ms")
            else:
                raise ValueError("action must be write/wait/assert")
        if budget_ms > 30000:
            raise ValueError("Total wait budget must not exceed 30000ms")
        with self.lock:
            outputs = []
            started = timestamp()
            for i, step in enumerate(steps):
                self._check_cancelled()
                try:
                    if step["action"] == "write":
                        output = self.write(step["writes"], readback=False)
                        passed = output["ok"]
                    else:
                        output = self.wait_for(step["name"], step.get("op", "eq"), step["expected"],
                                               step.get("timeout_ms", 3000) if step["action"] == "wait" else 0,
                                               step.get("interval_ms", 100), step.get("tolerance", 0))
                        passed = output["matched"]
                except (ModbusError, ValueError) as exc:
                    output, passed = {"error": str(exc), "code": getattr(exc, "code", "invalid_value"),
                                     "details": getattr(exc, "details", {})}, False
                outputs.append({"index": i, "action": step["action"], "passed": passed, "result": output})
                if not passed:
                    return {"passed": False, "failed_step": i, "steps": outputs,
                            "started_at": started, "finished_at": timestamp(),
                            "rollback_performed": False}
            return {"passed": True, "steps": outputs, "started_at": started,
                    "finished_at": timestamp(), "rollback_performed": False}
