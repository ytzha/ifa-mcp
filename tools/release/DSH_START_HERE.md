# DSH接入与使用指南

本文件是随发行包提供的使用资料。根据用户当前授权执行操作；文档中的程序示例、工程写入流程本身不表示用户已授权修改任意工程。

请先看 `README_DSH.md` 的「接入前准备」。工程模式需要本地协议。仅用 Modbus 时请跳过工程诊断和工程操作，按 `Modbus接入.md` 设置参数。

## A. 识别环境并接入

1. 解压完整ZIP到固定、可写目录。不要寻找`server/index.mjs`、安装npm依赖或索要源码；本包入口是 `ifa-mcp.exe`。
2. 在该目录运行 `ifa-mcp.exe --version`，应为0.6.2。运行 `ifa-mcp.exe --diagnose`，保存连接结论即可，不把完整工程元数据发到外部。
3. 定位**当前DSH实际使用的profile**。标准用户目录通常为 `%USERPROFILE%\.dsh\profiles\<profile>`；若进程设置了 `DSH_HOME`，从该目录查找。桌面环境可能使用desktop，命令行可能使用headless，不能只凭名称假定当前profile。只读取profile结构和MCP配置，勿读取或复制认证文件。
4. 运行 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File '<解压目录>\Generate-Config.ps1'` 生成绝对路径配置。确认目标profile后使用 `-ProfileDir` 合并，或手工合并生成的YAML条目。保留原内容和备份，遇重复ifa条目则更新其command/args/env，不再重复插入。 此参数只影响本次进程。若系统禁止运行脚本，可直接复制包内示例，手工填写 EXE 和工作目录的绝对路径。
5. DSH 0.2.1-rc.3原生MCP配置是profile下的 `cordis.patch.yml` 补丁列表，条目使用 `@deepseek-ai/dsh-mcp-client`、`transport: stdio`、`serverName: ifa`。command填EXE绝对路径，`args: []`，cwd填解压目录，env至少包含 `IFA_PHASE: P2` 和 **`IFA_CLIENT_PROFILE: dsh`**。超时建议120000ms，工程写入不自动重试。
6. 重启/重新加载对应DSH会话，让其重新建立MCP连接。如果DSH自己不能重载自身，应明确请用户重启对应会话，不把“配置写入”称为“已成功接入”。新版本DSH若已改变配置方式，优先遵循它本机可验证的配置说明。

`IFA_CLIENT_PROFILE=dsh`投影DSH支持的Schema展示形式，服务端仍严格校验参数。缺少该设置，已测DSH版本会拒绝参数Schema。

## B. 首次只读验收

验收不创建/关闭工程，不编译、不修改源码、不运行PLC：

1. 通过MCP发现工具，默认应为123个。若为56/5个，检查`IFA_PHASE`为P1/P0；若0个，先看stderr和DSH连接错误。
2. 调用 `ifa_capabilities({})`，确认 `phase=P2`、`clientProfile=dsh`，记录安装版本。
3. 调用 `ifa_connection_status({})`，分别报告`reachable`和每项业务返回。不能把gRPC传输成功当作工程业务成功。
4. 调用 `ifa_plcs_list({})`。成功时只向用户报告数量，非零`code`保留原始错误；不擅自创建工程消除错误。
5. 输出“发现工具数量、接口是否可达、业务是否成功、配置路径、已知限制”。这才是接入完成的证据。

如果DSH模型使用云端，MCP调用参数和结果可能成为模型上下文。没有用户授权时，不读取或发送私有源码、变量值、设备名称等数据。本包无需DeepSeek API Key；DSH自身的模型账号由DSH原有设置负责，勿把密钥写入本包配置。

## C. 用户授权编程后的工作顺序

1. 调用`ifa_project_summary`、`ifa_plcs_list`、`ifa_project_tree`或`ifa_project_inspect`取得实际工程、deviceId和父节点ID；使用`ifa_program_nodes`/`ifa_logic_children`定位对象。不可复用示例中的虚构ID。
2. 创建前先查同名对象；根据`tools/list`的参数结构调用对应 `ifa_st_function_block_create` / `ifa_st_program_create` / `ifa_gvl_create` 等工具。创建FB的示例见`FB示例.json`。新建FB不会自动接入Main或周期任务，确需周期执行时按用户要求接入。
3. 更新前用getter读取现有对象，只传需要修改的补丁。数组是整体替换，勿用只含一个新增变量的数组覆盖所有原变量。工具会保存修改前快照并读回；相同内容返回noChanges时不要重复强写。
4. 使用创建返回的nodeId读回对象，核对声明和实现；失败时检查返回的已有/新增资源，不直接重放创建。
5. 用户授权编译时调用 `ifa_compile({deviceId: 实际PLC_ID})`。只有明确完成、`compilePassed=true`且错误数为0才称“编译通过”；请求接受、超时或旧诊断都不是通过证据。
6. 用户要求保存时使用 `ifa_project_save({})` 原位保存。返回`persistenceVerified:false`时如实说明没有独立重开验证，不把一次保存应答当作持久化复核。

需要新工程时先查询是否已有工程；勿擅自关闭当前工程。用户已授权新建时通过API创建，随后添加PLC，再保存；空标准工程直接保存曾导致iFA弹窗。另存工程曾发生IEC上下文问题，优先单独新建测试工程，不把SaveAs当作可靠复制方案。

## D. 设备组态

- 型号/版本先查 `ifa_controller_types` 或 `ifa_device_models_resolve` / `ifa_device_model_md5`；MD5不能猜。
- 查询实际端口 `ifa_device_ports`，再通过 `ifa_subdevice_add` 添加已查得型号的伺服、IO或耦合器。新版父节点字段为parentId，旧portId别名由服务处理；以实际tools/list为准，不同时传冲突的父ID。
- 用`ifa_project_tree`、`ifa_hardware_nodes`、`ifa_module_inspect`读回父子关系和模块信息。
- **1.5.3.5已经验证的轴创建/伺服绑定、IO变量绑定旧RPC返回UNIMPLEMENTED。不能报告已完成，也不要靠重复请求绕过。** 详见`使用限制.md`。
- 目前能读取部分已有轴/模块参数；没有已验收的现有轴参数修改接口。

## E. 配置与故障定位

| 环境变量 | 含义 |
|---|---|
| IFA_PHASE | 默认P2：123工具；P1：56；P0：5个只读工具 |
| IFA_CLIENT_PROFILE | DSH填dsh；其他客户端可不填 |
| IFA_ENDPOINT | 默认http://127.0.0.1:9000，只允许本机HTTP，无远端/凭据/URL路径 |
| IFA_INSTALL_DIR | iFA安装目录，默认C:\Inovance\iFA Evolution |
| IFA_SCHEMA_PROFILE | 明确强制ifa-1.5.2.5或ifa-1.5.3.5；通常按安装版本自动识别 |
| IFA_TIMEOUT_MS | 单次RPC超时，100–60000毫秒；不等于客户端工具超时 |
| IFA_DATA_DIR | 可写配置/日志/快照目录；默认EXE所在目录 |
| IFA_CONFIG | 可选配置JSON的绝对路径，必须存在 |

自动协议选择优先级：环境变量IFA_SCHEMA_PROFILE > 本地配置profile > 安装目录IFAversion.xml > 内置1.5.2.5默认值。安装路径不同时先设置IFA_INSTALL_DIR，避免误选旧协议。

`config.local.json`位于IFA_DATA_DIR（默认解压目录）；可选字段：endpoint、timeoutMs、maxResponseBytes、ifaInstallDir、profile。不需要创建该文件才能运行。

- 连接拒绝/超时：检查iFA已启动、OpenAPI监听及端点；不要盲目重放写操作。
- 10014：资源获取失败，保留unknown，检查当前工程状态。
- gRPC12：运行时接口未实现，不等于缺少客户端参数。
- 10032/20002/code2：已见供应商业务错误；保留原码和前后读回证据。
- 结果中`businessOk=false`、`completion=partial`、`bindingVerified=false`、`unchanged=false`等须按真实语义报告；不要仅凭`code=0`声称整个组合完成。
- `logs/`仅记录时间、RPC、状态、耗时。`snapshots/`可能含工程源码原值和修改请求；属于使用者私有数据，勿自动打包上传。
- 没有tools/list时不会有可调用工具；仅阅读本文件不能让一个尚未配置MCP的DSH会话直接调用EXE。
