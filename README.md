# iFA MCP

在 Windows 本机通过 MCP 调用 iFA Evolution 工程工具，或作为 Modbus TCP 主站读取已映射的 PLC、PLCSIM 运行值。通过标准输入输出连接 MCP 客户端。此项目为独立开发的工具。

[Windows x64 下载](https://github.com/ytzha/ifa-mcp/releases/latest) · [Modbus 接入](tools/release/Modbus接入.md) · [地址审计](Modbus调试地址规则.md) · [PLCSIM 手册](PLCSIM启动与下载.md) · [版本限制](tools/release/使用限制.md)

## 选择接入方式

| 目标 | 启动参数 | 需要准备 |
|---|---|---|
| 只读运行值、校准、采样和断言 | `--modbus-only` | 从站及核实过的变量映射，无需工程协议 |
| 工程查询 | 无，设置 `IFA_PHASE=P0` | 本机 iFA 及对应版本的本地协议 |
| 工程编辑与编译 | 无，设置 `IFA_PHASE=P1` 或 `P2` | P1 需当前版本协议，P2 需两版协议 |
| 工程与运行值联合调试 | 工程模式增加 `IFA_MODBUS_CONFIG` | 同时满足工程和从站接入条件 |

**公开仓库和发行包不分发厂商的 API 手册、协议文件或预编译的协议描述。** 工程功能从使用者自备的本地文件加载。请勿将这些文件、工程、真实 IP、调试记录或配置上传到仓库、Issue 或 PR。

## 只接入 Modbus TCP

1. 下载并完整解压 Windows x64 ZIP。将两个 EXE 保存在同一目录。源码用户可按下文安装依赖。
2. 参照 [最小只读示例](tools/release/Modbus接入.md) 在本地创建 `modbus.config.local.json`。核实目标 PLC、运行工程、IP、端口、Unit ID、符号、类型、地址与字序。模板留空，示例地址仅作说明。
3. 在支持 stdio 的 MCP 客户端中加入以下配置，替换本机路径。

```json
{
  "mcpServers": {
    "ifa": {
      "command": "D:/Tools/ifa-mcp/ifa-mcp.exe",
      "args": ["--modbus-only"],
      "env": {
        "IFA_PHASE": "P0",
        "IFA_MODBUS_CONFIG": "D:/Tools/ifa-mcp/modbus.config.local.json"
      }
    }
  }
}
```

4. 依次调用 `ifa_capabilities`、`ifa_modbus_validate_mapping`、`ifa_modbus_probe`、`ifa_modbus_list_variables`、`ifa_modbus_read`。审计仅检查提供的清单，TCP 探测仅检查端口。读取时将原始值和解码值与目标实例核对。

独立模式默认只读。只有显式选择 P2 才注册写入和测试握手工具。写操作还需要经过审计的完整清单、调试写入名单、已校准的字节序与适用的字序、用户对本次变量和值的授权和 `confirm_write: true`。每次写入逐项读回，异常后先核查实际状态。测试序号复核不能代替多主站互斥。

## 接入 iFA 工程

使用有权访问的本地协议。可放在 EXE 旁的 `proto` 文件夹或源码根目录的 `proto` 文件夹中。推荐将文件放在仓库外，并将 MCP 环境变量 `IFA_PROTO_ROOT` 设为该文件夹的绝对路径。

| 版本 | 相对协议根目录的路径 |
|---|---|
| 1.5.2.5 | `.Protos/` |
| 1.5.3.5 | `v1.5.3.5/.Protos/` |

每个版本的目录下放置同版本的 `IProjectService.proto`、`ILogicDeviceService.proto`、`IDeviceSystemService.proto` 和 `FABaseStruct.proto`。请保持版本隔离。启动本机 iFA 后，将上例的 `args` 改为 `[]`。只使用工程功能时，按下例替换整个 `env`。

```json
{
  "IFA_PHASE": "P0",
  "IFA_SCHEMA_PROFILE": "ifa-1.5.3.5",
  "IFA_PROTO_ROOT": "D:/Local/ifa-protocol"
}
```

运行 `ifa-mcp.exe --diagnose` 可在当前终端环境下检查本机工程接口。此命令检查后退出。工程服务默认地址为 `http://127.0.0.1:9000`。P0 提供 5 项只读工程工具，P1 有 56 项，P2 有 123 项。**工程模式未指定阶段时默认为 P2**，首次接入建议显式设为 P0。功能可用性受目标 iFA 版本及设备库影响。HMI、仿真启停和下载不在此版 MCP 工具范围内。

## 从源码运行

需要 Node.js 22 或更高版本及 pnpm。Modbus 工具还需要 Python 3.10 或更高版本，可通过 `IFA_MODBUS_PYTHON` 指定解释器。

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test:modbus-only
```

将客户端命令设为 `node`，并将 `server/index.mjs` 的绝对路径放在参数首位。仅用 Modbus 时保留第二个参数 `--modbus-only`。手动启动后，服务会等待客户端输入。

提供两版协议后可以运行完整回归。以下路径仅作示例。

```powershell
$env:IFA_PROTO_ROOT = 'D:\Local\ifa-protocol'
pnpm test
```

## 构建与验收

在 Windows x64 运行 `pnpm run build:release`。构建用 Python 需安装 PyInstaller，可用 `IFA_BUILD_PYTHON` 指定。构建目录必须为空，构建过程不需要厂商协议。验收时另备两版本地协议和 DeepSeek Harness 原生客户端，先执行 `node tools/verify-release.mjs`，再执行 `node tools/finalize-release.mjs`。仅压缩通过清单校验的发行目录，协议目录保持在发行目录之外。

v0.6.2 已通过 110 项源码回归和 5 组封装版 Modbus 回环测试。工程工具定义及 DSH 原生适配器通过本地测试服务验证。本次未在真实工程或实体 PLC 上运行，详见发行包中的 `验收结果.json`。
