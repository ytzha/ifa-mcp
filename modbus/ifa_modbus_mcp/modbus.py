"""Small synchronous Modbus TCP client for a local debugging MCP process.

Only standard functions 01/02/03/04/05/06/15/16 are implemented.  Addresses are
zero-based PDU offsets, never 40001-style display numbers.  One connection has
at most one request in flight.  A failed exchange closes it; a later independent
call can reconnect, but a write is never automatically repeated.
"""

from __future__ import annotations

import math
import socket
import struct
import threading
import time
from typing import Any


_EXCEPTIONS = {
    1: "Illegal function",
    2: "Illegal data address",
    3: "Illegal data value",
    4: "Server device failure",
    5: "Acknowledge: processing may continue asynchronously",
    6: "Server device busy",
    8: "Memory parity error",
    10: "Gateway path unavailable",
    11: "Gateway target failed to respond",
}


class ModbusError(Exception):
    """Stable machine-readable error with optional diagnostic details."""

    def __init__(
        self,
        message: str,
        code: str = "modbus_error",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.details = dict(details or {})


def _integer(value: Any, label: str, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ModbusError(
            f"{label} must be an integer in [{low}, {high}]",
            "invalid_argument",
        )
    return value


def _range(address: int, count: int, maximum: int) -> None:
    _integer(address, "address", 0, 65535)
    _integer(count, "count", 1, maximum)
    if address + count > 65536:
        raise ModbusError("Address range exceeds 65535", "invalid_argument")


class ModbusTcpClient:
    """A reusable, thread-serialized TCP connection.

    ``timeout`` limits a complete exchange, including connect and fragmented
    sends/receives. OS hostname resolution itself is outside Python's socket
    deadline; use the selected IFA adapter's numeric IP for predictable timing.
    ``connected`` reports an open local socket, not PLC RUN state or a health
    probe. A stopped PLC may still answer Modbus requests.
    """

    def __init__(
        self,
        host: str,
        port: int = 502,
        unit_id: int = 1,
        timeout: float = 1.0,
    ) -> None:
        if not isinstance(host, str) or not host.strip() or host != host.strip():
            raise ModbusError("host must be a nonempty hostname or numeric IP", "invalid_argument")
        if "://" in host or "/" in host or "@" in host:
            raise ModbusError("host must not contain a URL or credentials", "invalid_argument")
        self.host = host
        self.port = _integer(port, "port", 1, 65535)
        self.unit_id = _integer(unit_id, "unit_id", 0, 255)
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise ModbusError("timeout must be a finite positive number", "invalid_argument")
        self.timeout = float(timeout)
        self._socket: socket.socket | None = None
        self._lock = threading.RLock()
        self._transaction = 0

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._socket is not None

    def close(self) -> None:
        with self._lock:
            sock, self._socket = self._socket, None
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    @staticmethod
    def _remaining(deadline: float) -> float:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Modbus exchange deadline expired")
        return remaining

    def _connect_locked(self, deadline: float) -> None:
        if self._socket is not None:
            return
        addresses = socket.getaddrinfo(self.host, self.port, type=socket.SOCK_STREAM)
        last_error: OSError | None = None
        for family, kind, proto, _, sockaddr in addresses:
            sock = socket.socket(family, kind, proto)
            try:
                sock.settimeout(self._remaining(deadline))
                sock.connect(sockaddr)
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                self._socket = sock
                return
            except (OSError, TimeoutError) as exc:
                sock.close()
                last_error = exc
                self._remaining(deadline)
        if last_error is not None:
            raise last_error
        raise OSError("No TCP address available for host")

    def connect(self) -> None:
        with self._lock:
            try:
                self._connect_locked(time.monotonic() + self.timeout)
            except (OSError, TimeoutError) as exc:
                self.close()
                code = "timeout" if isinstance(exc, TimeoutError) else "connection_error"
                raise ModbusError(str(exc), code, {"host": self.host, "port": self.port}) from exc

    def _recv_exact(self, count: int, deadline: float) -> bytes:
        chunks = bytearray()
        assert self._socket is not None
        while len(chunks) < count:
            self._socket.settimeout(self._remaining(deadline))
            chunk = self._socket.recv(count - len(chunks))
            if not chunk:
                raise ConnectionError("Peer closed the connection before a complete response")
            chunks.extend(chunk)
        return bytes(chunks)

    def _exchange(
        self,
        function: int,
        payload: bytes,
        *,
        write: bool = False,
        address: int,
        count: int,
    ) -> bytes:
        """Return the response PDU, retaining the lock for full validation."""
        with self._lock:
            deadline = time.monotonic() + self.timeout
            details: dict[str, Any] = {
                "function": function, "address": address, "count": count,
                "host": self.host, "port": self.port, "unit_id": self.unit_id,
            }
            send_started = False
            try:
                self._connect_locked(deadline)
                self._transaction = (self._transaction + 1) & 0xFFFF
                request_pdu = bytes((function,)) + payload
                frame = struct.pack(">HHHB", self._transaction, 0, len(request_pdu) + 1, self.unit_id) + request_pdu
                assert self._socket is not None
                self._socket.settimeout(self._remaining(deadline))
                send_started = True
                self._socket.sendall(frame)
                header = self._recv_exact(7, deadline)
                transaction, protocol, length, unit = struct.unpack(">HHHB", header)
                if transaction != self._transaction:
                    raise ModbusError("Response transaction ID mismatch", "protocol_error")
                if protocol != 0:
                    raise ModbusError("Response protocol ID is not Modbus", "protocol_error")
                if unit != self.unit_id:
                    raise ModbusError("Response unit ID mismatch", "protocol_error")
                if not 2 <= length <= 254:
                    raise ModbusError("Invalid Modbus TCP response length", "protocol_error")
                response = self._recv_exact(length - 1, deadline)
                if response[0] == function | 0x80:
                    if len(response) != 2:
                        raise ModbusError("Malformed exception response", "protocol_error")
                    exception_code = response[1]
                    details["exception_code"] = exception_code
                    # An exception is not a successful write; some exception
                    # codes can mean processing has begun, so no retry is safe.
                    if write:
                        details["write_outcome"] = "not_confirmed"
                    raise ModbusError(
                        _EXCEPTIONS.get(exception_code, f"Modbus exception {exception_code}"),
                        "modbus_exception",
                        details,
                    )
                if response[0] != function:
                    raise ModbusError("Response function code mismatch", "protocol_error")
                if function in (1, 2, 3, 4):
                    expected = (count + 7) // 8 if function in (1, 2) else 2 * count
                    if len(response) != expected + 2 or response[1] != expected:
                        raise ModbusError("Response byte count or payload size mismatch", "protocol_error")
                elif function in (5, 6):
                    if response != request_pdu:
                        raise ModbusError("Write acknowledgement does not echo request", "protocol_error")
                elif function in (15, 16):
                    expected_response = bytes((function,)) + struct.pack(">HH", address, count)
                    if response != expected_response:
                        raise ModbusError("Write acknowledgement address/count mismatch", "protocol_error")
                return response
            except ModbusError as exc:
                self.close()
                merged = {**details, **exc.details}
                if write and "write_outcome" not in merged:
                    merged["write_outcome"] = "unknown" if send_started else "not_sent"
                raise ModbusError(str(exc), exc.code, merged) from exc
            except (OSError, TimeoutError) as exc:
                self.close()
                if write:
                    details["write_outcome"] = "unknown" if send_started else "not_sent"
                code = "timeout" if isinstance(exc, TimeoutError) else "connection_error"
                message = str(exc) or type(exc).__name__
                if write and send_started:
                    message += "; write result is unknown: inspect PLC state before any retry"
                raise ModbusError(message, code, details) from exc

    def read_registers(self, address: int, count: int, area: str = "holding") -> list[int]:
        _range(address, count, 125)
        if area not in ("holding", "input"):
            raise ModbusError("Register area must be 'holding' or 'input'", "invalid_argument")
        function = 3 if area == "holding" else 4
        response = self._exchange(function, struct.pack(">HH", address, count), address=address, count=count)
        return list(struct.unpack(">" + "H" * count, response[2:]))

    def read_bits(self, address: int, count: int, area: str = "coil") -> list[bool]:
        _range(address, count, 2000)
        if area not in ("coil", "discrete"):
            raise ModbusError("Bit area must be 'coil' or 'discrete'", "invalid_argument")
        function = 1 if area == "coil" else 2
        response = self._exchange(function, struct.pack(">HH", address, count), address=address, count=count)
        return [bool(response[2 + index // 8] & (1 << (index % 8))) for index in range(count)]

    def write_registers(self, address: int, values: list[int]) -> None:
        if not isinstance(values, (list, tuple)):
            raise ModbusError("values must be a register list", "invalid_argument")
        count = len(values)
        _range(address, count, 123)
        for value in values:
            _integer(value, "register", 0, 65535)
        if count == 1:
            self._exchange(6, struct.pack(">HH", address, values[0]), write=True, address=address, count=count)
        else:
            payload = struct.pack(">HHB", address, count, 2 * count) + struct.pack(">" + "H" * count, *values)
            self._exchange(16, payload, write=True, address=address, count=count)

    def write_coils(self, address: int, values: list[bool]) -> None:
        if not isinstance(values, (list, tuple)):
            raise ModbusError("values must be a boolean list", "invalid_argument")
        count = len(values)
        _range(address, count, 1968)
        if any(type(value) is not bool for value in values):
            raise ModbusError("Every coil value must be true or false", "invalid_argument")
        if count == 1:
            payload = struct.pack(">HH", address, 0xFF00 if values[0] else 0)
            self._exchange(5, payload, write=True, address=address, count=count)
        else:
            packed = bytearray((count + 7) // 8)
            for index, value in enumerate(values):
                if value:
                    packed[index // 8] |= 1 << (index % 8)
            payload = struct.pack(">HHB", address, count, len(packed)) + bytes(packed)
            self._exchange(15, payload, write=True, address=address, count=count)
