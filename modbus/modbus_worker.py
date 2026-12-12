"""Private JSON-line worker for the IFA MCP Modbus tools. No second MCP server."""

import hashlib
import ipaddress
import json
from pathlib import Path
import re
import socket
import sys
import threading

from ifa_modbus_mcp.addressing import audit_mapping
from ifa_modbus_mcp.codec import encode_registers
from ifa_modbus_mcp.modbus import ModbusError
from ifa_modbus_mcp.runtime import OperationCancelled, Runtime, read_config_file, timestamp

SAFE_INTEGER = 2**53 - 1
WIDE_INTEGERS = {"LINT", "ULINT", "LWORD"}
SEQUENCE_MAX = {"WORD": 65535, "UINT": 65535, "DWORD": 4294967295, "UDINT": 4294967295}


def exact_json(value):
    if type(value) is int and not -SAFE_INTEGER <= value <= SAFE_INTEGER:
        return str(value)
    if isinstance(value, list):
        return [exact_json(item) for item in value]
    if isinstance(value, dict):
        return {key: exact_json(item) for key, item in value.items()}
    return value


def number(variable, value):
    if variable.type not in WIDE_INTEGERS:
        return value
    if isinstance(value, list):
        return [number(variable, item) for item in value]
    if isinstance(value, str) and re.fullmatch(r"-?(?:0|[1-9][0-9]{0,19})", value):
        return int(value)
    return value


def write_denials(runtime, config):
    """Use the same mapping checks for discovery and actual write requests."""
    if runtime.mapping_report["project_status"] != "checked_against_supplied_complete_inventory":
        return dict.fromkeys(runtime.variables, "写入要求提供完整且审计通过的工程占用清单")
    allowlist = config.get("debug_write_allowlist", [])
    if not isinstance(allowlist, list) or any(not isinstance(name, str) for name in allowlist):
        raise ValueError("debug_write_allowlist 必须是变量名数组")
    allowed = set(allowlist)
    if len(allowlist) != len(allowed) or not allowed <= runtime.variables.keys():
        return dict.fromkeys(runtime.variables, "debug_write_allowlist 存在重复或未映射变量")
    denied = {}
    for declaration in config["variables"]:
        name = declaration["name"]
        variable = runtime.variables[name]
        if name not in allowed or variable.access != "rw" or variable.area != "holding":
            denied[name] = f"{name} 不在 M 区调试写入白名单内"
        elif "byte_order" not in declaration or (variable.width > 1 and "word_order" not in declaration):
            denied[name] = f"{name} 写入前必须在变量条目中明确已校准的字节序和字序"
    return denied


def approved_writes(runtime, config, args, rows):
    if not args.get("confirm_write"):
        raise ValueError("需要为本次操作显式确认写入已批准的调试变量")
    denied = write_denials(runtime, config)
    typed = []
    for row in rows:
        variable = runtime._select([row["name"]])[0]
        if variable.name in denied:
            raise ValueError(denied[variable.name])
        typed.append({"name": variable.name, "value": number(variable, row["value"])})
    runtime._prepare_writes(typed)
    return typed


def write_checked(runtime, writes, *, first_observation=None):
    steps = []
    for row in writes:
        try:
            before = first_observation if not steps and first_observation is not None else runtime.read([row["name"]])
            receipt = runtime.write([row], readback=True)
            steps.append({"name": row["name"], "before": before, "receipt": receipt})
        except (ModbusError, ValueError) as exc:
            receipt = {"ok": False, "error": error_record(exc)}
            steps.append({"name": row["name"], "receipt": receipt})
        if not receipt["ok"] or not receipt.get("readback_ok"):
            return {"ok": False, "steps": steps, "failed_variable": row["name"],
                    "remaining_not_attempted": [item["name"] for item in writes[len(steps):]],
                    "rollback_performed": False}
    return {"ok": True, "steps": steps, "rollback_performed": False}


def sequence_test(runtime, config, args):
    req, ack = runtime._select([args["request"], args["ack"]])
    if (req.type not in SEQUENCE_MAX or ack.type != req.type or req.count != 1 or ack.count != 1
            or ack.access != "r"):
        raise ValueError("请求与应答必须是同类型的单值 WORD/UINT/DWORD/UDINT，应答须为只读")
    writes = approved_writes(runtime, config, args, [*args["inputs"], {"name": req.name, "value": 1}])
    assertions = []
    for item in args["assertions"]:
        variable = runtime._select([item["name"]])[0]
        expected = number(variable, item["expected"])
        spec = (variable.name, item.get("op", "eq"), expected, item.get("tolerance", 0))
        runtime.validate_condition(*spec)
        assertions.append(spec)
    result = {"passed": False, "rollback_performed": False, "stages": {}}
    stages = result["stages"]
    stage = "initial_sequence"
    try:
        initial = runtime.read([req.name, ack.name])["values"]
        stages[stage] = initial
        if initial[req.name] != initial[ack.name]:
            return {**result, "failed_stage": stage, "reason": "请求与应答不一致，上一请求仍未完成"}
        sequence = initial[req.name] % SEQUENCE_MAX[req.type] + 1
        result["request_sequence"] = sequence
        stage = "inputs"
        stages[stage] = write_checked(runtime, writes[:-1])
        if not stages[stage]["ok"]:
            return {**result, "failed_stage": stage}
        stage = "precommit_sequence"
        before_request = runtime.read([req.name, ack.name])
        stages[stage] = before_request["values"]
        if stages[stage] != initial:
            return {**result, "failed_stage": stage, "reason": "准备输入期间序号发生变化"}
        stage = "request"
        # The checked pair is the final pre-write observation. A redundant request-only
        # read here could observe a different pending sequence and silently overwrite it.
        stages[stage] = write_checked(runtime, [{"name": req.name, "value": sequence}],
                                      first_observation=before_request)
        if not stages[stage]["ok"]:
            return {**result, "failed_stage": stage}
        stage = "ack"
        stages[stage] = runtime.wait_for(ack.name, "eq", sequence, args.get("timeout_ms", 3000),
                                         args.get("interval_ms", 100))
        if not stages[stage]["matched"]:
            return {**result, "failed_stage": stage}
        stage = "assertions"
        names = list(dict.fromkeys([req.name, ack.name, *(spec[0] for spec in assertions)]))
        observed = runtime.read(names)
        values = observed["values"]
        evaluated = [{"name": name, "op": op, "expected": expected, "value": values[name],
                      "tolerance": tolerance, "matched": runtime._condition(values[name], op, expected, tolerance)}
                     for name, op, expected, tolerance in assertions]
        final = runtime.read([req.name, ack.name])["values"]
        stable = all(snapshot[n] == sequence for snapshot in (values, final) for n in (req.name, ack.name))
        stages[stage] = {"observation": observed, "conditions": evaluated, "final_sequence": final,
                         "sequence_stable": stable}
        result["passed"] = stable and all(item["matched"] for item in evaluated)
        if not result["passed"]:
            result["failed_stage"] = stage
        return result
    except (ModbusError, ValueError) as exc:
        return {**result, "failed_stage": stage, "error": error_record(exc)}


def calibrate(runtime, args):
    variable = runtime._select([args["name"]])[0]
    if variable.area not in ("holding", "input") or variable.count != 1:
        raise ValueError("字节序校准要求一个已映射的单值寄存器变量")
    expected = number(variable, args["expected"])
    candidates = [
        {"word_order": word, "byte_order": byte,
         "expected_raw": encode_registers(expected, variable.type, word, byte)}
        for word in (("big", "little") if variable.width > 1 else (variable.word_order,))
        for byte in ("big", "little")
    ]
    observed = runtime.raw_read(variable.address, variable.span, variable.area)
    matches = [entry for entry in candidates if entry["expected_raw"] == observed["raw"]]
    return {"name": variable.name, "type": variable.type, "expected": expected, "observation": observed,
            "matches": matches, "unique_match": len(matches) == 1, "config_updated": False}


def dispatch(path, operation, args, cancelled):
    config, config_text = read_config_file(path)
    rules = config.get("debug_write_allowlist", [])
    if not isinstance(rules, list) or any(not isinstance(name, str) for name in rules):
        raise ValueError("debug_write_allowlist 必须是变量名数组")
    if operation == "validate_mapping":
        report = audit_mapping(config.get("variables"), config.get("project_memory"))
        report.update(network_io_performed=False, online_project_match="not_verified",
                      config_sha256=hashlib.sha256(config_text.encode("utf-8")).hexdigest())
        return report
    rows = config.get("variables")
    if not isinstance(rows, list) or any(not isinstance(row, dict) or not row.get("plc_address") for row in rows):
        raise ValueError("每个在线变量都须填写核实过的 plc_address")
    if config.get("project_memory") is None:
        raise ValueError("必须提供已有变量的工程占用清单，已核实部分可标为 partial")
    runtime = Runtime(path, loaded=(config, config_text))
    try:
        with runtime.operation(cancelled):
            if operation == "status":
                return {**runtime.describe(), "debug_write_allowlist": rules, "network_io_performed": False}
            if operation == "list_variables":
                listed = runtime.list_variables(args.get("contains", ""))
                denied = write_denials(runtime, config)
                for item in listed["variables"]:
                    item["write_eligible"] = item["name"] not in denied
                return listed
            if operation == "probe":
                endpoint = runtime.endpoint
                # Connect to the one locally configured address, without sending a Modbus PDU.
                ip = str(ipaddress.ip_address(endpoint["host"]))
                try:
                    with socket.create_connection((ip, endpoint["port"]), timeout=endpoint["timeout_s"]):
                        return {"tcp_connected": True, "modbus_request_sent": False,
                                "endpoint": endpoint, "observed_at": timestamp()}
                except OSError as exc:
                    return {"tcp_connected": False, "modbus_request_sent": False, "endpoint": endpoint,
                            "error": error_record(exc), "observed_at": timestamp()}
            if operation == "read":
                return runtime.read(args["names"], max_windows=16)
            if operation == "sample":
                return runtime.sample(args["names"], args.get("duration_ms", 2000), args.get("interval_ms", 100))
            if operation == "wait_for":
                variable = runtime._select([args["name"]])[0]
                return runtime.wait_for(variable.name, args.get("op", "eq"), number(variable, args["expected"]),
                                        args.get("timeout_ms", 3000), args.get("interval_ms", 100),
                                        args.get("tolerance", 0))
            if operation == "calibrate":
                return calibrate(runtime, args)
            if operation == "write":
                return write_checked(runtime, approved_writes(runtime, config, args, args["writes"]))
            if operation == "run_test":
                return sequence_test(runtime, config, args)
            raise ValueError(f"Unknown worker operation: {operation}")
    finally:
        runtime.close()


def error_record(exc):
    code = ("cancelled" if isinstance(exc, OperationCancelled) else
            "timeout" if isinstance(exc, TimeoutError) else
            "connection_error" if isinstance(exc, OSError) else "invalid_argument")
    return {"code": getattr(exc, "code", code), "message": str(exc), "details": getattr(exc, "details", {})}


def main():
    request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    cancelled = threading.Event()

    def watch_parent():
        sys.stdin.buffer.readline()  # EOF is the parent cancellation signal.
        cancelled.set()

    threading.Thread(target=watch_parent, daemon=True).start()
    try:
        report = dispatch(Path(request["config"]), request["operation"], request["args"], cancelled)
    except (ModbusError, OSError, ValueError, OperationCancelled) as exc:
        report = {"ok": False, "error": error_record(exc)}
    # ASCII JSON keeps Windows pipes independent of the process code page.
    print(json.dumps(exact_json(report), ensure_ascii=True, allow_nan=False), flush=True)
    # The parent closes stdin after receiving the result. Keep the watcher out of Python shutdown.
    cancelled.wait(8)


if __name__ == "__main__":
    main()
