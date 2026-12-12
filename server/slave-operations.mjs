import { z } from 'zod';
const D = 'DeviceSystem.v1.IDeviceSystemService', L = 'OpenApiLogic.v1.ILogicDeviceService';
const entries = [
  [D,'AddInputOutputModule','ifa_local_io_add','按已确认型号向PLC添加本地IO；批量数量1–32，读回实际新增模块。'],
  [D,'AddNetworkSlaveModule','ifa_network_slave_add','向工程PLC实际端口添加网络从站/耦合器；读回数量、型号和父子关系。10005时保留原始码、新增节点及组态不一致线索，不重放。'],
  [D,'AddServoSystem','ifa_servo_add','向实际PLC的EtherCAT端口添加伺服驱动器；型号先由ifa_device_models_resolve确认。'],
  [D,'AddInputOutputModuleOfCoupler','ifa_coupler_io_add','在已有耦合器实例下添加IO，rtuName使用ifa_network_slave_add成功结果addedDevices中的name，不传型号；核对父子关系和数量。'],
  [D,'AssignPort','ifa_port_assign','按官方旧版接口分配工程端口；读回未证明归属时返回未确认，不操作实体端口。'],
  [D,'UnAssignPort','ifa_port_unassign','取消工程端口分配；parentDeviceId须是当前homeDiviceID。官方失败也再次读取归属，不重试，不以重新分配或删除替代取消。'],
  [L,'CreateAndBindAxisToServo','ifa_axis_servo_create','创建轴并请求关联已有伺服；axisCreated、bindingAcknowledged、bindingVerified分别报告。绑定无读回字段时completion=partial且businessOk=false，按nextStep检查已建轴，不能重放创建。'],
  [L,'BindVarToIOChannel','ifa_io_variable_bind','将工程Main中已声明标量变量关联到实际IO通道并读回Application.Main路径；本机旧版RPC不适用GVL或其他POU。不是写PLC运行变量。']
];
export const SLAVE_OPERATIONS = Object.freeze(entries.map(([service,rpc,name,description]) => Object.freeze({ service,rpc,name,description,mutating:true,phase:'P2S' })));
const plc = z.string().trim().min(1).describe('工程中精确唯一的PLC实例名称。');
export const SLAVE_LOCAL_OPERATIONS = Object.freeze([
  { name:'ifa_device_models_resolve',description:'按型号和类别批量查询iFA设备MD5；仅精确查找，不扫描实体设备。类别0控制器/1本地IO/2 EtherCAT从站/3以太网从站/4 EtherCAT耦合器IO/5以太网耦合器IO。',schema:z.strictObject({ models:z.array(z.strictObject({deviceModel:z.string().trim().min(1),deviceType:z.number().int().min(0).max(5)})).min(1).max(32) }),mutating:false },
  { name:'ifa_slave_inspect',description:'组合读取一个PLC的从站层级、端口、模块参数、IO映射及轴节点；逐项返回读取失败，不导出XML。',schema:z.strictObject({plcName:plc,includeModules:z.boolean().default(true),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(30)}),mutating:false },
  { name:'ifa_module_inspect',description:'分页读取模块/轴参数和IO映射，可按参数或通道名称筛选；用于检查PDO、轴机械参数等已有值，不修改参数。',schema:z.strictObject({deviceId:z.string().min(1),nodeId:z.string().min(1),query:z.string().max(100).default(''),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(30)}),mutating:false },
  { name:'ifa_servo_axis_create',description:'串行添加一个伺服并创建关联轴；顶层返回axisCreated、bindingVerified及nextStep。轴已建但绑定证据不足时stage=verify-axis-binding、completion=partial，保留资源，不重放整个组合。',schema:z.strictObject({plcName:plc,portName:z.string().trim().min(1),servoTypeName:z.string().trim().min(1),axisName:z.string().trim().min(1),axisType:z.string().trim().min(1)}),mutating:true }
].map(op=>Object.freeze({...op,local:true,phase:'P2S'})));
