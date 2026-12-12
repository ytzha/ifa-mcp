import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(import.meta.dirname, '..');
const originalTool = 'ifa_capabilities';

test('Modbus TCP tools validate, probe, read, deny partial writes and run a confirmed loopback test', async t => {
  const peer = await createPeer();
  t.after(() => peer.close());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifa-modbus-acceptance-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const configPath = path.join(tmp, '中文 complete-map.json');
  writeConfig(configPath, peer.port, completeConfig());
  const mcp = await connectMcp(configPath);
  t.after(() => mcp.close());

  const listed = await mcp.client.listTools();
  const toolNames = listed.tools.map(tool => tool.name);
  assert.ok(toolNames.includes(originalTool), 'the original IFA capabilities tool remains registered');
  for (const name of ['ifa_modbus_validate_mapping', 'ifa_modbus_probe', 'ifa_modbus_read', 'ifa_modbus_write', 'ifa_modbus_run_test']) {
    assert.ok(toolNames.includes(name), `${name} is registered when Modbus is configured`);
  }

  const audit = await call(mcp.client, 'ifa_modbus_validate_mapping', {});
  assert.equal(audit.isError, false);
  assert.equal(audit.structuredContent.ok, true);
  assert.equal(audit.structuredContent.network_io_performed, false);
  assert.equal(peer.frames.length, 0, 'mapping validation performs no socket I/O');

  const probe = await call(mcp.client, 'ifa_modbus_probe', {});
  assert.equal(probe.isError, false);
  assert.equal(probe.structuredContent.tcp_connected, true);
  assert.equal(peer.frames.length, 0, 'probe opens TCP without sending Modbus frames');

  const read = await call(mcp.client, 'ifa_modbus_read', { names: ['input', 'req', 'ack', 'out'] });
  assert.equal(read.isError, false);
  assert.deepEqual(read.structuredContent.values, { input: 0, req: 0, ack: 0, out: 0 });
  assert.deepEqual(Object.keys(read.structuredContent.raw), ['input', 'req', 'ack', 'out']);
  assert.ok(peer.frames.length > 0);
  assert.ok(peer.frames.every(frame => frame.unit === 255));
  assert.ok(peer.frames.some(frame => frame.functionCode === 3));

  const beforeDeniedWrite = peer.frames.length;
  const unconfirmed = await call(mcp.client, 'ifa_modbus_write', {
    writes: [{ name: 'input', value: 21 }]
  });
  assert.equal(unconfirmed.isError, true);
  assert.equal(peer.frames.length, beforeDeniedWrite, 'unconfirmed writes send no frame');

  const partialPath = path.join(tmp, 'partial-map.json');
  const partial = completeConfig();
  delete partial.debug_write_allowlist;
  partial.variables = partial.variables.filter(row => row.name !== 'req');
  partial.project_memory.variables = partial.project_memory.variables.filter(row => row.name !== 'req');
  partial.project_memory.coverage = 'partial';
  writeConfig(partialPath, peer.port, partial);
  const partialMcp = await connectMcp(partialPath);
  t.after(() => partialMcp.close());
  const denied = await call(partialMcp.client, 'ifa_modbus_write', {
    writes: [{ name: 'input', value: 21 }], confirm_write: true
  });
  assert.equal(denied.isError, true, 'writes against a partial map are denied as tool errors');
  assert.equal(peer.frames.length, beforeDeniedWrite, 'denied writes send no Modbus frame');

  const overlapPath = path.join(tmp, 'overlap-map.json');
  const overlap = completeConfig();
  overlap.variables.find(row => row.name === 'out').address = 0;
  overlap.variables.find(row => row.name === 'out').plc_address = '%MW0';
  writeConfig(overlapPath, peer.port, overlap);
  const overlapMcp = await connectMcp(overlapPath);
  t.after(() => overlapMcp.close());
  const beforeOverlap = peer.frames.length;
  const overlapResult = await call(overlapMcp.client, 'ifa_modbus_validate_mapping', {});
  assert.equal(overlapResult.isError, true, 'overlapping physical mappings are rejected');
  assert.equal(peer.frames.length, beforeOverlap, 'overlap validation sends no Modbus frame');

  const beforeScript = peer.frames.length;
  const firstRun = await call(mcp.client, 'ifa_modbus_run_test', {
    inputs: [{ name: 'input', value: 21 }], request: 'req', ack: 'ack',
    assertions: [{ name: 'out', expected: 42 }], confirm_write: true
  });
  assert.equal(firstRun.isError, false);
  assert.equal(firstRun.structuredContent.passed, true);
  const commitIndex = peer.frames.findIndex((frame, index) =>
    index >= beforeScript && frame.functionCode === 6 && frame.address === 1);
  assert.deepEqual(peer.frames[commitIndex - 1], { unit: 255, functionCode: 3, address: 1, count: 2 },
    'the final read before commit must check both request and acknowledgement');
  assert.deepEqual(firstRun.structuredContent.stages.request.steps[0].before.values, { req: 0, ack: 0 });
  assert.deepEqual(writeFrames(peer.frames.slice(beforeScript)), [
    { address: 0, value: 21 }, { address: 1, value: 1 }
  ]);

  const secondStart = peer.frames.length;
  const secondRun = await call(mcp.client, 'ifa_modbus_run_test', {
    inputs: [{ name: 'input', value: 22 }], request: 'req', ack: 'ack',
    assertions: [{ name: 'out', expected: 44 }], confirm_write: true
  });
  assert.equal(secondRun.isError, false);
  assert.equal(secondRun.structuredContent.passed, true);
  assert.deepEqual(writeFrames(peer.frames.slice(secondStart)), [
    { address: 0, value: 22 }, { address: 1, value: 2 }
  ], 'each run writes input before request and advances the request value');

  peer.setRegister(1, 9);
  peer.setRegister(2, 8);
  const staleStart = peer.frames.length;
  const stale = await call(mcp.client, 'ifa_modbus_run_test', {
    inputs: [{ name: 'input', value: 23 }], request: 'req', ack: 'ack',
    assertions: [{ name: 'out', expected: 46 }], confirm_write: true
  });
  assert.equal(stale.isError, true);
  assert.equal(stale.structuredContent.failed_stage, 'initial_sequence');
  assert.deepEqual(writeFrames(peer.frames.slice(staleStart)), [], 'an unfinished request is detected before any write');

  peer.setRegister(1, 2);
  peer.setRegister(2, 2);
  peer.mismatchNextWriteAt = 0;
  const mismatchStart = peer.frames.length;
  const mismatch = await call(mcp.client, 'ifa_modbus_run_test', {
    inputs: [{ name: 'input', value: 24 }], request: 'req', ack: 'ack',
    assertions: [{ name: 'out', expected: 48 }], confirm_write: true
  });
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.structuredContent.failed_stage, 'inputs');
  assert.deepEqual(writeFrames(peer.frames.slice(mismatchStart)), [{ address: 0, value: 24 }],
    'a failed input readback prevents the request commit');

  peer.sequenceAfterInput = { req: 99, ack: 98 };
  const changedStart = peer.frames.length;
  const changed = await call(mcp.client, 'ifa_modbus_run_test', {
    inputs: [{ name: 'input', value: 25 }], request: 'req', ack: 'ack',
    assertions: [{ name: 'out', expected: 50 }], confirm_write: true
  });
  assert.equal(changed.isError, true);
  assert.equal(changed.structuredContent.failed_stage, 'precommit_sequence');
  assert.deepEqual(changed.structuredContent.stages.initial_sequence, { req: 2, ack: 2 });
  assert.deepEqual(changed.structuredContent.stages.precommit_sequence, { req: 99, ack: 98 });
  assert.deepEqual(writeFrames(peer.frames.slice(changedStart)), [{ address: 0, value: 25 }],
    'a request that changed during input preparation must not be overwritten');
});

test('Modbus write eligibility matches explicit byte order, word order and allowlist checks', async t => {
  const peer = await createPeer();
  t.after(() => peer.close());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifa-modbus-eligibility-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const configPath = path.join(tmp, 'map.json');
  const config = completeConfig();
  config.defaults = { byte_order: 'big', word_order: 'big' };
  delete config.variables[0].byte_order;
  config.variables.push({
    name: 'wide', type: 'DINT', address: 4, plc_address: '%MD2', access: 'rw', byte_order: 'big'
  });
  config.project_memory.variables.push({ name: 'wide', type: 'DINT', plc_address: '%MD2' });
  config.debug_write_allowlist.push('wide');
  writeConfig(configPath, peer.port, config);
  const mcp = await connectMcp(configPath);
  t.after(() => mcp.close());
  const eligible = async () => {
    const listed = await call(mcp.client, 'ifa_modbus_list_variables', {});
    assert.equal(listed.isError, false);
    return listed.structuredContent.variables.filter(item => item.write_eligible).map(item => item.name);
  };
  const assertDenied = async name => {
    const result = await call(mcp.client, 'ifa_modbus_write', {
      writes: [{ name, value: 1 }], confirm_write: true
    });
    assert.equal(result.isError, true);
    assert.equal(peer.frames.length, 0, 'ineligible writes must not issue any Modbus requests');
  };
  assert.deepEqual(await eligible(), ['req'], 'defaults are insufficient for explicit write calibration');
  await assertDenied('input');
  await assertDenied('wide');
  for (const invalidName of ['req', 'unmapped']) {
    config.debug_write_allowlist = ['req', invalidName];
    writeConfig(configPath, peer.port, config);
    assert.deepEqual(await eligible(), []);
    await assertDenied('req');
  }
});

test('P0 combines 64 adjacent registers, preserves name order and rejects excessive windows before reading', async t => {
  const peer = await createPeer();
  t.after(() => peer.close());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifa-modbus-batch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'batch.json');
  const config = completeConfig();
  config.debug_write_allowlist = [];
  config.project_memory.coverage = 'partial';
  config.variables = Array.from({ length: 64 }, (_, address) => {
    peer.setRegister(address, address + 100);
    const name = 'test' + address;
    return { name, address, type: 'UINT', access: 'r', byte_order: 'big',
      plc_address: '%MW' + address, plc_symbol: name, binding: 'existing' };
  });
  config.project_memory.variables = config.variables.map(({ name, type, plc_address }) => ({ name, type, plc_address, count: 1 }));
  writeConfig(file, peer.port, config);
  const mcp = await connectMcp(file, 'P0');
  t.after(() => mcp.close());
  const tools = (await mcp.client.listTools()).tools.map(tool => tool.name);
  assert.ok(!tools.includes('ifa_modbus_write') && !tools.includes('ifa_modbus_run_test'));
  const names = config.variables.map(v => v.name).reverse();
  const batch = await call(mcp.client, 'ifa_modbus_read', { names });
  assert.equal(batch.isError, false);
  assert.deepEqual(Object.keys(batch.structuredContent.values), names);
  assert.deepEqual(Object.values(batch.structuredContent.values), names.map((_, i) => 163 - i));
  assert.deepEqual(peer.frames, [{ unit: 255, functionCode: 3, address: 0, count: 64 }]);
  const spaced = names.filter((_, i) => i % 2 === 0);
  const rejected = await call(mcp.client, 'ifa_modbus_read', { names: spaced.slice(0, 17) });
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected.structuredContent), /17 windows/);
  assert.equal(peer.frames.length, 1);
  const allowed = await call(mcp.client, 'ifa_modbus_read', { names: spaced.slice(0, 16) });
  assert.equal(allowed.isError, false);
  assert.equal(peer.frames.length, 17);
  assert.ok(peer.frames.slice(1).every(frame => frame.count === 1 && frame.address % 2 === 1));
});

test('manual example, calibration, sampling and cross-area alias audit stay read-only', async t => {
  const peer = await createPeer();
  t.after(() => peer.close());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifa-modbus-doc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'manual.json');
  const docs = process.env.IFA_MODBUS_TEST_EXE
    ? path.dirname(process.env.IFA_MODBUS_TEST_EXE) : path.join(root, 'tools', 'release');
  const text = fs.readFileSync(path.join(docs, 'Modbus接入.md'), 'utf8');
  const config = JSON.parse(text.split('```json')[1].split('```')[0]);
  assert.deepEqual(config.debug_write_allowlist, []);
  assert.equal(config.variables[0].access, 'r');
  config.endpoint.host = '127.0.0.1';
  writeConfig(file, peer.port, config);
  const mcp = await connectMcp(file, 'P0');
  t.after(() => mcp.close());
  const invoke = async (op, args = {}) => (await call(mcp.client, 'ifa_modbus_' + op, args)).structuredContent;
  assert.equal((await invoke('validate_mapping')).ok, true);
  const name = 'debugValue';
  peer.setRegister(0, 0xfe38);
  assert.equal((await invoke('read', { names: [name] })).values[name], -456);
  const sample = await invoke('sample', { names: [name], duration_ms: 0 });
  assert.equal(sample.count, 1);
  assert.equal(sample.samples[0].values[name], -456);
  for (const expected of [-456, 123]) {
    const result = await invoke('wait_for', { name, expected, timeout_ms: 0 });
    assert.equal(result.attempts, 1);
    assert.equal(result.matched, expected === -456);
  }
  Object.assign(config.variables[0], { type: 'DINT', plc_address: '%MD0', word_order: 'little' });
  Object.assign(config.project_memory.variables[0], { type: 'DINT', plc_address: '%MD0' });
  writeConfig(file, peer.port, config);
  peer.setRegister(0, 0x5678);
  peer.setRegister(1, 0x1234);
  const calibration = await invoke('calibrate', { name, expected: 0x12345678 });
  assert.equal(calibration.unique_match, true);
  assert.deepEqual(calibration.matches[0], { byte_order: 'big', word_order: 'little', expected_raw: [0x5678, 0x1234] });
  assert.equal((await invoke('read', { names: [name] })).values[name], 0x12345678);
  assert.ok(peer.frames.every(frame => frame.functionCode === 3));
  const before = peer.frames.length;
  config.variables.push({ name: 'other', type: 'INT', area: 'input', address: 1, plc_address: '%MW1', plc_symbol: 'other', binding: 'existing' });
  config.project_memory.variables.push({ name: 'other', type: 'INT', plc_address: '%MW1', count: 1 });
  writeConfig(file, peer.port, config);
  assert.equal((await invoke('validate_mapping')).internal_ok, false, 'FC04 aliases the second word of an FC03 DINT');
  config.variables.pop();
  config.project_memory.variables.pop();
  config.project_memory.variables.push({ name: 'bit', type: 'BOOL', plc_address: '%MX3.7', count: 1 });
  writeConfig(file, peer.port, config);
  const audit = await invoke('validate_mapping');
  assert.ok(audit.conflicts.some(conflict => conflict.kind === 'project_overlap'));
  assert.equal((await call(mcp.client, 'ifa_modbus_read', { names: [name] })).isError, true);
  assert.equal(peer.frames.length, before);
});

function completeConfig() {
  const rows = [
    { name: 'input', type: 'INT', address: 0, access: 'rw', byte_order: 'big', word_order: 'big', plc_address: '%MW0', plc_symbol: 'input', binding: 'existing' },
    { name: 'req', type: 'UINT', address: 1, access: 'rw', byte_order: 'big', word_order: 'big', plc_address: '%MW1', plc_symbol: 'req', binding: 'existing' },
    { name: 'ack', type: 'UINT', address: 2, access: 'r', byte_order: 'big', word_order: 'big', plc_address: '%MW2', plc_symbol: 'ack', binding: 'existing' },
    { name: 'out', type: 'INT', address: 3, access: 'r', byte_order: 'big', word_order: 'big', plc_address: '%MW3', plc_symbol: 'out', binding: 'existing' }
  ];
  return {
    schema_version: 1,
    endpoint: { host: '127.0.0.1', port: 1, unit_id: 255, timeout_s: 1 },
    debug_write_allowlist: ['input', 'req'],
    variables: rows,
    project_memory: {
      coverage: 'complete', revision: 'loopback-fixture-v1', unresolved: [],
      variables: rows.map(row => ({ name: row.plc_symbol, plc_address: row.plc_address, type: row.type, count: 1 }))
    }
  };
}

function writeConfig(file, port, config) {
  config.endpoint.port = port;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

test('standalone Modbus works without engineering files and defaults to read-only', async t => {
  const peer = await createPeer();
  t.after(() => peer.close());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifa-modbus-standalone-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'fixture.json');
  writeConfig(file, peer.port, completeConfig());
  const mcp = await connectMcp(file, '', true);
  t.after(() => mcp.close());
  const tools = (await mcp.client.listTools()).tools;
  assert.equal(tools.length, 9);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.ok(tools.every(tool => tool.name === 'ifa_capabilities' || tool.name.startsWith('ifa_modbus_')));
  const caps = await call(mcp.client, 'ifa_capabilities', {});
  assert.equal(caps.structuredContent.mode, 'modbus-only');
  assert.equal(caps.structuredContent.readOnly, true);
  assert.equal(peer.frames.length, 0);
  const result = await call(mcp.client, 'ifa_modbus_read', { names: ['input'] });
  assert.deepEqual(result.structuredContent.values, { input: 0 });
  assert.deepEqual(peer.frames, [{ unit: 255, functionCode: 3, address: 0, count: 1 }]);
});

async function connectMcp(configPath, phase = 'P2', standalone = false) {
  const executable = process.env.IFA_MODBUS_TEST_EXE;
  const transport = new StdioClientTransport({
    command: executable ? path.resolve(executable) : process.execPath,
    args: [...(executable ? [] : [path.join(root, 'server', 'index.mjs')]), ...(standalone ? ['--modbus-only'] : [])],
    cwd: root,
    env: {
      ...process.env,
      IFA_PHASE: phase,
      ...(standalone ? { IFA_PROTO_ROOT: path.join(path.dirname(configPath), 'missing-protocol') } : {}),
      IFA_MODBUS_CONFIG: path.resolve(configPath),
      IFA_MODBUS_PYTHON: process.env.IFA_MODBUS_PYTHON || 'python',
      ...(executable ? { PATH: '' } : {})
    },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'ifa-modbus-integration-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return { client, close: async () => { await client.close(); } };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(result.structuredContent, `${name} must return structuredContent; got ${JSON.stringify(result)}`);
  return result;
}

function writeFrames(frames) {
  return frames.filter(frame => frame.functionCode === 6).map(frame => ({
    address: frame.address,
    value: frame.value
  }));
}

async function createPeer() {
  const registers = new Map([[0, 0], [1, 0], [2, 0], [3, 0]]);
  const frames = [];
  const sockets = new Set();
  let mismatchNextWriteAt = null;
  let sequenceAfterInput = null;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 7) {
        const length = pending.readUInt16BE(4);
        const total = 6 + length;
        if (pending.length < total) break;
        const request = pending.subarray(0, total);
        pending = pending.subarray(total);
        const transaction = request.readUInt16BE(0);
        const unit = request[6];
        const pdu = request.subarray(7);
        const fc = pdu[0];
        const frame = { unit, functionCode: fc };
        if (fc === 3) {
          frame.address = pdu.readUInt16BE(1);
          frame.count = pdu.readUInt16BE(3);
          frames.push(frame);
          const data = Buffer.alloc(2 + frame.count * 2);
          data[0] = fc;
          data[1] = frame.count * 2;
          for (let i = 0; i < frame.count; i++) data.writeUInt16BE(registers.get(frame.address + i) || 0, 2 + i * 2);
          send(socket, transaction, unit, data);
        } else if (fc === 6) {
          frame.address = pdu.readUInt16BE(1);
          frame.value = pdu.readUInt16BE(3);
          frames.push(frame);
          const mismatch = mismatchNextWriteAt === frame.address;
          if (mismatch) mismatchNextWriteAt = null;
          else registers.set(frame.address, frame.value);
          if (frame.address === 0 && sequenceAfterInput) {
            registers.set(1, sequenceAfterInput.req);
            registers.set(2, sequenceAfterInput.ack);
            sequenceAfterInput = null;
          }
          if (frame.address === 1) {
            registers.set(2, frame.value);
            registers.set(3, ((registers.get(0) << 16) >> 16) * 2 & 0xffff);
          }
          send(socket, transaction, unit, pdu);
        } else if (fc === 16) {
          frame.address = pdu.readUInt16BE(1);
          frame.count = pdu.readUInt16BE(3);
          frames.push(frame);
          for (let i = 0; i < frame.count; i++) registers.set(frame.address + i, pdu.readUInt16BE(6 + i * 2));
          send(socket, transaction, unit, Buffer.from([fc, pdu[1], pdu[2], pdu[3], pdu[4]]));
        } else {
          frames.push(frame);
          send(socket, transaction, unit, Buffer.from([fc | 0x80, 1]));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    frames,
    setRegister: (address, value) => registers.set(address, value),
    set mismatchNextWriteAt(address) { mismatchNextWriteAt = address; },
    set sequenceAfterInput(pair) { sequenceAfterInput = pair; },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

function send(socket, transaction, unit, pdu) {
  const response = Buffer.alloc(7 + pdu.length);
  response.writeUInt16BE(transaction, 0);
  response.writeUInt16BE(0, 2);
  response.writeUInt16BE(1 + pdu.length, 4);
  response[6] = unit;
  pdu.copy(response, 7);
  socket.write(response);
}
