import { z } from 'zod';

const fieldHelp = {
  deviceId: '实际 PLC 设备 ID。先查询 ifa_logic_devices 或 ifa_plcs_list，不按名称猜测 ID。',
  nodeId: '目标资源节点 ID，可从 ifa_project_tree 或 ifa_logic_children 获取。',
  parentNodeId: '目标父节点 ID，通常为编程根节点或程序组；不是任意设备名称。',
  parentId: '目标父节点ID；Action/Method传所属POU，子设备操作传实际父端口。',
  plcName: '工程中精确唯一的PLC实例名称；先查询ifa_logic_devices，不是型号或IP。',
  servoTypeName: '供应商精确伺服型号标识，例如SV660_1Axis_00911；先用ifa_device_models_resolve确认类别2。',
  slaveTypeName: '供应商精确网络从站型号标识；先解析类别2。',
  iOTypeName: '添加IO时传精确型号；绑定变量时传当前PLC中唯一的模块实例名。',
  rtuName: '当前PLC中唯一的耦合器实例名称，不能传型号代替。',
  axisName: '新建轴的唯一IEC名称。',
  axisType: 'iFA支持的轴类型标识；本机已实测“总线控制轴”。其他值保留官方结果，不猜测替换。',
  servoName: '当前PLC中精确唯一的伺服实例名称。',
  channelName: '从ifa_module_get的映射中取得实际通道名称。',
  count: '单次添加数量1–32，读回实际新增数量；不是自动重试次数。',
  portId: '实际工程端口ID，先查询ifa_device_ports。不是实体设备IP。',
  parentPortId: '协议所属的工程端口ID。',
  protocolId: '实际协议资源ID，从工程树或协议查询取得，不能用协议类型数字代替。',
  protocolType: '供应商协议类型编号；64 EtherCAT主站、100 EtherNet/IP主站等，以当前端口支持为准。',
  order: '子设备目标卡槽序号；工具按读回列表索引核对，版本不一致会返回未确认。',
  md5Code: '实际设备定义MD5，先查询ifa_device_model_md5；若返回带JSON引号的字符串，解码后传纯MD5。',
  additionInfo:'新版大型PLC机架、冗余等附加配置；普通紧凑型PLC可省略，未知字段仍拒绝。',
  deviceTypeMd5Code: '替换目标型号的实际MD5，不是实例ID；更换型号可能影响已有资源。',
  Text: '完整iFA ST交换文本，保留Body/EndBody和尾部对象元数据；建议先用ifa_node_text_get取得正确格式。',
  Extension: '文本工具仅允许ST（数值3）；XML等资源交换暂缓。',
  taskSettings: '任务配置。必须读回核对；本机旧版可能忽略请求周期并采用20ms。',
  ipInfo: '工程内端口IP配置，identity必须来自ifa_project_ip_get；不改变实体设备IP。',
  libPath: '已存在的本机用户库文件绝对路径；安装影响本机库仓库，不等于工程引用。',
  solutionPath: '要打开的 .fasln 标准工程或 .falib 库工程文件绝对路径。',
  slnFolder: '新建标准工程的父目录绝对路径。',
  slnName: '标准工程名称，不含扩展名。',
  libSlnFolder: '新建库工程的父目录绝对路径。',
  libSlnName: '库工程名称，不含扩展名。',
  savePath: '省略或空字符串表示原位保存；另存传新的完整路径。当前本机另存存在IEC上下文风险，工具只确认路径并返回持久化未确认，不自动关闭重开。',
  compileType: '编译过滤类型索引；本机 GetCompileInfoFilter 的 0=All、1=Error、2=Warning、3=Infor。',
  body: 'ST 实现文本。声明由 programUnit/variablesGroups 单独提供，不包含 PROGRAM、VAR 或 END_PROGRAM 包装。',
  programUnit: 'POU 名称及声明对象。programLanguage=sT，programType 为 program/function/functionBlock。',
  variablesGroups: '变量组数组。修改时数组整体替换；数量字段由实际数组长度计算。',
  variables: '变量声明数组。name 为变量名、type 为 IEC 类型名，初始值用 initialvalue.simpleValue.value 字符串表示。',
  initialvalue: '声明初始值，不是运行变量赋值。例如 {simpleValue:{value:"10"}}。',
  sTFunction: '原始 Proto 字段名：CreateSTProgram 和 STFunction 接口均使用此名；对象类型取决于当前工具。',
  sTProgramUnit: 'ST 程序补丁；修改 body 不会清空未提供的原声明，数组整体替换。',
  ReturnChoiceType: '官方方法类型字段；本机读取接口返回的占位串 returnChoiceType 不可直接回传。',
  groupName: '父节点下唯一的程序组名称。',
  varType: '变量的类型描述；新增变量主要使用 type 字段。本字段为按名称添加 DUT 成员接口的类型参数时，传 IEC 类型名。'
};

const inputSchemas = new WeakMap();
export function inputSchema(type, operation) {
  const key = JSON.stringify([operation.service, operation.rpc, Boolean(operation.mutating)]);
  const stored = inputSchemas.get(type);
  if (stored?.has(key)) return stored.get(key);
  const cache = new Map();
  function message(t) {
    if (cache.has(t.fullName)) return z.lazy(() => cache.get(t.fullName));
    const shape = {};
    // A lazy placeholder makes recursive IValue/StructMember definitions resolvable.
    cache.set(t.fullName, z.lazy(() => cache.get(t.fullName)));
    for (const field of t.fieldsArray) {
      let schema;
      if (field.resolvedType?.fields) schema = message(field.resolvedType);
      else if (field.resolvedType?.values) {
        const values = field.resolvedType.values;
        schema = z.union([z.enum(Object.keys(values)), ...[...new Set(Object.values(values))].map(v => z.literal(v))]);
      } else if (field.type === 'string') schema = z.string();
      else if (field.type === 'bool') schema = z.boolean();
      else if (field.type === 'bytes') schema = z.string();
      else if (/64/.test(field.type)) schema = z.union([z.string().regex(/^-?\d+$/), z.number().int().safe()]);
      else if (/^(float|double)$/.test(field.type)) schema = z.number();
      else schema = z.number().int().min(/^u|^fixed/.test(field.type) ? 0 : -2147483648).max(/^u|^fixed/.test(field.type) ? 4294967295 : 2147483647);
      if (field.repeated) schema = z.array(schema);
      if (fieldHelp[field.name]) schema = schema.describe(fieldHelp[field.name]);
      shape[field.name] = schema.optional();
    }
    const obj = z.strictObject(shape); cache.set(t.fullName, obj); return obj;
  }
  const shape = message(type).shape;
  const optionalRoot = new Set(['author', 'description', 'savePath', 'additionInfo']);
  const rootShape = Object.fromEntries(Object.entries(shape).map(([key, schema]) => [key, optionalRoot.has(key)||type.fields[key]?.options?.proto3_optional ? schema : schema.unwrap()]));
  const parentAlias=operation.rpc==='AddSubDevice'&&Object.hasOwn(rootShape,'parentId');
  if(parentAlias){rootShape.parentId=rootShape.parentId.optional();rootShape.portId=z.string().optional().describe('兼容旧客户端的父节点ID，与新版parentId二选一；新版可指向真实端口或耦合器等硬件模块，两者同时提供必须相同。');}
  if (operation.rpc === 'CloseProject') rootShape.isSave = z.string().describe('官方字符串参数。当前版本关闭流程可能阻塞，工具不会把超时当成功。');
  if (operation.rpc === 'BindVarToIOChannel') rootShape.varName = z.string().describe('已声明的Main标量变量，例如Main.byInput或byInput。本机旧版接口固定写入Application.Main下，不适用GVL或其他POU。');
  const response = type.root.lookupService(operation.service).methods[operation.rpc].resolvedResponseType;
  if (!operation.mutating && response.fields.data?.repeated) {
    rootShape.limit = z.number().int().min(1).max(200).default(50).describe('本地返回分页大小；底层 API 不支持服务端分页，完整 RPC 响应仍受大小上限约束。');
    rootShape.offset = z.number().int().min(0).default(0).describe('本地返回分页偏移，继续读取使用 pagination.nextOffset。');
  }
  const result = z.strictObject(rootShape).superRefine((value,ctx)=>{
    if(parentAlias&&!value.parentId&&!value.portId)ctx.addIssue({code:'custom',path:['parentId'],message:'parentId或兼容字段portId至少提供一个。'});
    if(parentAlias&&value.parentId&&value.portId&&value.parentId!==value.portId)ctx.addIssue({code:'custom',path:['parentId'],message:'parentId与portId冲突，未发送请求。'});
  });
  const schemas = stored || new Map(); schemas.set(key, result); inputSchemas.set(type, schemas);
  return result;
}

export const operationOutputSchema = z.looseObject({
  transportOk: z.boolean().describe('gRPC 传输是否完成。'),
  businessOk: z.boolean().describe('包含读回核对后的操作结果；不等于 PLC 程序运行正确。'),
  code: z.number().optional(), message: z.string().optional(), data: z.unknown().optional(),
  operationId: z.string().optional(), rpc: z.string().optional(),
  error: z.looseObject({ kind: z.string(), message: z.string() }).optional()
});

export function normalizeCounts(value, type) {
  if (!value || typeof value !== 'object') return value;
  // Copy only branches whose counts actually change; never mutate caller data.
  if (Array.isArray(value)) {
    let result = value;
    for (let i = 0; i < value.length; i++) {
      const item = normalizeCounts(value[i], type);
      if (item !== value[i]) { if (result === value) result = value.slice(); result[i] = item; }
    }
    return result;
  }
  let result = value;
  const assign = (key, item) => { if (result === value) result = { ...value }; result[key] = item; };
  for (const [key, item] of Object.entries(value)) {
    const normalized = normalizeCounts(item, type?.fields[key]?.resolvedType);
    if (normalized !== item) assign(key, normalized);
  }
  for (const [array, count] of [['variables', 'variablesCount'], ['enums', 'memberCount'], ['variablesGroups', 'varsGroupCount'], ['variablesGroups', 'VarsGroupCount'], ['pous', 'programUnitCount'], ['parameters', 'parameterCount'], ['mappings', 'variableMappingCount']]) {
    if (Array.isArray(result[array]) && (type?.fields[count] || Object.hasOwn(result, count)) && result[count] !== result[array].length) assign(count, result[array].length);
  }
  return result;
}

export function mergePatch(original, patch) {
  if (Array.isArray(patch) || patch === null || typeof patch !== 'object') return structuredClone(patch);
  const result = { ...(original || {}) };
  for (const [key, value] of Object.entries(patch)) result[key] = mergePatch(result[key], value);
  return result;
}

export function canonical(type, value) {
  return type.toObject(type.fromObject(value), { defaults: true, longs: String, enums: String, bytes: String });
}

// Preserve explicit zero/false/empty values and empty arrays in a partial patch.
// Proto3 toObject(defaults:false) omits these, which would hide clear operations.
export function canonicalPatch(type, patch) {
  function select(t, supplied, values) {
    return Object.fromEntries(Object.entries(supplied).map(([key, value]) => {
      const child = t.fields[key]?.resolvedType;
      if (child?.fields && value && typeof value === 'object') {
        return [key, Array.isArray(value) ? value.map((item,i) => select(child, item, values[key][i])) : select(child, value, values[key])];
      }
      return [key, values[key]];
    }));
  }
  return select(type, patch, canonical(type, patch));
}

export function matchesPatch(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => matchesPatch(actual[i], v));
  if (expected && typeof expected === 'object') return actual && Object.entries(expected).every(([k, v]) => matchesPatch(actual[k], v));
  return Object.is(actual, expected);
}

export function patchDifferences(actual, expected, prefix = '') {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [{ path: prefix, expectedLength: expected.length, actualLength: actual?.length }];
    return expected.flatMap((v, i) => patchDifferences(actual[i], v, `${prefix}[${i}]`));
  }
  if (expected && typeof expected === 'object') return Object.entries(expected).flatMap(([key, value]) => patchDifferences(actual?.[key], value, prefix ? `${prefix}.${key}` : key));
  return Object.is(actual, expected) ? [] : [{ path: prefix, expected, actual }];
}
