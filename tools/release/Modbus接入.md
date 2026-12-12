# iFA MCP 0.6.2 · Modbus 接入

仅使用 Modbus 主站时，在命令参数中添加 `--modbus-only`，不加载工程协议。Windows 版的 `args` 为 `["--modbus-only"]`，源码版的 `args` 为 `["<绝对路径>/server/index.mjs", "--modbus-only"]`。此模式未设置阶段时只读，只有显式配置 `IFA_PHASE=P2` 才注册写入工具。若沿用配置生成脚本的 P2 模板，请先改为 P0。完整工程模式须另备协议文件。

1. 将 Windows x64 ZIP 解压到固定目录，两个 EXE 放在同一目录。直接运行 `ifa-mcp.exe --version` 核对版本。发行包自带运行时。接入源码时使用现有 Node 入口，另需 Python 3.10+，可通过 `IFA_MODBUS_PYTHON` 指定本机解释器路径。
2. 复制 `modbus.config.example.json` 为自己使用的配置，填入已确认的 PLCSIM/PLC IP、端口、Unit ID、现有变量和工程占用清单。模板默认不绑定从站。换工程、换地址、改组态或重新下载后，应重新核对目标和映射。
3. 在现有 IFA MCP 的服务器条目中增加环境变量 `IFA_MODBUS_CONFIG`，值为配置文件的绝对路径。保留现有的服务条目和其他环境变量，重新连接。验证时可加 `IFA_PHASE=P0`，只发现只读工具。工程编辑也需要使用时沿用原阶段，调试映射的 `debug_write_allowlist` 保持空数组即可。
4. 先调用 `ifa_modbus_validate_mapping`，再依次调用 `ifa_modbus_probe`、`ifa_modbus_list_variables`、`ifa_modbus_read`。探测只建立 TCP 连接，读取工具才发送 Modbus 请求。读回包含原始字与解码值。
5. 用 `ifa_modbus_calibrate` 比较已知值和原始字。若同时匹配多个排列，换能区分字节和高低字的已知值。采样用 `ifa_modbus_sample`，一次断言用 `ifa_modbus_wait_for` 并设 `timeout_ms=0`。大于 JavaScript 安全整数范围的 64 位整数用精确十进制字符串传入并读出。

Codex 使用现有 IFA MCP 条目的环境段。将段名中的 `ifa-p0` 替换为已注册的名称。

```toml
[mcp_servers.ifa-p0.env]
IFA_MODBUS_CONFIG = 'C:\IFA-MCP\modbus.config.local.json'
```

使用 JSON 配置的 MCP 客户端在现有服务器条目的 `env` 对象增加同一个键。DSH 使用同一服务器条目的 `env:` 对象，保留已有的 `IFA_CLIENT_PROFILE: dsh`。MCP 宿主工具超时建议至少 120 秒。

## 最小只读示例

将以下内容保存为 `modbus.config.local.json`。文档保留地址 192.0.2.10 仅作示意。先核对 PLC、仿真实例、已装载的工程版本和从站参数，再按实际声明替换两处变量信息。不要将示例地址当作空闲区。

```json
{
  "schema_version": 1,
  "endpoint": { "host": "192.0.2.10", "port": 502, "unit_id": 255, "timeout_s": 3 },
  "variables": [
    { "name": "debugValue", "plc_symbol": "GVL.debugValue", "type": "INT", "count": 1, "plc_address": "%MW0", "area": "holding", "address": 0, "access": "r", "byte_order": "big", "binding": "existing" }
  ],
  "project_memory": {
    "coverage": "partial", "revision": "example-only",
    "variables": [{ "name": "GVL.debugValue", "type": "INT", "count": 1, "plc_address": "%MW0" }]
  },
  "debug_write_allowlist": []
}
```

确认映射后传入 `{"names":["debugValue"]}` 调用 `ifa_modbus_read`。一次最多 64 个变量，相同区域的连续地址按协议长度限制合并。超过 16 段须拆批，不跨空隙读取。采样仍限 16 项。

## 工程占用和写入

`variables` 为开放给 Agent 的映射，`project_memory.variables` 为核对用的工程占用清单。每个现有映射填写 `plc_address`、声明类型、元素数量及零基 `address`；`plc_symbol` 应匹配清单中的完整符号。部分占用清单可支持已列明的变量只读。用完整清单核对新镜像后，先在独立测试工程创建并核实实际变量，再以现有变量接入。

写入前需要完整清单且审计通过、指定变量为 M 区保持寄存器并设 `access: "rw"`、加入 `debug_write_allowlist`，且在变量条目中明确经过校准的 `byte_order` 与适用的 `word_order`。根据用户对本次地址和值的授权传 `confirm_write: true`。详细约束见发行包或源码根目录的 `Modbus调试地址规则.md`。

`ifa_modbus_write` 逐项写入并核对读回。需要 PLC 逻辑应答时，使用 `ifa_modbus_run_test`，配置独立的调试输入、同类型标量请求和只读应答序号，PLC 侧须在处理完输入和输出后更新应答。工具在旧请求未完成、读回失败或应答／断言不符时停止。应答和采样来自主机轮询，多个 Modbus 请求之间可能跨越 PLC 扫描周期。请求与应答复核无法代替互斥锁。同一测试区只允许一个调试主站提交，超时或断线先核对现场状态及部分写入结果，禁止自动重发。
