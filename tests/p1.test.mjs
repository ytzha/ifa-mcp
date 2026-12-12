import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadApiRoot } from '../server/proto.mjs';
import { Workflows } from '../server/workflows.mjs';
import { OPERATIONS, OPERATION_BY_NAME, LOGIC } from '../server/operations.mjs';
import { inputSchema, mergePatch, normalizeCounts } from '../server/schema.mjs';
import { packageRoot } from '../server/config.mjs';
import { z } from 'zod';

const root = await loadApiRoot();
const ok = data => ({ transportOk: true, businessOk: true, code: 0, message: '成功', data });
function harness(handler, options = {}) {
  const calls = [], dir = path.join(packageRoot, 'artifacts', 'p1-unit', crypto.randomUUID());
  const client = { root, invoke: async (service, method, input, options) => { calls.push({ service, method, input }); return handler(method, input, options); } };
  return { workflow: new Workflows(client, { snapshotsDir: dir, compileWaitMs: 0, ...options }), calls, dir };
}
const program = { programUnit: { identity: 'node', name: 'PRG_Test', programLanguage: 'sT', programType: 'program', variablesGroups: [{ type: 'localVars', variables: [{ name: 'iValue', type: 'INT' }], variablesCount: 1 }], VarsGroupCount: 1, Documentation: '保留注释' }, language: 'sT', type: 'program', body: 'iValue := 1;' };

test('P1 maps 53 unique declared RPCs, excludes HMI and device operations', () => {
  assert.equal(OPERATIONS.length, 53);
  assert.equal(new Set(OPERATIONS.map(x => x.name)).size, 53);
  for (const op of OPERATIONS) {
    assert.ok(root.lookupService(op.service).methods[op.rpc]);
    assert.ok(!/Hmi|Download|Scan|Upload|DeviceOnline/.test(op.rpc));
  }
});
test('all recursive Proto input schemas serialize to JSON schema', () => {
  for (const op of OPERATIONS) assert.ok(z.toJSONSchema(inputSchema(root.lookupService(op.service).methods[op.rpc].resolvedRequestType, op)));
});
test('unknown nested fields and malformed types are rejected before RPC', async () => {
  const h = harness(() => { throw new Error('must not call'); });
  for (const input of [{ deviceId: 'd', nodeId: 'n', sTProgramUnit: { madeUp: true } }, { deviceId: 2, nodeId: 'n', sTProgramUnit: {} }]) {
    assert.equal((await h.workflow.execute('ifa_st_program_update', input)).error.kind, 'INPUT');
  }
  assert.equal(h.calls.length, 0);
});
test('partial ST edit preserves declarations and captures original snapshot', async () => {
  const type = root.lookupType('OpenApiLogic.v1.STProgramUnit');
  const canonical = value => type.toObject(type.fromObject(value), { defaults: true, enums: String, longs: String });
  let state = canonical(program);
  const h = harness((method, input) => {
    if (method === 'GetSTProgram') return ok(structuredClone(state));
    if (method === 'UpdateSTProgram') { state = canonical(input.sTProgramUnit); return ok(true); }
    throw Error(method);
  });
  const result = await h.workflow.execute('ifa_st_program_update', { deviceId: 'd', nodeId: 'node', sTProgramUnit: { body: 'iValue := 2;' } });
  assert.equal(result.businessOk, true); assert.equal(result.verified, true);
  assert.equal(state.programUnit.Documentation, '保留注释'); assert.equal(state.programUnit.variablesGroups[0].variables[0].name, 'iValue');
  assert.equal(JSON.parse(fs.readFileSync(result.snapshot.file)).before.data.body, 'iValue := 1;');
});
test('array replacements update the actual Proto count field casing', () => {
  const type = root.lookupType('OpenApiLogic.v1.ProgramUnit');
  const value = normalizeCounts({ name: 'x', variablesGroups: [{ type: 'localVars', variables: [{ name: 'a', type: 'INT' }, { name: 'b', type: 'INT' }] }] }, type);
  assert.equal(value.VarsGroupCount, 1); assert.equal(value.variablesGroups[0].variablesCount, 2);
  assert.ok(!Object.hasOwn(value, 'varsGroupCount'));
});

test('unchanged edits use a fresh read and omit mutation across all ten object types', async () => {
  for (const op of OPERATIONS.filter(o => o.update)) {
    const type = root.lookupService(LOGIC).methods[op.rpc].resolvedRequestType.fields[op.update.field].resolvedType;
    const sample = { ...program, name: 'Test', variables: [{name:'v',type:'INT'}], variablesGroups: [{type:'globalVars', variables:[{name:'v',type:'INT'}]}], dataType:'INT', enums:[{name:'Idle',value:0}] };
    const patch = Object.fromEntries(Object.entries(sample).filter(([key])=>type.fields[key]));
    if (type.fields.type?.type === 'uint32') patch.type = 0;
    const state = normalizeCounts(type.toObject(type.fromObject(patch), {defaults:true,enums:String,longs:String}),type);
    const h = harness(method => { assert.equal(method, op.update.getter); return ok(structuredClone(state)); });
    const result = await h.workflow.execute(op.name, {deviceId:'d',nodeId:'n',[op.update.field]:patch});
    assert.equal(result.noChanges, true, op.rpc); assert.equal(result.mutationPerformed, false);
    assert.equal(result.verified, true); assert.equal(h.calls.length, 1); assert.equal(result.snapshot, undefined);
  }
});

test('unchanged body is rechecked each time so an external edit is not cached away', async () => {
  let state = structuredClone(program);
  const h = harness((method,input) => {
    if (method === 'GetSTProgram') return ok(structuredClone(state));
    assert.equal(method,'UpdateSTProgram'); state=input.sTProgramUnit; return ok(true);
  });
  const args = {deviceId:'d',nodeId:'n',sTProgramUnit:{body:program.body}};
  assert.equal((await h.workflow.execute('ifa_st_program_update',args)).noChanges,true);
  state.body = 'iValue := 3;';
  const changed = await h.workflow.execute('ifa_st_program_update',args);
  assert.equal(changed.businessOk,true); assert.ok(changed.snapshot);
  assert.equal(h.calls.filter(c=>c.method==='UpdateSTProgram').length,1);
  assert.equal(state.body,program.body);
});

test('array replacements and string literal spaces remain real changes', async () => {
  for (const patch of [{body:"s := 'a  b';"},{programUnit:{variablesGroups:[]}}]) {
    let state = {...structuredClone(program),body:"s := 'a b';"};
    const h = harness((method,input) => {
      if (method==='GetSTProgram') return ok(structuredClone(state));
      state=input.sTProgramUnit; return ok(true);
    });
    const result = await h.workflow.execute('ifa_st_program_update',{deviceId:'d',nodeId:'n',sTProgramUnit:patch});
    assert.equal(result.businessOk,true); assert.notEqual(result.noChanges,true);
    assert.equal(h.calls.filter(c=>c.method==='UpdateSTProgram').length,1);
  }
});

test('clearing a body cannot be hidden by Proto3 default omission or ignored readback', async () => {
  const h = harness(method => method === 'GetSTProgram' ? ok(structuredClone(program)) : ok(true));
  const value = await h.workflow.execute('ifa_st_program_update',{deviceId:'d',nodeId:'n',sTProgramUnit:{body:''}});
  assert.equal(h.calls.filter(c=>c.method==='UpdateSTProgram').length,1);
  assert.equal(value.businessOk,false); assert.equal(value.verified,false);
  assert.ok(value.verificationDifferences.some(d=>d.path==='body' && d.expected===''));
});

test('method type uncertainty and failed reads cannot become no-op successes', async () => {
  const h = harness(() => ({...ok({body:'x := 1;'}),metadataWarning:'Unknown method return type'}));
  const result = await h.workflow.execute('ifa_st_method_update',{deviceId:'d',nodeId:'n',method:{body:'x := 1;'}});
  assert.equal(result.error.kind,'METHOD_TYPE_UNCONFIRMED');
  const bad = harness(() => ({transportOk:true,businessOk:false,code:10014}));
  assert.equal((await bad.workflow.execute('ifa_st_program_update',{deviceId:'d',nodeId:'n',sTProgramUnit:{}})).businessOk,false);
});

test('count normalization shares unchanged branches without mutating any source', () => {
  const type = root.lookupType('OpenApiLogic.v1.ProgramUnit');
  const leaf = Object.freeze({name:'v',type:'INT'});
  const variables = Object.freeze([leaf]);
  const group = Object.freeze({type:'localVars',variables,variablesCount:1});
  const original = Object.freeze({variablesGroups:Object.freeze([group]),VarsGroupCount:1});
  assert.equal(normalizeCounts(original,type),original);
  const wrong = Object.freeze({...original,VarsGroupCount:99});
  const fixed = normalizeCounts(wrong,type);
  assert.equal(fixed.VarsGroupCount,1); assert.equal(wrong.VarsGroupCount,99);
  assert.equal(fixed.variablesGroups,original.variablesGroups);
});
test('same-parent duplicate is returned without issuing a create', async () => {
  const h = harness(method => { assert.equal(method, 'GetLogicChildrenNodes'); return ok([{ name: 'PRG_Test', identity: 'existing' }]); });
  const result = await h.workflow.execute('ifa_st_program_create', { deviceId: 'd', parentNodeId: 'p', sTFunction: program });
  assert.equal(result.error.kind, 'DUPLICATE'); assert.equal(h.calls.length, 1);
});
test('creation timeout has unknown outcome and is never retried', async () => {
  const h = harness(method => method === 'GetLogicChildrenNodes' ? ok([]) : { transportOk: false, businessOk: false, error: { kind: 'TIMEOUT' } });
  const result = await h.workflow.execute('ifa_program_group_create', { deviceId: 'd', parentNodeId: 'p', groupName: 'Group' });
  assert.equal(result.outcome, 'unknown'); assert.equal(h.calls.filter(x => x.method === 'CreateProgramGroup').length, 1);
});
test('mismatching readback does not report a successful update', async () => {
  const h = harness(method => method === 'GetSTProgram' ? ok(program) : ok(true));
  const result = await h.workflow.execute('ifa_st_program_update', { deviceId: 'd', nodeId: 'n', sTProgramUnit: { body: 'iValue := 9;' } });
  assert.equal(result.businessOk, false); assert.equal(result.outcome, 'changed-but-readback-unconfirmed');
});
test('mutations execute sequentially within the MCP process', async () => {
  let inFlight = 0, max = 0;
  const h = harness(async method => {
    if (method === 'GetSolutionSummary') return ok({ HeadField: { SlnPath: 'C:/fixture.fasln' } });
    inFlight++; max = Math.max(max, inFlight); await delay(10); inFlight--;
    return ok({ path: 'C:/fixture.fasln' });
  });
  await Promise.all([h.workflow.execute('ifa_project_save', {}), h.workflow.execute('ifa_project_save', {})]);
  assert.equal(max, 1);
});

test('confirmed empty standard project does not invoke the save that triggers a modal', async () => {
  const h = harness(method => {
    if (method === 'GetSolutionSummary') return ok({ HeadField: { SlnType: 0 }, ResourcesField: { RootInfos: [] } });
    if (method === 'GetPlcs') return ok([]);
    throw Error('unexpected mutation ' + method);
  });
  const result = await h.workflow.execute('ifa_project_save', {});
  assert.equal(result.error.kind, 'PROJECT_NOT_INITIALIZED');
  assert.equal(h.calls.some(x => x.method === 'Save'), false);
});

test('library project remains saveable without a PLC', async () => {
  const h = harness(method => {
    if (method === 'GetSolutionSummary') return ok({ HeadField: { SlnType: 1, SlnPath: 'C:/fixture.falib' }, ResourcesField: { RootInfos: [] } });
    assert.equal(method, 'Save'); return ok({ path: 'C:/fixture.falib' });
  });
  const result = await h.workflow.execute('ifa_project_save', {});
  assert.equal(result.businessOk, true); assert.equal(result.verified, true);
});

test('SaveAs path acknowledgement does not claim complete IEC persistence',async()=>{
 let saved=false;
 const h=harness(method=>{
  if(method==='GetSolutionSummary')return ok({HeadField:{SlnPath:saved?'C:/copy.fasln':'C:/source.fasln'}});
  assert.equal(method,'Save');saved=true;return ok({path:'C:/copy.fasln'});
 });
 const value=await h.workflow.execute('ifa_project_save',{savePath:'C:/copy.fasln'});
 assert.equal(value.pathVerified,true);assert.equal(value.verified,false);assert.equal(value.persistenceVerified,false);
 assert.equal(value.businessOk,false);assert.equal(value.outcome,'save-as-native-context-unconfirmed');
 assert.ok(!h.calls.some(c=>c.method==='Open'||c.method==='CloseProject'));
});
test('ambiguous PLC names return candidates rather than arbitrary first match', async () => {
  const h = harness(() => ok([{ identity: '1', name: 'PLC' }, { identity: '2', name: 'PLC' }]));
  const result = await h.workflow.execute('ifa_logic_device_by_name', { name: 'PLC' });
  assert.equal(result.error.kind, 'AMBIGUOUS_NAME'); assert.equal(result.candidates.length, 2);
});
test('successful compile request plus unchanged diagnostics remains unconfirmed', async () => {
  const rows = [{ id: 1, type: '信息', info: '编译完成' }];
  const h = harness(method => ok(method === 'Compile' ? true : rows), { compileWaitMs: 5 });
  const result = await h.workflow.execute('ifa_compile', { deviceId: 'd' });
  assert.equal(result.completion, 'unconfirmed'); assert.equal(result.compilePassed, null); assert.equal(result.businessOk, false);
});
test('changed terminal diagnostics with errors fail compilation', async () => {
  let count = 0;
  const h = harness(method => {
    if (method === 'Compile') return ok(true);
    return ok(count++ === 0 ? [] : [{ id: 1, type: '错误', info: '非法标记' }, { id: 2, type: '信息', info: '编译完成' }]);
  }, { compileWaitMs: 50 });
  const result = await h.workflow.execute('ifa_compile', { deviceId: 'd' });
  assert.equal(result.completion, 'confirmed'); assert.equal(result.compilePassed, false); assert.equal(result.errorCount, 1);
});
test('changed terminal diagnostics without errors can confirm compile success', async () => {
  let count = 0;
  const h = harness(method => ok(method === 'Compile' ? true : count++ === 0 ? [] : [{ id: 1, type: '信息', info: '编译完成' }]), { compileWaitMs: 50 });
  const result = await h.workflow.execute('ifa_compile', { deviceId: 'd' });
  assert.equal(result.compilePassed, true); assert.ok(result.runId); assert.notEqual(result.baselineFingerprint, result.diagnosticsFingerprint);
});
test('compiler failure code 10045 still collects fresh completion diagnostics', async () => {
  let count = 0;
  const h = harness(method => method === 'Compile' ? { ...ok(false), businessOk: false, code: 10045 } : ok(count++ === 0 ? [] : [{ type: 'ERROR', info: '非法表达式' }, { type: 'INFO', info: '构建完成--1错误,0警告' }]), { compileWaitMs: 50 });
  const result = await h.workflow.execute('ifa_compile', { deviceId: 'd' });
  assert.equal(result.completion, 'confirmed'); assert.equal(result.compilePassed, false); assert.equal(result.errorCount, 1);
});
test('backend compile failure cannot be overridden by zero-error diagnostics', async () => {
  let count = 0;
  const h = harness(method => method === 'Compile' ? { ...ok(false), businessOk: false, code: 10045 } : ok(count++ === 0 ? [] : [{ type: 'INFO', info: '构建完成--0错误,0警告' }]), { compileWaitMs: 50 });
  assert.equal((await h.workflow.execute('ifa_compile', { deviceId: 'd' })).compilePassed, false);
});
test('list tools honor local pagination without sending paging keys to iFA', async () => {
  const h = harness((method, input) => { assert.deepEqual(input, {}); return ok([{ name: 'A' }, { name: 'B' }, { name: 'C' }]); });
  const result = await h.workflow.execute('ifa_logic_devices', { limit: 1, offset: 1 });
  assert.deepEqual(result.data, [{ name: 'B' }]); assert.equal(result.pagination.nextOffset, 2); assert.equal(result.pagination.totalCount, 3);
});
test('typed method creation uses explicit type setup when create API ignores it', async () => {
  let state = { name: 'Typed', returnType: '', ReturnChoiceType: '', language: 'sT', body: 'Typed := 1;' };
  const h = harness((method, input) => {
    if (method === 'GetLogicChildrenNodes') return ok([]);
    if (method === 'CreateSTMethod') return ok('new-id');
    if (method === 'GetSTMethod') return ok(structuredClone(state));
    if (method === 'UpdateSTMethod') { state = structuredClone(input.method); return ok(true); }
    throw Error(method);
  });
  const result = await h.workflow.execute('ifa_st_method_create', { deviceId: 'd', parentId: 'fb', method: { name: 'Typed', language: 'sT', returnType: 'DINT', body: 'Typed := 1;' } });
  assert.equal(result.businessOk, true); assert.equal(result.readback.data.returnType, 'DINT');
  assert.equal(h.calls.filter(x => x.method === 'CreateSTMethod').length, 1);
  assert.equal(h.calls.filter(x => x.method === 'UpdateSTMethod').length, 1);
});
test('explicit close acknowledgement plus consistent no-resource reads confirms closed state', async () => {
  let closed = false;
  const h = harness(method => {
    if (method === 'CloseProject') { closed = true; return ok(true); }
    if (method === 'GetPlcs') return ok([]);
    if (closed) return { ...ok(null), businessOk: false, code: 10014 };
    return ok({ HeadField: { SlnPath: 'C:/fixture.fasln' } });
  });
  const result = await h.workflow.execute('ifa_project_close', { isSave: 'true' });
  assert.equal(result.businessOk, true); assert.equal(result.verified, true); assert.equal(result.outcome, 'closed');
});
test('P1 MCP handshake and all tool schemas are accepted by the official client', async t => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['server/index.mjs'], cwd: packageRoot, stderr: 'pipe', env: { ...process.env, IFA_PHASE: 'P1' } });
  const client = new Client({ name: 'p1-schema-test', version: '0.2.0' });
  t.after(() => client.close()); await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 56); assert.ok(tools.some(x => x.name === 'ifa_st_program_update' && !x.annotations.readOnlyHint));
  assert.ok(tools.every(x => !/hmi|download|scan_device/.test(x.name)));
  const capabilities = (await client.callTool({ name: 'ifa_capabilities', arguments: {} })).structuredContent;
  assert.equal(capabilities.tools.length, 56); assert.equal(capabilities.exposedRpcs.length, 53);
  assert.deepEqual(capabilities.tools.map(t => t.name).sort(), tools.map(t => t.name).sort());
  const invalid = await client.callTool({ name: 'ifa_st_program_update', arguments: { deviceId: 2 } }); assert.equal(invalid.isError, true);
});
