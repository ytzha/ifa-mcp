import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { packageRoot } from '../server/config.mjs';

const [configArg, expectedArg, executable] = process.argv.slice(2);
if (!configArg || !expectedArg) throw new Error('Usage: node tools/verify-modbus-live.mjs CONFIG.json EXPECTED.json [IFA_MCP.exe]');
const config = path.resolve(configArg);
const expected = JSON.parse(await fs.readFile(expectedArg, 'utf8'));
const names = Object.keys(expected);
const client = new Client({ name: 'ifa-modbus-readonly-verification', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: executable ? path.resolve(executable) : process.execPath,
  args: executable ? [] : [path.join(packageRoot, 'server', 'index.mjs')],
  env: { ...process.env, IFA_MODBUS_CONFIG: config, IFA_PHASE: 'P0', IFA_CLIENT_PROFILE: 'standard', ...(executable ? { PATH: '' } : {}) }
});
try {
  await client.connect(transport);
  const list = await client.listTools();
  assert(!list.tools.some(item => ['ifa_modbus_write', 'ifa_modbus_run_test'].includes(item.name)));
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.structuredContent || result.content));
    return result.structuredContent;
  }
  const engineering = await call('ifa_project_summary');
  const audit = await call('ifa_modbus_validate_mapping');
  const probe = await call('ifa_modbus_probe');
  const read = await call('ifa_modbus_read', { names });
  const calibrations = [];
  for (const name of names) calibrations.push(await call('ifa_modbus_calibrate', { name, expected: expected[name] }));
  const samples = await call('ifa_modbus_sample', { names, duration_ms: 6000, interval_ms: 250 });
  const first = await call('ifa_modbus_wait_for', { name: names[0], expected: expected[names[0]], timeout_ms: 0 });
  assert.deepEqual(read.values, expected);
  assert(probe.tcp_connected && !probe.modbus_request_sent);
  assert(audit.ok && !audit.network_io_performed);
  assert(calibrations.every(item => item.unique_match));
  assert(samples.count >= 2 && first.matched);
  console.log(JSON.stringify({
    server: client.getServerVersion(), package: executable ? 'windows-executable' : 'source',
    toolNames: list.tools.map(tool => tool.name), engineeringProject: engineering.data?.HeadField?.Name,
    writesAttempted: 0, probe, audit, read, calibrations, samples, assertion: first
  }, null, 2));
} finally {
  await client.close();
}
