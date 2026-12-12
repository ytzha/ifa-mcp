import fs from 'node:fs';
import path from 'node:path';
import { normalizeCounts, matchesPatch, patchDifferences } from './schema.mjs';
import { mapReads } from './parallel.mjs';
const D = 'DeviceSystem.v1.IDeviceSystemService', L = 'OpenApiLogic.v1.ILogicDeviceService', P = 'Project.v1.IProjectService';
const fail = (kind, message, extra = {}) => ({ transportOk: false, businessOk: false, error: { kind, message }, ...extra });
const flatten = node => !node ? [] : [node, ...(node.children || []).flatMap(flatten)];
const id = item => item.identity ?? item.sDeviceId ?? item.portID;
const normalizedText = text => text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).join('\n');
const libraryMatch = (lib, name, version) => lib.name === name && lib.defaultResolution?.match(/,\s*(.*?)\s*\(/)?.[1] === version;
export class P2Workflows {
  constructor(owner) { this.owner = owner; }
  call(service, method, input, options) { return this.owner.call(service, method, input, options); }
  async tree(options) { return this.call(P, 'GetProjectTreeExportNodeItem', {}, options); }
  async inventory(options) {
    const [tree, devices] = await Promise.all([this.tree(options), this.call(D, 'GetDeviceItems', {}, options)]);
    return { transportOk: tree.transportOk && devices.transportOk, businessOk: tree.businessOk && devices.businessOk, tree, devices };
  }
  async textTarget(input, options) {
    if (input.businessId !== 2) return fail('ST_ONLY', '文本工具仅开放IEC业务ID=2的ST对象。');
    const tree = await this.tree(options); if (!tree.businessOk) return tree;
    const node = flatten(tree.data).find(n => n.identity === input.nodeId && n.deviceId === input.deviceId);
    const getter = { 236: 'GetSTProgram', 237: 'GetSTFunctionBlock', 238: 'GetSTFunction', 243: 'GetSTAction', 244: 'GetSTMethod' }[node?.type];
    if (!getter) return fail('ST_ONLY', '目标不是可确认的ST程序、函数、功能块、动作或方法；不读取/覆盖图形页。');
    const value = await this.call(L, getter, { deviceId: input.deviceId, nodeId: input.nodeId }, options);
    if (!value.businessOk) return value;
    return value.data.language === 'sT' ? { businessOk: true, node } : fail('ST_ONLY', '目标语言不是ST，不转换或覆盖图形页。');
  }
  async run(op, input, options) {
    if (op.restricted) return fail('SCOPE_RESTRICTED', '该RPC已按供应商Proto完成输入封装；当前项目不生成PLCopenXML、不改写图形资源，实际交换未启用。', { validation: 'schema-only', rpc: op.rpc });
    for (const [key, value] of Object.entries(input)) if (typeof value === 'string' && !value.trim()) return fail('INPUT', `${key}不能为空。`);
    if (['GetNodeDocumentString', 'UploadNodeDocumentString'].includes(op.rpc)) {
      const target = await this.textTarget(input, options); if (!target.businessOk) return target;
    }
    if (/^UploadNode/.test(op.rpc)) {
      if (input.businessId !== 2 || !['ST', 3].includes(input.nodeTextInfo.Extension) || /^\s*</.test(input.nodeTextInfo.Text)) return fail('ST_ONLY', '只接受业务ID=2、Extension=ST的完整ST文本，不能输入XML。');
      if (!/^\s*(?:\(\*[\s\S]*?\*\)\s*)*(?:PROGRAM|FUNCTION_BLOCK|FUNCTION|METHOD|ACTION)\b/i.test(input.nodeTextInfo.Text)) return fail('INPUT', '请提供包含POU头部和声明的完整ST文本。');
    }
    if (op.rpc === 'GetDeviceItem') {
      const all = await this.call(D, 'GetDeviceItems', {}, options); if (!all.businessOk) return all;
      const candidates = all.data.filter(x => x.name === input.deviceName);
      if (candidates.length !== 1) return fail('AMBIGUOUS_NAME', '设备名称必须精确唯一匹配。', { candidates });
    }
    if (!op.mutating) return this.call(op.service, op.rpc, input, options);
    const isLibrary = /UserLibrary/.test(op.rpc);
    const before = isLibrary ? await this.call(L, 'GetAllUserLibraries', {}, options) : await this.inventory(options);
    if (!before.businessOk) return { ...before, stage: 'read-before-write', note: '无法确认原始资源，未发起修改。' };
    const nodes = flatten(before.tree?.data), devices = before.devices?.data || [];
    if (['DeleteDevice', 'RenameDevice', 'CopyDevice', 'ReplaceDeviceType'].includes(op.rpc) && !devices.some(d => id(d) === input.deviceId)) return fail('NOT_FOUND', '目标工程设备不存在，未发起修改。');
    const newName = input.deviceName || input.name || input.subDeviceName || input.task?.name;
    if (newName && ['CreateDevice', 'CreateDeviceByTypeName', 'RenameDevice'].includes(op.rpc) && devices.some(d => d.name === newName && id(d) !== (op.rpc === 'RenameDevice' ? input.deviceId : undefined))) return fail('DUPLICATE', '工程已有同名设备，未发起创建或改名。');
    if (op.rpc === 'CreateDeviceByTypeName' && /^IT\d/i.test(input.typeName)) return fail('HMI_DEFERRED', 'HMI设备创建暂缓，仅实现PLC工程组态。');
    let detail;
    if (['CreateTask', 'DeleteTask'].includes(op.rpc)) {
      detail = await this.call(L, 'GetAllTasks', { deviceId: input.deviceId }, options);
      if (!detail.businessOk) return detail;
      if (op.rpc === 'CreateTask' && detail.data.some(t => t.name === input.task.name)) return fail('DUPLICATE', '已有同名任务。');
      if (op.rpc === 'DeleteTask' && !detail.data.some(t => t.identity === input.nodeId)) return fail('NOT_FOUND', '目标任务不存在。');
      if (op.rpc === 'CreateTask') {
        if (!input.task.name?.trim()) return fail('INPUT', 'task.name不能为空。');
        input.task = normalizeCounts(input.task, this.owner.client.root.lookupType('OpenApiLogic.v1.Task'));
      }
    }
    if (op.rpc === 'SetDeviceIPInProject') {
      detail = await this.call(L, 'GetDeviceIPInProject', { deviceId: input.deviceId }, options);
      if (!detail.businessOk) return detail;
      if (!detail.data.some(p => p.identity === input.ipInfo.identity)) return fail('NOT_FOUND', 'IP配置端口ID必须来自当前设备的实际查询。');
    }
    if (op.rpc === 'DeleteHardwareModules') {
      detail = await this.call(L, 'GetModuleInfo', { deviceId: input.deviceId, nodeId: input.nodeId }, options); if (!detail.businessOk) return detail;
    }
    if (op.rpc === 'CreateModuleInfo') input.moduleInfo = normalizeCounts(input.moduleInfo, this.owner.client.root.lookupType('OpenApiLogic.v1.ModuleInfo'));
    if (op.rpc === 'DeleteLogicNode' && !nodes.some(n => n.identity === input.nodeId && n.deviceId === input.deviceId)) return fail('NOT_FOUND', '目标节点不存在。');
    if (op.rpc === 'DeleteLogicNode') {
      const target = await this.textTarget({ ...input, businessId: 2 }, options);
      if (target.businessOk) detail = await this.call(L, 'GetNodeDocumentString', { ...input, businessId: 2 }, options);
    }
    if (op.rpc === 'UploadNodeDocumentString') {
      detail = await this.call(L, 'GetNodeDocumentString', { businessId: input.businessId, deviceId: input.deviceId, nodeId: input.nodeId }, options); if (!detail.businessOk) return detail;
    }
    if (op.rpc === 'UploadNodeNewDocumentString') {
      const name = input.nodeTextInfo.Text.match(/\b(?:PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+(\w+)/i)?.[1];
      if (!name) return fail('INPUT', '新增文本节点需包含PROGRAM/FUNCTION_BLOCK/FUNCTION及名称。');
      if (nodes.some(n => n.name === name && n.deviceId === input.deviceId)) return fail('DUPLICATE', '当前PLC已有同名资源。');
    }
    if (op.rpc === 'InstallUserLibrary') {
      if (!path.isAbsolute(input.libPath) || !fs.existsSync(input.libPath)) return fail('INPUT', 'libPath必须指向存在的本机库文件绝对路径。');
      if (path.extname(input.libPath).toLowerCase() === '.falib') return fail('LIBRARY_PROJECT_NOT_INSTALLABLE', '.falib是库工程，当前iFA安装接口明确拒绝该扩展名。请先在iFA生成可安装的库文件，再提供该文件路径。');
      detail = { sourcePath: input.libPath, size: fs.statSync(input.libPath).size };
    }
    if (op.rpc === 'UninstallUserLibrary') {
      if (before.data.filter(lib => libraryMatch(lib, input.libName, input.version)).length !== 1) return fail('NOT_FOUND', '库名及完整版本必须唯一匹配当前用户库清单；未卸载。');
    }
    const topologyOps = /^(AddProtocol|RemoveProtocol|CreateLink|DeleteLink|AddSubDevice|DeleteSubDevice|CopySubDevice|PasteSubDevice|MoveSubDevice|InsertSubDevice|ExchangeSubDevice)/.test(op.rpc);
    const topology = topologyOps ? await this.topology(before, input, options) : null;
    if (topologyOps && !topology.businessOk) return topology;
    if (topologyOps) {
      const requiredNodes = [input.subDeviceEntityId, input.subDeviceEntityId1, input.subDeviceEntityId2, input.protocolId].filter(Boolean);
      if (requiredNodes.some(value => !nodes.some(n => n.identity === value))) return fail('NOT_FOUND', '目标子设备或协议ID未出现在当前工程树，未修改。');
      const requiredPorts = [input.parentPortId, input.parentId, input.portId, input.sourcePortId, input.targetPortId].filter(Boolean);
      const moduleParent=op.rpc==='AddSubDevice'&&Boolean(this.owner.client.methodFor?.(D,op.rpc)?.resolvedRequestType.fields.parentId);
      if (requiredPorts.some(value => !topology.ports.some(p => p.portID === value)&&!(moduleParent&&nodes.some(n=>n.identity===value&&n.type===206)))) return fail('NOT_FOUND', '目标不是当前工程的真实端口或新版支持的硬件模块父节点，未修改。');
      if (op.rpc === 'DeleteLink' && !topology.links.some(l => l.linkId === input.linkId)) return fail('NOT_FOUND', '目标连接不存在，未删除。');
      if (op.rpc === 'CreateLink' && topology.links.some(l => l.sourcePortId === input.sourcePortId && l.targetPortId === input.targetPortId)) return fail('DUPLICATE', '两个端口间已有连接，未重复创建。');
      if (['AddSubDevice', 'InsertSubDevice'].includes(op.rpc)) {
        const parent = nodes.find(n => n.identity === (input.portId || input.parentId));
        if (parent?.children?.some(n => n.name === input.subDeviceName)) return fail('DUPLICATE', '目标端口已有同名子设备。');
      }
    }
    const snapshot = this.owner.snapshot(op, { inventory: before, detail, topology }, input);
    if (op.rpc === 'InstallUserLibrary') {
      const backup = path.join(this.owner.snapshotsDir, `${snapshot.id}${path.extname(input.libPath)}`); fs.copyFileSync(input.libPath, backup); snapshot.libraryFile = backup;
    }
    const result = await this.owner.mutate(op, input, { ...options, timeoutMs: 15000 }); result.snapshot = snapshot;
    if (!result.transportOk) return { ...result, outcome: 'unknown', note: '写入可能已生效；请先查询，不自动重试。' };
    if (!result.businessOk) return result;
    if (['CopyDevice', 'CopySubDevice', 'OpenConfigurationView'].includes(op.rpc)) return { ...result, completion: 'acknowledged', verified: null, note: '仅确认接口应答；剪贴板或视图显示不能由此独立证明。' };
    let after, verified = false;
    if (topologyOps) {
      const inventory = await this.inventory(options);
      after = await this.topology(inventory, input, options);
      const oldNodes = flatten(before.tree.data), newNodes = flatten(inventory.tree?.data);
      const target = input.subDeviceEntityId;
      if (after.businessOk) {
        if (op.rpc === 'CreateLink') verified = after.links.some(l => l.sourcePortId === input.sourcePortId && l.targetPortId === input.targetPortId);
        else if (op.rpc === 'DeleteLink') verified = topology.links.some(l => l.linkId === input.linkId) && !after.links.some(l => l.linkId === input.linkId);
        else if (op.rpc === 'DeleteSubDevice') verified = oldNodes.some(n => n.identity === target) && !newNodes.some(n => n.identity === target);
        else if (['AddSubDevice', 'InsertSubDevice'].includes(op.rpc)) {
          const parent = newNodes.find(n=>n.identity===(input.portId||input.parentId));
          const added=flatten(parent).filter(n=>n.name===input.subDeviceName&&!oldNodes.some(b=>b.identity===n.identity));
          verified=added.length===1;
          if(op.rpc==='InsertSubDevice')verified=verified&&parent?.children?.[input.order]?.identity===added[0]?.identity;
        }
        else if (op.rpc === 'PasteSubDevice') {
          const parent=newNodes.find(n=>n.identity===input.parentId);
          verified=flatten(parent).some(n=>!oldNodes.some(b=>b.identity===n.identity));
        }
        else if (op.rpc === 'MoveSubDevice') {
          const parent = newNodes.find(n => n.identity === input.parentId);
          verified = Boolean(parent?.children?.[input.order]?.identity === target);
        } else if (op.rpc === 'ExchangeSubDevice') {
          const old = oldNodes.find(n => n.identity === input.parentId)?.children || [];
          const now = newNodes.find(n => n.identity === input.parentId)?.children || [];
          const a = old.findIndex(n => n.identity === input.subDeviceEntityId1), b = old.findIndex(n => n.identity === input.subDeviceEntityId2);
          verified = a >= 0 && b >= 0 && now[a]?.identity === input.subDeviceEntityId2 && now[b]?.identity === input.subDeviceEntityId1;
        } else if (op.rpc === 'AddProtocolToPort') {
          verified = after.protocols.some(p => p.sHomePortId === input.parentPortId && p.iProtocolType === input.protocolType && !topology.protocols.some(b => b.sHomePortId === p.sHomePortId && b.iProtocolType === p.iProtocolType));
          if (!verified && result.data?.sHomePortId === input.parentPortId && result.data?.iProtocolType === input.protocolType) {
            const oldChildren = oldNodes.find(n => n.identity === input.parentPortId)?.children || [];
            const added = (newNodes.find(n => n.identity === input.parentPortId)?.children || []).filter(n => !oldChildren.some(b => b.identity === n.identity));
            verified = added.length === 1; result.createdProtocolNodes = added;
          }
        } else if (op.rpc === 'RemoveProtocolFromPort') {
          const old = oldNodes.find(n => n.identity === input.protocolId);
          verified = Boolean(old && !newNodes.some(n => n.identity === input.protocolId));
        }
      }
      result.inventoryReadback = inventory;
      if (!verified) result.verificationNote = '应答已记录；旧版若不能查询协议或卡槽信息，不能凭code=0证明具体关联/顺序。';
    } else if (isLibrary) {
      after = await this.call(L, 'GetAllUserLibraries', {}, options);
      verified = after.businessOk && (op.rpc === 'UninstallUserLibrary' ? !after.data.some(x => libraryMatch(x, input.libName, input.version)) : JSON.stringify(after.data) !== JSON.stringify(before.data));
    } else if (['CreateTask', 'DeleteTask'].includes(op.rpc)) {
      after = await this.call(L, 'GetAllTasks', { deviceId: input.deviceId }, options);
      verified = after.businessOk && (op.rpc === 'DeleteTask' ? !after.data.some(x => x.identity === input.nodeId) : after.data.some(x => x.name === input.task.name && matchesPatch(x, input.task)));
      if (!verified && after.businessOk && op.rpc === 'CreateTask') result.verificationDifferences = patchDifferences(after.data.find(x => x.identity === result.data), input.task);
    } else if (op.rpc === 'SetDeviceIPInProject') {
      after = await this.call(L, 'GetDeviceIPInProject', { deviceId: input.deviceId }, options); verified = after.businessOk && after.data.some(p => matchesPatch(p, input.ipInfo));
    } else if (op.rpc === 'CreateModuleInfo') {
      after = await this.call(L, 'GetModuleInfo', { deviceId: input.deviceId, nodeId: result.data }, options); verified = after.businessOk && matchesPatch(after.data, input.moduleInfo);
      if (!verified && after.businessOk) result.verificationDifferences = patchDifferences(after.data, input.moduleInfo);
    } else if (/^UploadNode/.test(op.rpc)) {
      after = await this.call(L, 'GetNodeDocumentString', { businessId: 2, deviceId: input.deviceId, nodeId: op.rpc === 'UploadNodeDocumentString' ? input.nodeId : result.data }, options);
      verified = after.businessOk && after.data.Extension === 'ST' && normalizedText(after.data.Text) === normalizedText(input.nodeTextInfo.Text);
    } else {
      after = await this.inventory(options);
      const afterNodes = flatten(after.tree?.data), afterDevices = after.devices?.data || [];
      if (after.businessOk) {
        if (op.rpc === 'RenameDevice') verified = afterDevices.some(x => id(x) === input.deviceId && x.name === input.name);
        else if (op.rpc === 'DeleteDevice') verified = !afterDevices.some(x => id(x) === input.deviceId) && !afterNodes.some(x => x.identity === input.deviceId);
        else if (['DeleteLogicNode', 'DeleteHardwareModules'].includes(op.rpc)) verified = !afterNodes.some(x => x.identity === input.nodeId);
        else if (['CreateDevice', 'CreateDeviceByTypeName'].includes(op.rpc)) verified = afterDevices.some(x => x.name === newName && !devices.some(b => id(b) === id(x)));
        else if (op.rpc === 'ReplaceDeviceType') verified = afterDevices.some(x => id(x) === input.deviceId && x.deviceMD5 === input.deviceTypeMd5Code);
        else if (op.rpc === 'PasteDevice') verified = afterDevices.some(x => !devices.some(b => id(b) === id(x)));
        else {
          // Device/port inventories are necessary but not sufficient to infer protocol and slot state.
          const portId = input.parentPortId || input.parentId || input.portId;
          const portDevice = input.deviceId || nodes.find(n => n.identity === portId)?.deviceId;
          const ports = portDevice ? await this.call(D, 'GetDevicePortItems', { deviceId: portDevice }, options) : null;
          result.portReadback = ports;
          result.verificationNote = '协议/连接/子设备的精确顺序或关联仍需按返回端口和设备记录核对，不凭应答认定完成。';
        }
      }
    }
    result.readback = after; result.verified = Boolean(verified);
    if (!verified) { result.businessOk = false; result.outcome = 'acknowledged-but-readback-unconfirmed'; }
    return result;
  }
  async topology(inventory, input, options) {
    if (!inventory.businessOk) return inventory;
    const ports = [], links = [], protocols = [], queries = [];
    const reads = inventory.devices.data.flatMap(device => ['GetDevicePortItems', 'GetDeviceProtocolItems'].map(method => ({ method, deviceId: id(device) })));
    const values = await mapReads(reads, ({ method, deviceId }) => this.call(D, method, { deviceId }, options));
    for (let i = 0; i < reads.length; i++) {
      const result = values[i]; queries.push(result);
      // Keep unsupported-version evidence. Do not cache live project data.
      if (result.businessOk) (reads[i].method === 'GetDevicePortItems' ? ports : protocols).push(...result.data);
    }
    const ids = new Set([...ports.map(p => p.portID), input.sourcePortId, input.targetPortId, input.portId, input.parentPortId, input.parentId].filter(Boolean));
    for (const result of await mapReads([...ids], portId => this.call(D, 'GetLinksByPort', { portId }, options))) {
      queries.push(result); if (result.businessOk) links.push(...result.data);
    }
    return { transportOk: true, businessOk: true, ports, links, protocols, queries };
  }
}
