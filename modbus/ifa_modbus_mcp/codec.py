"""IEC scalar values encoded in Modbus 16-bit registers.

The Modbus wire itself always serializes a register high-byte first.  ``byte_order``
describes the device's scalar representation *inside* each register; ``word_order``
describes the order of the 16-bit registers making up a multi-register scalar.
BOOL here is a whole register containing exactly 0 or 1, not a packed M-area bit.
"""

from __future__ import annotations

import math
import struct
from typing import Any


_FORMATS = {
    "BOOL": "H",
    "INT": "h", "UINT": "H", "WORD": "H",
    "DINT": "i", "UDINT": "I", "DWORD": "I", "REAL": "f",
    "LINT": "q", "ULINT": "Q", "LWORD": "Q", "LREAL": "d",
}
_RANGES = {
    "INT": (-32768, 32767),
    "UINT": (0, 65535), "WORD": (0, 65535),
    "DINT": (-2147483648, 2147483647),
    "UDINT": (0, 4294967295), "DWORD": (0, 4294967295),
    "LINT": (-9223372036854775808, 9223372036854775807),
    "ULINT": (0, 18446744073709551615),
    "LWORD": (0, 18446744073709551615),
}


def _type_name(data_type: str) -> str:
    if not isinstance(data_type, str):
        raise ValueError("data_type must be an IEC type name")
    name = data_type.upper()
    if name not in _FORMATS:
        raise ValueError(f"Unsupported data_type: {data_type!r}")
    return name


def _orders(word_order: str, byte_order: str) -> None:
    if word_order not in ("big", "little"):
        raise ValueError("word_order must be 'big' or 'little'")
    if byte_order not in ("big", "little"):
        raise ValueError("byte_order must be 'big' or 'little'")


def register_count(data_type: str) -> int:
    """Return the exact register width of one scalar (1, 2 or 4)."""
    return struct.calcsize(_FORMATS[_type_name(data_type)]) // 2


def encode_registers(
    value: Any,
    data_type: str,
    word_order: str = "big",
    byte_order: str = "big",
) -> list[int]:
    """Encode a scalar, refusing implicit boolean/integer coercion and overflow.

    REAL/LREAL accept finite Python int or float values (but not bool).  REAL
    performs normal IEEE-754 float32 rounding; out-of-range values fail.
    """
    name = _type_name(data_type)
    _orders(word_order, byte_order)
    if name == "BOOL":
        if type(value) is not bool:
            raise ValueError("BOOL requires true or false, not an integer or string")
        value = int(value)
    elif name in _RANGES:
        if type(value) is not int:
            raise ValueError(f"{name} requires an integer, not a bool, float or string")
        low, high = _RANGES[name]
        if not low <= value <= high:
            raise ValueError(f"{name} is outside [{low}, {high}]")
    else:
        if type(value) not in (int, float):
            raise ValueError(f"{name} requires a finite number, not a bool or string")
        try:
            value = float(value)
        except (ValueError, OverflowError) as exc:
            raise ValueError(f"{name} is outside the floating-point range") from exc
        if not math.isfinite(value):
            raise ValueError(f"{name} does not accept NaN or infinity")
    try:
        packed = struct.pack(">" + _FORMATS[name], value)
    except (struct.error, OverflowError) as exc:
        raise ValueError(f"Value is outside the range of {name}") from exc
    words = [packed[i:i + 2] for i in range(0, len(packed), 2)]
    if byte_order == "little":
        words = [word[::-1] for word in words]
    if word_order == "little":
        words.reverse()
    return [int.from_bytes(word, "big") for word in words]


def decode_registers(
    registers: list[int],
    data_type: str,
    word_order: str = "big",
    byte_order: str = "big",
) -> bool | int | float:
    """Decode exactly one scalar; invalid BOOL and nonfinite floats are errors.

    Refusing nonfinite floats keeps MCP JSON responses valid and makes invalid
    PLC data visible instead of silently presenting a numeric result.
    """
    name = _type_name(data_type)
    _orders(word_order, byte_order)
    expected = register_count(name)
    if not isinstance(registers, (list, tuple)) or len(registers) != expected:
        raise ValueError(f"{name} requires exactly {expected} registers")
    if any(type(word) is not int or not 0 <= word <= 65535 for word in registers):
        raise ValueError("Every register must be an integer in [0, 65535]")
    words = [word.to_bytes(2, "big") for word in registers]
    if word_order == "little":
        words.reverse()
    if byte_order == "little":
        words = [word[::-1] for word in words]
    value = struct.unpack(">" + _FORMATS[name], b"".join(words))[0]
    if name == "BOOL":
        if value not in (0, 1):
            raise ValueError(f"Whole-register BOOL must be 0 or 1; received {value}")
        return bool(value)
    if name in ("REAL", "LREAL") and not math.isfinite(value):
        raise ValueError(f"{name} register data decodes to NaN or infinity")
    return value
