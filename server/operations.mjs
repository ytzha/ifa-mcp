export const PROJECT = 'Project.v1.IProjectService';
export const LOGIC = 'OpenApiLogic.v1.ILogicDeviceService';
export const DEVICE = 'DeviceSystem.v1.IDeviceSystemService';

const operations = [];
function add(service, rpc, name, description, options = {}) {
  operations.push({ service, rpc, name, description, mutating: false, ...options });
}
add(PROJECT, 'HasActiveProject', 'ifa_project_status', '查询当前工程状态。官方错误时返回 unknown，不据此认定无工程。');
add(PROJECT, 'GetSolutionSummary', 'ifa_project_summary', '读取当前工程概要和版本信息。');
add(PROJECT, 'GetPlcs', 'ifa_plcs_list', '读取工程内 PLC 清单，不扫描或连接实体设备。');
add(PROJECT, 'Open', 'ifa_project_open', '按 solutionPath 打开已有工程；不自动关闭当前工程。', { mutating: true });
add(PROJECT, 'CreateStandardProject', 'ifa_project_create', '创建标准工程，slnFolder 为目录，slnName 为工程名；创建后核对工程概要。本机版本空工程需添加设备才能保存，P1不自动添加设备。', { mutating: true });
add(PROJECT, 'CreateLibProject', 'ifa_library_project_create', '创建库工程并核对工程概要。', { mutating: true });
add(PROJECT, 'Save', 'ifa_project_save', '保存工程；savePath 空为原位保存，否则另存。返回实际结果，不自动重试。', { mutating: true });
add(PROJECT, 'CloseProject', 'ifa_project_close', '请求关闭当前工程。isSave 是官方字符串字段；超时后不推断已关闭，不自动重试。', { mutating: true });
add(PROJECT, 'GetProjectResourceGroup', 'ifa_project_folders', '查询当前工程文件夹信息。');
add(PROJECT, 'GetProjectTreeExportNodeItem', 'ifa_project_tree', '查询当前工程项目树及节点 ID，不生成或导出 XML。');
add(PROJECT, 'CreateFolderNode', 'ifa_project_folder_create', '在指定项目树父节点创建文件夹。', { mutating: true });
for (const [rpc, name, description] of [
  ['GetLogicDeviceByName', 'ifa_logic_device_by_name', '按名称读取逻辑 PLC 设备。'],
  ['GetLogicDeviceById', 'ifa_logic_device_by_id', '按 ID 读取逻辑 PLC 设备。'],
  ['GetAllLogicDevices', 'ifa_logic_devices', '读取全部逻辑 PLC 设备。'],
  ['GetLogicDeviceIdByName', 'ifa_logic_device_id', '按名称获取 PLC ID。'],
  ['GetLogicChildrenNodes', 'ifa_logic_children', '读取指定 PLC 父节点的直接子节点。'],
  ['GetProgramNodes', 'ifa_program_nodes', '读取指定 PLC 的编程节点。']
]) add(LOGIC, rpc, name, description);
add(LOGIC, 'CreateProgramGroup', 'ifa_program_group_create', '创建 PLC 程序组；先查询同名节点，避免重复创建。', { mutating: true, create: { nameField: 'groupName' } });

for (const [suffix, label, prefix, createField, updateField] of [
  ['STProgram', 'ST 程序', 'ifa_st_program', 'sTFunction', 'sTProgramUnit'],
  ['STFunction', 'ST 函数', 'ifa_st_function', 'sTFunction', 'sTFunction'],
  ['STFunctionBlock', 'ST 功能块', 'ifa_st_function_block', 'sTFunctionBlock', 'sTFunctionBlock'],
  ['STAction', 'ST 动作', 'ifa_st_action', 'action', 'action'],
  ['STMethod', 'ST 方法', 'ifa_st_method', 'method', 'method'],
  ['AliasType', '别名类型', 'ifa_alias_type', 'aliasType', 'aliasType'],
  ['EnumType', '枚举类型', 'ifa_enum_type', 'enumType', 'enumType'],
  ['UnionType', '联合体类型', 'ifa_union_type', 'unionType', 'unionType'],
  ['StructType', '结构体类型', 'ifa_struct_type', 'structType', 'structType'],
  ['GlobalVarsTable', '全局变量表', 'ifa_gvl', 'globalVarsTable', 'globalVarsTable']
]) {
  const getter = 'Get' + suffix;
  add(LOGIC, getter, prefix + '_get', `读取${label}定义；变量初始值不是运行值。`);
  add(LOGIC, 'Create' + suffix, prefix + '_create', `创建${label}。按 Proto 字段传入对象，含声明与实现；先查重，创建后读回。`,
    { mutating: true, create: { field: createField, getter, suffix } });
  add(LOGIC, 'Update' + suffix, prefix + '_update', `修改${label}。对象字段作为补丁与原值合并，数组整体替换；修改前保存快照，修改后读回核对。`,
    { mutating: true, update: { field: updateField, getter, suffix } });
}
add(LOGIC, 'AddVariableToDUTByName', 'ifa_dut_variable_add', '按设备和 DUT 名称添加成员；修改前获取声明并留存快照。', { mutating: true });
add(DEVICE, 'Compile', 'ifa_compile', '编译指定工程设备并获取本轮诊断。只有明确完成且无错误才报告通过；不运行或下载程序。', { mutating: true, compile: true });
add(DEVICE, 'CancleCompile', 'ifa_compile_cancel', '请求取消当前编译，保留官方返回；不停止 PLC。', { mutating: true, bypassQueue: true });
add(DEVICE, 'GetCompileInfoFilter', 'ifa_compile_filters', '查询编译信息过滤类型。');
add(DEVICE, 'GetCompileInfo', 'ifa_compile_diagnostics', '按 compileType 获取编译诊断原文；独立查询不代表属于最新一轮。');

export const OPERATIONS = Object.freeze(operations.map(Object.freeze));
import { P2_OPERATIONS } from './p2-operations.mjs';
import { SLAVE_OPERATIONS, SLAVE_LOCAL_OPERATIONS } from './slave-operations.mjs';
export const ALL_OPERATIONS = Object.freeze([...OPERATIONS, ...P2_OPERATIONS, ...SLAVE_OPERATIONS, ...SLAVE_LOCAL_OPERATIONS]);
export const OPERATION_BY_NAME = new Map(ALL_OPERATIONS.map(x => [x.name, x]));
export const OPERATION_BY_RPC = new Map(ALL_OPERATIONS.filter(x=>!x.local).map(x => [x.rpc, x]));
