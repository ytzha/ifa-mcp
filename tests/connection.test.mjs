import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { IfaClient, loadProjectService } from '../server/ifa.mjs';
import { unary } from '../server/grpc.mjs';
import { ApiClient } from '../server/api.mjs';
import { loadApiRoot } from '../server/proto.mjs';
import { loadConfig, validateConfig, packageRoot } from '../server/config.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const service = await loadProjectService();
const base = loadConfig({});
test('schema selection follows recognized installed versions and honors an explicit override',()=>{
 const dir=path.join(packageRoot,'artifacts','profile-test-'+crypto.randomUUID());fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,'IFAversion.xml'),'<BaseVersion>V1.5.3.5</BaseVersion>');
 assert.equal(loadConfig({IFA_INSTALL_DIR:dir}).profile,'ifa-1.5.3.5');
 assert.equal(loadConfig({IFA_INSTALL_DIR:dir,IFA_SCHEMA_PROFILE:'ifa-1.5.2.5'}).profile,'ifa-1.5.2.5');
 fs.writeFileSync(path.join(dir,'IFAversion.xml'),'<BaseVersion>V1.5.2.5</BaseVersion>');
 assert.equal(loadConfig({IFA_INSTALL_DIR:dir}).profile,'ifa-1.5.2.5');
});
test('new wire encoding maps portId to parentId without inventing an optional slot',async t=>{
 const root=await loadApiRoot('ifa-1.5.3.5'),service=root.lookupService('DeviceSystem.v1.IDeviceSystemService'),m=service.methods.AddSubDevice;
 const config=await fake(t,s=>{const chunks=[];s.on('data',b=>chunks.push(b));s.on('end',()=>{const frame=Buffer.concat(chunks),input=m.resolvedRequestType.decode(frame.subarray(5));assert.equal(input.parentId,'parent');assert.equal(Object.hasOwn(input,'subDeviceOrder'),false);respond(s,m.resolvedResponseType.encode({code:0}).finish());});});
 const client=new ApiClient({...config,profile:'ifa-1.5.3.5'},root,{log:false});assert.equal((await client.invoke(service.fullName.slice(1),'AddSubDevice',{portId:'parent',subDeviceName:'IO',subDeviceMd5Code:'md5'})).businessOk,true);
});
async function fake(t, handler) {
  const server = http2.createServer(), sessions = new Set();
  server.on('session', s => { sessions.add(s); s.on('close', () => sessions.delete(s)); });
  server.on('stream', (s, h) => { s.on('error', () => {}); handler(s, h); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { for (const s of sessions) s.destroy(); await new Promise(resolve => server.close(resolve)); });
  return { ...base, endpoint: `http://127.0.0.1:${server.address().port}`, timeoutMs: 250 };
}
function respond(stream, bytes, status = '0') {
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
  const frame = Buffer.alloc(5); frame.writeUInt32BE(bytes.length, 1); stream.end(Buffer.concat([frame, bytes]));
}
function protoResponse(stream, method, data) {
  respond(stream, service.methods[method].resolvedResponseType.encode(data).finish());
}

test('sequential and overlapping RPCs reuse one connection without cancelling peers', async t => {
  let connections = new Set(), requests = 0;
  const config = await fake(t, s => {
    connections.add(s.session); requests++;
    if (requests === 2) return; // Cancel only this stream.
    setTimeout(() => { if (!s.destroyed) protoResponse(s, 'GetPlcs', { code: 0, data: [] }); }, 15);
  });
  const client = new IfaClient(config, service, { log: false });
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  const controller = new AbortController();
  const cancelled = client.call('GetPlcs', { signal: controller.signal });
  const peer = client.call('GetPlcs');
  setTimeout(() => controller.abort(), 5);
  assert.equal((await cancelled).error.kind, 'CANCELLED');
  assert.equal((await peer).businessOk, true);
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  assert.equal(connections.size, 1); assert.equal(requests, 4);
});

test('stream timeout preserves a shared connection and never retries', async t => {
  const connections = new Set(); let requests = 0;
  const config = await fake(t, s => { connections.add(s.session); if (++requests > 1) protoResponse(s, 'GetPlcs', { code: 0, data: [] }); });
  const client = new IfaClient({ ...config, timeoutMs: 30 }, service, { log: false });
  assert.equal((await client.call('GetPlcs')).error.kind, 'TIMEOUT');
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  assert.equal(connections.size, 1); assert.equal(requests, 2);
});

test('GOAWAY retires a connection; a later explicit call opens a new one', async t => {
  const connections = new Set(); let requests = 0;
  const config = await fake(t, s => {
    connections.add(s.session); requests++;
    if (requests === 1) s.session.goaway();
    protoResponse(s, 'GetPlcs', { code: 0, data: [] });
  });
  const client = new IfaClient(config, service, { log: false });
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  assert.equal(connections.size, 2); assert.equal(requests, 2);
});

test('connection loss fails current calls without replay, then permits recovery', async t => {
  let requests = 0;
  const config = await fake(t, s => {
    if (++requests === 1) { s.session.destroy(); return; }
    protoResponse(s, 'GetPlcs', { code: 0, data: [] });
  });
  const client = new IfaClient(config, service, { log: false });
  assert.equal((await client.call('GetPlcs')).transportOk, false);
  assert.equal(requests, 1);
  assert.equal((await client.call('GetPlcs')).businessOk, true);
  assert.equal(requests, 2);
});

test('local configuration rejects remote endpoints and invalid limits', () => {
  for (const endpoint of ['http://example.com:9000', 'http://127.0.0.1:9000/path', 'http://user:secret@localhost:9000', 'https://localhost:9000']) {
    assert.throws(() => validateConfig({ ...base, endpoint }));
  }
  assert.throws(() => validateConfig({ ...base, timeoutMs: NaN }));
});
test('official Proto method set is loaded; mutation is not exposed by P0 client', async () => {
  assert.equal(Object.keys(service.methods).length, 20);
  assert.ok(service.methods.CreateStandardProject);
  await assert.rejects(new IfaClient(base, service, { log: false }).call('CreateStandardProject'), /未开放/);
});
test('no project with successful false is a normal state', async t => {
  const config = await fake(t, s => protoResponse(s, 'HasActiveProject', { code: 0, message: '成功', data: false }));
  const result = await new IfaClient(config, service, { log: false }).call('HasActiveProject');
  assert.equal(result.transportOk, true); assert.equal(result.businessOk, true); assert.equal(result.projectState, 'none');
});
test('installed no-resource error is retained and never converted to no project', async t => {
  const config = await fake(t, s => protoResponse(s, 'HasActiveProject', { code: 10014, message: '获取资源失败' }));
  const result = await new IfaClient(config, service, { log: false }).call('HasActiveProject');
  assert.equal(result.transportOk, true); assert.equal(result.businessOk, false); assert.equal(result.code, 10014); assert.equal(result.projectState, 'unknown');
});
test('PLC list data preserves identity and name', async t => {
  const type = service.methods.GetPlcs.resolvedResponseType;
  const dataField = type.fields.data.resolvedType;
  const fields = Object.keys(dataField.fields);
  const item = Object.fromEntries(fields.filter(k => dataField.fields[k].type === 'string').map(k => [k, k === 'name' ? 'PLC_TEST' : 'fixture']));
  const config = await fake(t, s => protoResponse(s, 'GetPlcs', { code: 0, message: '成功', data: [item] }));
  const result = await new IfaClient(config, service, { log: false }).call('GetPlcs');
  assert.equal(result.businessOk, true); assert.equal(result.data.length, 1);
  assert.deepEqual(result.data[0], type.toObject(type.create({ data: [item] }), { defaults: true, longs: String, enums: String, bytes: String }).data[0]);
});
test('stalled service returns bounded timeout', async t => {
  const config = await fake(t, () => {}), start = Date.now();
  const result = await new IfaClient(config, service, { log: false }).call('GetPlcs');
  assert.equal(result.error.kind, 'TIMEOUT'); assert.ok(Date.now() - start < 2000);
});
test('request cancellation tears down the active request', async t => {
  const config = await fake(t, () => {}), controller = new AbortController();
  const work = new IfaClient(config, service, { log: false }).call('GetPlcs', { signal: controller.signal });
  controller.abort(); assert.equal((await work).error.kind, 'CANCELLED');
});
test('gRPC error status is separate from business status', async t => {
  const config = await fake(t, s => respond(s, Buffer.alloc(0), '12'));
  const result = await new IfaClient(config, service, { log: false }).call('GetPlcs');
  assert.equal(result.transportOk, false); assert.equal(result.error.grpcStatus, '12');
});
test('malformed frame is rejected', async t => {
  const config = await fake(t, s => { s.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '0' }); s.end(Buffer.from([0, 0, 0, 0, 5])); });
  const result = await new IfaClient(config, service, { log: false }).call('GetPlcs');
  assert.equal(result.error.kind, 'PROTOCOL');
});
test('oversized response is rejected before protobuf decoding', async t => {
  const config = { ...await fake(t, s => respond(s, Buffer.alloc(1200))), maxResponseBytes: 1024 };
  const result = await new IfaClient(config, service, { log: false }).call('GetPlcs'); assert.equal(result.error.kind, 'RESPONSE_TOO_LARGE');
});
test('closed service yields a connection error', async () => {
  const result = await new IfaClient({ ...base, endpoint: 'http://127.0.0.1:1', timeoutMs: 300 }, service, { log: false }).call('GetPlcs');
  assert.equal(result.transportOk, false); assert.equal(result.error.kind, 'CONNECTION');
});

test('method header normalization keeps original placeholder metadata intact', async t => {
  const root = await loadApiRoot(), logic = root.lookupService('OpenApiLogic.v1.ILogicDeviceService');
  for (const validHeader of [true,false]) {
    const config = await fake(t, (s,h) => {
      const method = h[':path'].split('/').at(-1);
      const data = method === 'GetSTMethod' ? {name:'ReadValue',ReturnChoiceType:'returnChoiceType',language:'sT',body:'ReadValue := 1;'} : {Extension:'ST',Text:validHeader ? 'METHOD PUBLIC ReadValue : DINT\nBody\nReadValue := 1;\nEndBody' : 'unparseable'};
      const type = logic.methods[method].resolvedResponseType;
      respond(s,type.encode(type.fromObject({code:0,data})).finish());
    });
    const value = await new ApiClient(config,root,{log:false}).invoke(logic.fullName.slice(1),'GetSTMethod',{deviceId:'d',nodeId:'n'});
    assert.equal(value.businessOk,true); assert.equal(value.serverData.ReturnChoiceType,'returnChoiceType');
    if (validHeader) { assert.equal(value.data.ReturnChoiceType,'DINT'); assert.equal(value.returnTypeSource.header,'METHOD PUBLIC ReadValue : DINT'); }
    else { assert.ok(value.metadataWarning); assert.equal(Object.hasOwn(value.data,'ReturnChoiceType'),false); }
  }
});
test('official MCP client initializes, discovers five read-only tools and invokes them', async t => {
  const config = await fake(t, (s, h) => {
    const method = h[':path'].split('/').at(-1);
    protoResponse(s, method, method === 'GetPlcs' ? { code: 0, message: '成功', data: [] } : { code: 0, message: '成功', data: method === 'HasActiveProject' ? false : undefined });
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['server/index.mjs'], cwd: packageRoot,
    env: { ...process.env, IFA_PHASE: 'P0', IFA_ENDPOINT: config.endpoint, IFA_TIMEOUT_MS: '500' }, stderr: 'pipe' });
  const client = new Client({ name: 'ifa-p0-tests', version: '0.1.0' });
  t.after(async () => client.close());
  await client.connect(transport);
  const tools = await client.listTools(); assert.equal(tools.tools.length, 5);
  assert.ok(tools.tools.every(tool => tool.annotations.readOnlyHint && !/create|write|download|hmi/.test(tool.name)));
  const result = await client.callTool({ name: 'ifa_plcs_list', arguments: {} });
  assert.equal(result.isError, false); assert.equal(result.structuredContent.businessOk, true);
  const status = await client.callTool({ name: 'ifa_project_status', arguments: {} });
  assert.equal(status.structuredContent.projectState, 'none');
  const cap = await client.callTool({ name: 'ifa_capabilities', arguments: {} }); assert.equal(cap.structuredContent.hmi, '暂不实施');
  const diag = await client.callTool({ name: 'ifa_connection_status', arguments: {} }); assert.equal(diag.structuredContent.reachable, true);
});
