# iFA MCP 0.6.2 · Windows x64 发行包

把整个压缩包解压到固定、可写的目录，例如 `D:\Tools\ifa-mcp`，然后让DSH读取同目录的 **DSH_START_HERE.md**。MCP不能直接在压缩包里运行，配置后不要随意移动目录。

可以直接发给DSH：

> 请读取这个压缩包中的README_DSH.md和DSH_START_HERE.md，将其中的iFA MCP解压到固定目录，按说明接入我当前使用的DSH配置，并完成只读验收。保留已有配置和备份，不修改PLC程序；完成后报告发现的工具数量和连通性结果。

## 使用条件

- Windows x64。本包已内置 Node.js 运行时，工程模式由使用者自备协议，自带 Modbus 运行组件，无需安装 Node、Python、pnpm 或开发依赖，也不需要服务器源码。
- 电脑另行安装并启动iFA Evolution。默认本地OpenAPI为 `http://127.0.0.1:9000`。iFA许可证、设备库及软件本身由使用者准备，本包不包含iFA软件。
- 已安装支持MCP的DSH。此次适配验证基于DeepSeek Harness **0.2.1-rc.3**；其他版本先检查其MCP配置入口。
- 解压目录需要可写，以保存操作日志和修改前快照。如果选择只读安装目录，可通过 `IFA_DATA_DIR` 指定其他可写目录。

## 接入前准备

工程模式须使用你有权使用的本地协议。将 1.5.2.5 文件放在 EXE 同目录下的 `proto/.Protos/`，将 1.5.3.5 文件放在 `proto/v1.5.3.5/.Protos/`。每个目录都需要 `IProjectService.proto`、`ILogicDeviceService.proto`、`IDeviceSystemService.proto`、`FABaseStruct.proto`。P2 需要两版，P0 和 P1 仅需当前版本。也可设置 MCP 进程环境变量 `IFA_PROTO_ROOT` 为外部 proto 根目录的绝对路径。不要将协议上传或重新打包。

仅使用 Modbus 时，可以省略这些文件。在 MCP 配置里设置 `args: ["--modbus-only"]` 并按 `Modbus接入.md` 设置 `IFA_MODBUS_CONFIG`。先设 `IFA_PHASE=P0`，仅有能力查询及 8 个只读调试工具。下方诊断及 123 个工具的说明适用于工程模式。

## 最快接入

1. 在解压目录打开PowerShell，运行 `& .\ifa-mcp.exe --version`。
2. 运行 `& .\ifa-mcp.exe --diagnose` 检查iFA。`reachable=true`只表示接口可达；`fullySuccessful`和每项`code`表示业务结果。10014资源错误不能简单判为没有打开工程。
3. 运行 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Generate-Config.ps1`，生成带当前绝对路径的 `dsh-cordis.patch.generated.yml` 和 `mcp.generated.json`。 此参数只影响本次进程。若系统禁止运行脚本，可直接复制包内示例，手工填写 EXE 和工作目录的绝对路径。
4. 对DSH，确认当前profile后，将生成的YAML条目合并到它的 `cordis.patch.yml`；也可运行 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Generate-Config.ps1 -ProfileDir '实际profile目录'`。脚本会先备份，发现已有ifa条目时停止，不覆盖它。
5. 重启相应DSH会话/profile。DSH应发现 **123个工具**，通常显示成 `mcp__ifa__ifa_...`。先调用 `ifa_capabilities`、`ifa_connection_status`、`ifa_plcs_list`。

如果PowerShell执行策略阻止脚本，直接阅读脚本并手工合并配置即可，无需调整系统执行策略。客户端有通用MCP配置入口时，使用 `mcp.generated.json` 中的command、args和env；DSH原生profile的结构请使用YAML。

可选 Modbus 调试见 [Modbus 接入](Modbus接入.md)。启用后，P2 会在默认 123 个工程工具之外发现 10 个 Modbus 调试工具。

## 目录说明

| 文件 | 用途 |
|---|---|
| ifa-mcp.exe | stdio MCP服务，默认P2；由DSH启动并保持输入输出管道连接 |
| ifa-modbus-worker.exe | 与主程序放在同一目录，按需运行的 Modbus TCP 主站组件 |
| Modbus接入.md、modbus.config.example.json | 最小只读示例、空白配置模板和受控写入条件 |
| Modbus调试地址规则.md、PLCSIM启动与下载.md | 地址审计及仿真操作手册 |
| README_DSH.md | 本说明 |
| DSH_START_HERE.md | 给DSH的接入、验收、编程工作流程 |
| Generate-Config.ps1 | 仅负责生成/合并配置的安装辅助脚本，不是MCP服务源码 |
| 使用限制.md | 已验证范围、版本限制和错误处理 |
| FB示例.json | 公开示例程序的MCP参数模板，ID需从实际工程查询 |
| 工具清单.md | 123个工具的名称和用途；完整参数以连接后的tools/list为准 |
| 验收结果.json | 本次发行包验证摘要 |
| SHA256SUMS.txt | 包内文件完整性校验值 |
| THIRD_PARTY_NOTICES.txt | 运行时和依赖许可证 |

双击EXE出现等待输入的窗口属于stdio服务的正常行为；请由MCP客户端启动。`--diagnose`是普通诊断命令，不能作为MCP启动参数；实际配置的`args`应为 `[]`。

本包不附带供应商手册、协议文件或编译后的工程协议描述。运行时许可证见包内文件。
