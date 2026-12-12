import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadApiRoot } from '../server/proto.mjs';
import { packageRoot } from '../server/config.mjs';
import { ApiClient } from '../server/api.mjs';
import { Workflows } from '../server/workflows.mjs';
import { P2_OPERATIONS } from '../server/p2-operations.mjs';
import { ALL_OPERATIONS } from '../server/operations.mjs';
import { inputSchema } from '../server/schema.mjs';
const root = await loadApiRoot(), extraRoot = await loadApiRoot('ifa-1.5.3.5');
const ok = data => ({ transportOk: true, businessOk: true, code: 0, data });
const device = { identity: 'plc', name: 'PLC', deviceMD5: 'model' };
const tree = { identity: 'project', children: [{ identity: 'plc', deviceId: 'plc', children: [{ identity: 'parent', children: [] }] }] };
function harness(handler) {
  const calls = [];
  const client = { root, methodFor: (s, m) => root.lookupService(s).methods[m] || extraRoot.lookupService(s).methods[m], invoke: async (s, m, i) => {
    calls.push({ s, m, i });
    const result = await handler(m, i); if (result) return result;
    if (m === 'GetProjectTreeExportNodeItem') return ok(tree);
    if (m === 'GetDeviceItems') return ok([device]);
    if (['GetDevicePortItems', 'GetLinksByPort', 'GetDeviceProtocolItems'].includes(m)) return ok([]);
    throw Error('Unexpected RPC ' + m);
  } };
  return { calls, flow: new Workflows(client, { snapshotsDir: path.join(packageRoot, 'artifacts', 'p2-unit', crypto.randomUUID()) }) };
}
test('P2 covers all planned RPCs except explicitly deferred HMI connection', () => {
  const rows = JSON.parse(fs.readFileSync(path.join(packageRoot, 'tests/fixtures/planned-methods.json'), 'utf8')).map(rpc=>[null,null,rpc]);
  assert.equal(rows.length, 56); assert.equal(P2_OPERATIONS.length, 55);
  assert.deepEqual(rows.map(r => r[2]).filter(r => r !== 'ConnectHMIToPLC').sort(), P2_OPERATIONS.map(o => o.rpc).sort());
  assert.equal(new Set(ALL_OPERATIONS.map(o => o.name)).size, 120);
});
test('both Proto versions stay independent and every P2 input has a strict serializable schema', () => {
  assert.ok(!root.lookupService('DeviceSystem.v1.IDeviceSystemService').methods.GetAllProtocolItems);
  for (const op of P2_OPERATIONS) {
    const method = root.lookupService(op.service).methods[op.rpc] || extraRoot.lookupService(op.service).methods[op.rpc];
    const schema = z.toJSONSchema(inputSchema(method.resolvedRequestType, op)); assert.equal(schema.additionalProperties, false);
  }
});
test('all six actual XML exchange operations stop before any RPC', async () => {
  for (const op of P2_OPERATIONS.filter(o => o.restricted)) {
    const h = harness(() => { throw Error('must not call'); });
    const type = root.lookupService(op.service).methods[op.rpc].resolvedRequestType;
    const args = Object.fromEntries(type.fieldsArray.map(f => [f.name, 'fixture']));
    assert.equal((await h.flow.execute(op.name, args)).error.kind, 'SCOPE_RESTRICTED'); assert.equal(h.calls.length, 0);
  }
  assert.equal(P2_OPERATIONS.filter(o => o.restricted).length, 6);
});
test('successful rename requires matching readback and retains a snapshot', async () => {
  let name = 'PLC';
  const h = harness((m, i) => m === 'GetDeviceItems' ? ok([{ ...device, name }]) : m === 'RenameDevice' ? (name = i.name, ok(true)) : undefined);
  const result = await h.flow.execute('ifa_device_rename', { deviceId: 'plc', name: 'Changed' });
  assert.equal(result.verified, true); assert.ok(fs.existsSync(result.snapshot.file));
});
test('rename acknowledgement cannot hide a wrong name returned by the IDE', async () => {
  const h = harness(m => m === 'RenameDevice' ? ok(true) : undefined);
  const result = await h.flow.execute('ifa_device_rename', { deviceId: 'plc', name: 'Changed' });
  assert.equal(result.businessOk, false); assert.equal(result.outcome, 'acknowledged-but-readback-unconfirmed');
});
test('duplicate device names and unknown delete targets never mutate', async () => {
  const h = harness(() => undefined);
  assert.equal((await h.flow.execute('ifa_device_create', { name: 'PLC', md5Code: 'm', parentNodeId: 'p' })).error.kind, 'DUPLICATE');
  assert.equal((await h.flow.execute('ifa_device_delete', { deviceId: 'unknown' })).error.kind, 'NOT_FOUND');
  assert.ok(h.calls.every(c => c.m.startsWith('Get')));
});
test('device creation timeout is unknown and not retried', async () => {
  const h = harness(m => m === 'CreateDevice' ? { transportOk: false, businessOk: false, error: { kind: 'TIMEOUT' } } : undefined);
  assert.equal((await h.flow.execute('ifa_device_create', { name: 'New', md5Code: 'm', parentNodeId: 'p' })).outcome, 'unknown');
  assert.equal(h.calls.filter(c => c.m === 'CreateDevice').length, 1);
});
test('task period ignored by the backend is reported as a concrete difference', async () => {
  let made = false;
  const h = harness(m => m === 'CreateTask' ? (made = true, ok('task')) : m === 'GetAllTasks' ? ok(made ? [{ identity: 'task', name: 'Cycle', taskSettings: { kind: 'cyclic', interval: 20, intervalUnit: 'ms' }, pous: [] }] : []) : undefined);
  const result = await h.flow.execute('ifa_task_create', { deviceId: 'plc', parentNodeId: 'parent', task: { name: 'Cycle', taskSettings: { kind: 'cyclic', interval: 50, intervalUnit: 'ms' } } });
  assert.equal(result.businessOk, false); assert.ok(result.verificationDifferences.some(d => d.path === 'taskSettings.interval'));
});
test('ST text operations reject graph pages and XML before writing', async () => {
  const h = harness(() => undefined);
  const result = await h.flow.execute('ifa_node_text_update', { businessId: 2, deviceId: 'plc', nodeId: 'parent', nodeTextInfo: { Text: '<xml/>', Extension: 'XML' } });
  assert.equal(result.error.kind, 'ST_ONLY'); assert.ok(h.calls.every(c => c.m.startsWith('Get')));
});
test('IP writes cannot target an unobserved port', async () => {
  const h = harness(m => m === 'GetDeviceIPInProject' ? ok([{ identity: 'known' }]) : undefined);
  const result = await h.flow.execute('ifa_project_ip_set', { deviceId: 'plc', ipInfo: { identity: 'other', IpAddress: '192.0.2.1' } });
  assert.equal(result.error.kind, 'NOT_FOUND'); assert.ok(!h.calls.some(c => c.m === 'SetDeviceIPInProject'));
});
test('library file must exist before install; no shared library changes in this test', async () => {
  const h = harness(m => m === 'GetAllUserLibraries' ? ok([]) : undefined);
  assert.equal((await h.flow.execute('ifa_user_library_install', { libPath: 'missing.library' })).error.kind, 'INPUT');
  assert.ok(!h.calls.some(c => c.m === 'InstallUserLibrary'));
});
test('library install saves the source file and verifies the resulting catalog; uninstall uses an exact full version', async () => {
  const dir = path.join(packageRoot, 'artifacts', 'p2-unit', crypto.randomUUID()); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'Test.library'); fs.writeFileSync(file, 'mock library bytes');
  let libraries = [];
  const h = harness(m => {
    if (m === 'GetAllUserLibraries') return ok([...libraries]);
    if (m === 'InstallUserLibrary') { libraries = [{ name: 'Test', defaultResolution: 'Test, 1.0.0.0 (Test)' }]; return ok(true); }
    if (m === 'UninstallUserLibrary') { libraries = []; return ok(true); }
  });
  const installed = await h.flow.execute('ifa_user_library_install', { libPath: file });
  assert.equal(installed.verified, true); assert.equal(fs.readFileSync(installed.snapshot.libraryFile, 'utf8'), 'mock library bytes');
  assert.equal((await h.flow.execute('ifa_user_library_uninstall', { libName: 'Test', version: '1.0' })).error.kind, 'NOT_FOUND');
  assert.equal((await h.flow.execute('ifa_user_library_uninstall', { libName: 'Test', version: '1.0.0.0' })).verified, true);
});
test('ST readback preserves literal spaces when comparing content', async () => {
  const stTree = { identity: 'project', children: [{ identity: 'pou', deviceId: 'plc', type: 236 }] };
  const h = harness(m => {
    if (m === 'GetProjectTreeExportNodeItem') return ok(stTree);
    if (m === 'GetSTProgram') return ok({ language: 'sT' });
    if (m === 'GetNodeDocumentString') return ok({ Extension: 'ST', Text: "PROGRAM Text\nBody\ns := 'ab';\nEndBody\nEND_PROGRAM" });
    if (m === 'UploadNodeDocumentString') return ok(true);
  });
  const result = await h.flow.execute('ifa_node_text_update', { businessId: 2, deviceId: 'plc', nodeId: 'pou', nodeTextInfo: { Extension: 'ST', Text: "PROGRAM Text\nBody\ns := 'a b';\nEndBody\nEND_PROGRAM" } });
  assert.equal(result.businessOk, false); assert.equal(result.verified, false);
});
test('link deletion and protocol removal with unknown IDs are rejected before writing', async () => {
  const h = harness(() => undefined);
  assert.equal((await h.flow.execute('ifa_link_delete', { linkId: 'unknown' })).error.kind, 'NOT_FOUND');
  assert.equal((await h.flow.execute('ifa_protocol_remove', { parentPortId: 'port', protocolId: 'unknown' })).error.kind, 'NOT_FOUND');
  assert.ok(h.calls.every(c => c.m.startsWith('Get')));
});

test('generic subdevice creation cannot be verified under a different parent',async()=>{
 const current=structuredClone(tree);current.children[0].children.push({identity:'other',children:[]});
 const h=harness(m=>{
  if(m==='GetProjectTreeExportNodeItem')return ok(structuredClone(current));
  if(m==='GetDevicePortItems')return ok([{portID:'parent'}]);
  if(m==='AddSubDevice'){current.children[0].children[1].children.push({identity:'new',name:'Slave'});return ok(true);}
 });
 const result=await h.flow.execute('ifa_subdevice_add',{portId:'parent',subDeviceMd5Code:'model',subDeviceName:'Slave'});
 assert.equal(result.verified,false);assert.equal(result.businessOk,false);
});
test('unimplemented newer RPC is an error and never falls back to a mutation', async () => {
  const h = harness(m => { assert.equal(m, 'GetAllProtocolItems'); return { transportOk: false, businessOk: false, error: { kind: 'GRPC_STATUS', grpcStatus: '12' } }; });
  assert.equal((await h.flow.execute('ifa_protocols_list', {})).error.grpcStatus, '12'); assert.equal(h.calls.length, 1);
});
test('ApiClient selects isolated newer method types only when absent in the installed profile', () => {
  const client = new ApiClient({ profile: 'ifa-1.5.2.5' }, root, { extraRoot, log: false });
  assert.equal(client.methodFor('DeviceSystem.v1.IDeviceSystemService', 'GetAllProtocolItems').root, extraRoot);
  assert.equal(client.methodFor('DeviceSystem.v1.IDeviceSystemService', 'CreateDevice').root, root);
});

test('new profile uses new common RPCs and falls back only for legacy-only methods',()=>{
 const D='DeviceSystem.v1.IDeviceSystemService';
 const client=new ApiClient({profile:'ifa-1.5.3.5'},extraRoot,{extraRoot:root,log:false});
 assert.equal(client.methodFor(D,'CreateDevice').root,extraRoot);
 assert.equal(client.methodFor(D,'AssignPort').root,root);
 const op=P2_OPERATIONS.find(x=>x.name==='ifa_device_create_by_type');const schema=inputSchema(client.methodFor(D,op.rpc).resolvedRequestType,op);
 const args={deviceName:'Test',typeName:'EVO521-0808TN(TP)',deviceVersion:'V1.6',parentNodeId:'root'};
 assert.equal(schema.safeParse(args).success,true);assert.equal(schema.safeParse({...args,additionInfo:{invented:true}}).success,false);
});

test('new subdevice schema preserves optional slot and safely accepts the legacy parent alias',()=>{
 const op=P2_OPERATIONS.find(x=>x.rpc==='AddSubDevice'),method=extraRoot.lookupService(op.service).methods[op.rpc],schema=inputSchema(method.resolvedRequestType,op),base={subDeviceMd5Code:'md5',subDeviceName:'IO'};
 assert.equal(schema.safeParse({...base,portId:'parent'}).success,true);
 assert.equal(schema.safeParse({...base,parentId:'parent'}).success,true);
 assert.equal(schema.safeParse({...base,parentId:'parent',subDeviceOrder:0}).success,true);
 assert.equal(schema.safeParse({...base,parentId:'a',portId:'b'}).success,false);
 assert.equal(schema.safeParse(base).success,false);
});

test('new subdevices may use a real hardware module parent while POU IDs remain forbidden',async()=>{
 for(const type of [206,236]){
  const parent={identity:'coupler',name:'Coupler',deviceId:'plc',type,children:[]},localTree={identity:'project',children:[{identity:'plc',deviceId:'plc',children:[parent]}]};
  const h=harness((m,i)=>{if(m==='GetProjectTreeExportNodeItem')return ok(structuredClone(localTree));if(m==='AddSubDevice'){parent.children.push({identity:'io',name:'IO',deviceId:'plc',type:206,children:[]});return ok({identity:'io'});}});
  h.flow.client.methodFor=(s,m)=>extraRoot.lookupService(s).methods[m]||root.lookupService(s).methods[m];
  const result=await h.flow.execute('ifa_subdevice_add',{parentId:'coupler',subDeviceMd5Code:'md5',subDeviceName:'IO'});
  assert.equal(result.businessOk,type===206);assert.equal(h.calls.filter(x=>x.m==='AddSubDevice').length,type===206?1:0);
 }
});
test('official SDK discovers all 123 tools and matching capability entries', async t => {
  const client = new Client({ name: 'p2-test', version: '0.3.0' }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['server/index.mjs'], cwd: packageRoot, stderr: 'pipe', env: { ...process.env, IFA_PHASE: 'P2' } }));
  const { tools } = await client.listTools(); assert.equal(tools.length, 123);
  const capability = (await client.callTool({ name: 'ifa_capabilities', arguments: {} })).structuredContent;
  assert.equal(capability.phase, 'P2'); assert.equal(capability.tools.length, 123);
  assert.equal(capability.slaveTools.length, 12);
  const deleted = tools.find(t => t.name === 'ifa_device_delete'); assert.equal(deleted.annotations.destructiveHint, true);
  assert.ok(!tools.some(t => /connect_hmi|scan_device|download|online/.test(t.name)));
});
