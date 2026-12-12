import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { packageRoot } from './config.mjs';
import { PROJECT, LOGIC, DEVICE, OPERATION_BY_NAME } from './operations.mjs';
import { canonical, canonicalPatch, mergePatch, normalizeCounts, matchesPatch, inputSchema, patchDifferences } from './schema.mjs';
import { P2Workflows } from './p2-workflows.mjs';
import { SlaveWorkflows } from './slave-workflows.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failed = (kind, message, extra = {}) => ({ transportOk: false, businessOk: false, error: { kind, message }, ...extra });

export class Workflows {
  constructor(client, { snapshotsDir = path.join(packageRoot, 'snapshots'), compileWaitMs = 15000 } = {}) {
    this.client = client; this.snapshotsDir = snapshotsDir; this.compileWaitMs = compileWaitMs; this.tail = Promise.resolve();
    this.p2 = new P2Workflows(this);
    this.slaves = new SlaveWorkflows(this);
  }
  async execute(name, input, options = {}) {
    const op = OPERATION_BY_NAME.get(name);
    if (!op) return failed('UNKNOWN_TOOL', '没有此功能。');
    const method = op.local ? null : this.client.methodFor?.(op.service, op.rpc) || this.client.root.lookupService(op.service).methods[op.rpc];
    const parsed = (op.local ? op.schema : inputSchema(method.resolvedRequestType, op)).safeParse(input);
    if (!parsed.success) return failed('INPUT', parsed.error.message);
    const run = async () => {
      if (options.signal?.aborted) return failed('CANCELLED', '排队中的请求已取消。');
      try {
        const { limit, offset, ...rest } = parsed.data;
        const request = op.local ? parsed.data : rest;
        const result = await this.run(op, request, options);
        if (result.businessOk && Array.isArray(result.data) && Number.isInteger(limit)) {
          const totalCount = result.data.length; result.data = result.data.slice(offset, offset + limit);
          result.pagination = { offset, limit, totalCount, count: result.data.length, hasMore: offset + limit < totalCount,
            nextOffset: offset + limit < totalCount ? offset + limit : null, appliedLocally: true };
        }
        return result;
      }
      catch (error) { return failed('WORKFLOW', error.message); }
    };
    if (op.mutating && !op.bypassQueue) {
      const result = this.tail.then(run); this.tail = result.catch(() => {}); return result;
    }
    return run();
  }
  call(service, method, input, options) { return this.client.invoke(service, method, input, options); }
  async mutate(op, input, options) {
    const result = await this.call(op.service, op.rpc, input, options);
    if (result.businessOk && result.data === false) { result.businessOk = false; result.note = '官方返回 code=0 但布尔操作结果为 false，未判为操作成功。'; }
    return result;
  }
  snapshot(operation, before, input) {
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
    const id = randomUUID(), file = path.join(this.snapshotsDir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ id, time: new Date().toISOString(), operation: operation.rpc, input, before }, null, 2), { flag: 'wx' });
    return { id, file, originalHash: digest(before) };
  }
  async run(op, input, options) {
    if (op.phase === 'P2S') return this.slaves.run(op, input, options);
    if (op.phase === 'P2') return this.p2.run(op, input, options);
    if (['CreateSTMethod', 'UpdateSTMethod'].includes(op.rpc)) {
      input = structuredClone(input);
      const value = input.method;
      if (Object.hasOwn(value, 'returnType') && !Object.hasOwn(value, 'ReturnChoiceType')) value.ReturnChoiceType = value.returnType;
      if (value.returnType && value.ReturnChoiceType && value.returnType !== value.ReturnChoiceType) return failed('INPUT', '方法的 returnType 与 ReturnChoiceType 不一致。');
    }
    if (!op.mutating) {
      if (['GetLogicDeviceByName', 'GetLogicDeviceIdByName'].includes(op.rpc)) {
        const all = await this.call(LOGIC, 'GetAllLogicDevices', {}, options);
        if (!all.businessOk) return all;
        const candidates = all.data.filter(x => x.name === input.name);
        if (candidates.length > 1) return failed('AMBIGUOUS_NAME', '同名 PLC 不唯一，请使用设备 ID。', { candidates });
      }
      const result = await this.call(op.service, op.rpc, input, options);
      if (op.rpc === 'GetCompileInfo') result.attribution = '独立查询；未归属于某次编译';
      if (/^Get(ST|Alias|Enum|Union|Struct|GlobalVars)/.test(op.rpc) && result.businessOk) result.revision = digest(result.data);
      return result;
    }
    if (op.compile) return this.compile(input, options);
    if (op.rpc === 'CancleCompile') return { ...await this.mutate(op, input, options), note: '取消请求的返回不单独证明编译已经停止。' };
    if (op.update) return this.update(op, input, options);
    if (op.create) return this.create(op, input, options);
    if (op.rpc === 'AddVariableToDUTByName') return this.addDutVariable(op, input, options);
    const before = await this.call(PROJECT, 'GetSolutionSummary', {}, options);
    // This installed version cannot save a newly created standard solution until a device exists.
    if (op.rpc === 'Save' && before.businessOk && before.data?.HeadField?.SlnType === 0 &&
        Array.isArray(before.data?.ResourcesField?.RootInfos) && before.data.ResourcesField.RootInfos.length === 0) {
      const plcs = await this.call(PROJECT, 'GetPlcs', {}, options);
      if (plcs.businessOk && Array.isArray(plcs.data) && plcs.data.length === 0) {
        return failed('PROJECT_NOT_INITIALIZED', '当前标准工程尚无设备；本机 iFA 保存此状态会弹出“引导文件保存失败”。请先添加工程设备，再保存。库工程不受此检查影响。', { readback: before });
      }
    }
    const snapshot = this.snapshot(op, before, input);
    const result = await this.mutate(op, input, { ...options, timeoutMs: 15000 });
    result.snapshot = snapshot;
    if (!result.transportOk) return { ...result, outcome: 'unknown', note: '请求可能已生效，不自动重试；先重新读取工程状态。' };
    if (!result.businessOk) return result;
    if (['Open', 'CreateStandardProject', 'CreateLibProject', 'Save'].includes(op.rpc)) {
      const after = await this.call(PROJECT, 'GetSolutionSummary', {}, options);
      result.readback = after;
      const actualPath = after.data?.HeadField?.SlnPath;
      const expectedPath = op.rpc === 'Open' ? input.solutionPath : result.data?.path;
      result.verified = Boolean(after.businessOk && actualPath && (!expectedPath || path.resolve(actualPath).toLowerCase() === path.resolve(expectedPath).toLowerCase()));
      if (!result.verified) result.businessOk = false;
      if (op.rpc === 'Save') {
        result.persistenceVerified = false;
        const sourcePath = before.data?.HeadField?.SlnPath;
        if (input.savePath && sourcePath && path.resolve(input.savePath).toLowerCase() !== path.resolve(sourcePath).toLowerCase()) {
          result.pathVerified = result.verified; result.verified = false; result.businessOk = false;
          result.outcome = 'save-as-native-context-unconfirmed';
          result.note = '已收到另存应答并核对目标路径，但本机出现过另存后IEC仍使用旧上下文、重开缺少新资源的情况。不能据路径一致宣称完整持久化；请在独立副本核对，工具不会自动关闭/重开而丢弃当前内存状态。';
        }
      }
    } else if (op.rpc === 'CloseProject') {
      const after = await this.call(PROJECT, 'HasActiveProject', {}, options);
      result.readback = after; result.verified = after.businessOk && after.data === false;
      if (!result.verified && after.transportOk && after.code === 10014) {
        const summary = await this.call(PROJECT, 'GetSolutionSummary', {}, options);
        const plcs = await this.call(PROJECT, 'GetPlcs', {}, options);
        result.closedStateEvidence = { summary, plcs };
        result.verified = Boolean(summary.transportOk && summary.code === 10014 && plcs.businessOk && Array.isArray(plcs.data) && plcs.data.length === 0);
      }
      result.outcome = result.verified ? 'closed' : 'unconfirmed';
      if (!result.verified) { result.businessOk = false; result.note = '尚未确认工程已关闭；10014 或旧工程状态均不能证明关闭完成。'; }
    } else if (op.rpc === 'CreateFolderNode') {
      result.readback = await this.call(PROJECT, 'GetProjectTreeExportNodeItem', {}, options);
    }
    return result;
  }
  async create(op, input, options) {
    const field = op.create.field;
    const object = field ? input[field] : null;
    const name = object?.programUnit?.name ?? object?.name ?? input[op.create.nameField];
    const parentNodeId = input.parentNodeId ?? input.parentId;
    if (!name?.trim()) return failed('INPUT', '创建对象必须有非空名称。');
    const before = await this.call(LOGIC, 'GetLogicChildrenNodes', { deviceId: input.deviceId, parentNodeId }, options);
    if (!before.businessOk) return { ...before, stage: 'duplicate-check', note: '未确认目标父节点，未发起创建。' };
    const duplicate = (before.data || []).filter(x => x.name === name);
    if (duplicate.length) return failed('DUPLICATE', '指定父节点已有同名对象，不自动覆盖。', { candidates: duplicate });
    input = normalizeCounts(input, this.client.root.lookupService(LOGIC).methods[op.rpc].resolvedRequestType);
    const snapshot = this.snapshot(op, before, input);
    const result = await this.mutate(op, input, options); result.snapshot = snapshot;
    if (!result.transportOk) return { ...result, outcome: 'unknown', note: '创建可能已生效；先查询父节点，不自动重试。' };
    if (!result.businessOk) return result;
    if (op.create.getter) {
      let readback = await this.call(LOGIC, op.create.getter, { deviceId: input.deviceId, nodeId: result.data }, options);
      if (op.rpc === 'CreateSTMethod' && readback.businessOk && (input[field].ReturnChoiceType || input[field].returnType)) {
        const wanted = input[field].ReturnChoiceType || input[field].returnType;
        if (readback.data.returnType !== wanted) {
          const method = normalizeCounts(mergePatch(readback.data, { ...input[field], returnType: wanted, ReturnChoiceType: wanted }), this.client.root.lookupType('OpenApiLogic.v1.Method'));
          result.returnTypeSetup = await this.mutate({ service: LOGIC, rpc: 'UpdateSTMethod' }, { deviceId: input.deviceId, nodeId: result.data, method }, options);
          if (!result.returnTypeSetup.businessOk) return { ...result, businessOk: false, outcome: 'created-but-return-type-unconfirmed' };
          readback = await this.call(LOGIC, 'GetSTMethod', { deviceId: input.deviceId, nodeId: result.data }, options);
        }
      }
      result.readback = readback;
      const type = this.client.root.lookupService(LOGIC).methods[op.rpc].resolvedRequestType.fields[field].resolvedType;
      const expected = canonicalPatch(type, input[field]);
      result.verified = Boolean(readback.businessOk && matchesPatch(readback.data, expected));
      if (!result.verified) result.verificationDifferences = patchDifferences(readback.data, expected);
    } else {
      result.readback = await this.call(LOGIC, 'GetLogicChildrenNodes', { deviceId: input.deviceId, parentNodeId }, options);
      result.verified = Boolean(result.readback.businessOk && result.readback.data.some(x => x.name === name));
    }
    if (!result.verified) { result.businessOk = false; result.outcome = 'created-but-readback-unconfirmed'; }
    return result;
  }
  async update(op, input, options) {
    const field = op.update.field, getter = op.update.getter;
    const before = await this.call(LOGIC, getter, { deviceId: input.deviceId, nodeId: input.nodeId }, options);
    if (!before.businessOk || !before.data) return { ...before, stage: 'read-before-update', note: '未取得原对象，未发起修改。' };
    if (op.rpc === 'UpdateSTMethod' && before.metadataWarning && !Object.hasOwn(input[field], 'ReturnChoiceType')) {
      return failed('METHOD_TYPE_UNCONFIRMED', before.metadataWarning, { readback: before });
    }
    const type = this.client.root.lookupService(LOGIC).methods[op.rpc].resolvedRequestType.fields[field].resolvedType;
    const patch = canonicalPatch(type, normalizeCounts(input[field], type));
    if (matchesPatch(before.data, patch)) {
      return { operationId: randomUUID(), rpc: `${op.service}/${op.rpc}`, endpoint: this.client.config?.endpoint,
        transportOk: true, businessOk: true, code: 0, message: '当前对象已与请求一致，无需写入。', data: true,
        verified: true, noChanges: true, mutationPerformed: false, readback: before };
    }
    const payload = normalizeCounts(mergePatch(before.data, input[field]), type);
    const request = { ...input, [field]: payload };
    const snapshot = this.snapshot(op, before, request);
    const result = await this.mutate(op, request, options); result.snapshot = snapshot;
    if (!result.transportOk) return { ...result, outcome: 'unknown', note: '修改可能已生效，先读回核对，不自动重试。' };
    if (!result.businessOk) return result;
    const readback = await this.call(LOGIC, getter, { deviceId: input.deviceId, nodeId: input.nodeId }, options);
    result.readback = readback;
    const expected = canonicalPatch(type, payload);
    result.verified = Boolean(readback.businessOk && matchesPatch(readback.data, expected));
    if (!result.verified) result.verificationDifferences = patchDifferences(readback.data, expected);
    if (!result.verified) { result.businessOk = false; result.outcome = 'changed-but-readback-unconfirmed'; }
    return result;
  }
  async addDutVariable(op, input, options) {
    const devices = await this.call(LOGIC, 'GetAllLogicDevices', {}, options);
    if (!devices.businessOk) return devices;
    const candidates = devices.data.filter(x => x.name === input.plcName);
    if (candidates.length !== 1) return failed('AMBIGUOUS_NAME', 'PLC 名称必须唯一匹配。', { candidates });
    const deviceId = candidates[0].identity;
    const nodes = await this.call(PROJECT, 'GetProjectTreeExportNodeItem', {}, options);
    if (!nodes.businessOk) return nodes;
    const flatten = values => values.flatMap(x => [x, ...flatten(x.children || [])]);
    const matches = flatten([nodes.data]).filter(x => x.name === input.dutName && x.deviceId === deviceId);
    if (matches.length !== 1) return failed('AMBIGUOUS_NAME', 'DUT 名称必须唯一匹配；未发起修改。', { candidates: matches });
    const nodeId = matches[0].identity;
    let before, getter;
    for (const name of ['GetStructType', 'GetUnionType']) {
      const value = await this.call(LOGIC, name, { deviceId, nodeId }, options);
      if (value.businessOk && value.data && Array.isArray(value.data.variables)) { before = value; getter = name; break; }
    }
    if (!before) return failed('UNSUPPORTED_DUT', '未读到可添加变量的结构体或联合体；未发起修改。');
    if (before.data.variables.some(x => x.name === input.varName)) return failed('DUPLICATE', 'DUT 已有同名成员。');
    const snapshot = this.snapshot(op, before, input);
    const result = await this.mutate(op, input, options);
    if (!result.transportOk) return { ...result, snapshot, outcome: 'unknown' };
    if (!result.businessOk) return { ...result, snapshot };
    const after = await this.call(LOGIC, getter, { deviceId, nodeId }, options);
    const verified = Boolean(after.businessOk && after.data.variables.some(x => x.name === input.varName && x.type === input.varType));
    return { ...result, snapshot, readback: after, verified, businessOk: verified };
  }
  async inspect(_input = {}, options = {}) {
    const queries = [['summary', PROJECT, 'GetSolutionSummary'], ['plcs', PROJECT, 'GetPlcs'], ['tree', PROJECT, 'GetProjectTreeExportNodeItem'], ['logicDevices', LOGIC, 'GetAllLogicDevices']];
    const results = Object.fromEntries(await Promise.all(queries.map(async ([name, service, method]) => [name, await this.call(service, method, {}, options)])));
    return { transportOk: Object.values(results).every(x => x.transportOk), businessOk: Object.values(results).every(x => x.businessOk), results };
  }
  async compile(input, options) {
    const runId = randomUUID(), startedAt = new Date().toISOString();
    const before = await this.call(DEVICE, 'GetCompileInfo', { compileType: 0 }, options);
    if (!before.businessOk) return { ...before, runId, stage: 'diagnostics-before-compile' };
    const baseline = digest(before.data);
    const request = await this.mutate({ service: DEVICE, rpc: 'Compile' }, input, { ...options, timeoutMs: 60000 });
    const result = { ...request, runId, startedAt, request, baselineFingerprint: baseline, completion: 'unconfirmed', validationLevel: 'target-IDE compile only; no execution',
      coverage: '编译当前应用；未引用的 POU 可能不参与检查。需要验证某个 POU 时应确认其调用或任务关联。', diagnostics: [] };
    if (!request.transportOk || (!request.businessOk && request.code !== 10045)) return result;
    const deadline = Date.now() + this.compileWaitMs;
    while (Date.now() <= deadline && !options.signal?.aborted) {
      const info = await this.call(DEVICE, 'GetCompileInfo', { compileType: 0 }, options);
      if (!info.businessOk) { result.diagnosticsError = info; break; }
      result.diagnostics = info.data; result.diagnosticsFingerprint = digest(info.data);
      const changed = baseline !== result.diagnosticsFingerprint;
      const terminal = info.data.some(row => /(?:编译|构建)(完成|结束|完毕)|生成(成功|失败)|build (succeeded|failed)|compilation (finished|completed)/i.test(row.info || ''));
      if (changed && terminal) {
        const errors = info.data.filter(row => /^(error|错误)$/i.test(row.type));
        const summaryCounts = info.data.map(row => (row.info || '').match(/(\d+)\s*(?:个)?错误|(\d+)\s*errors?/i)).filter(Boolean).map(x => Number(x[1] ?? x[2]));
        result.completion = 'confirmed'; result.errorCount = Math.max(errors.length, 0, ...summaryCounts);
        result.compilePassed = request.businessOk && result.errorCount === 0 && !info.data.some(row => /生成失败|build failed/i.test(row.info || ''));
        result.businessOk = result.compilePassed; break;
      }
      await delay(300, undefined, { signal: options.signal }).catch(() => {});
    }
    if (result.completion !== 'confirmed') { result.businessOk = false; result.compilePassed = null; result.note = '未取得可归属于本轮的完成证据，不把请求成功或旧诊断当作编译通过。'; }
    return result;
  }
}
