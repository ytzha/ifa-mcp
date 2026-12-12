import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, installationInfo } from './config.mjs';
import { IfaClient, READ_METHODS } from './ifa.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { packageRoot } from './config.mjs';
import { loadApiRoot } from './proto.mjs';
import { ApiClient } from './api.mjs';
import { Workflows } from './workflows.mjs';
import { OPERATIONS as P1_OPERATIONS, ALL_OPERATIONS } from './operations.mjs';
import { inputSchema, operationOutputSchema } from './schema.mjs';
import { configureClientTransport } from './dsh-compat.mjs';
import { registerModbusTools } from './modbus-tools.mjs';

const descriptions = [
  ['ifa_connection_status', '检查本机 iFA 的只读 gRPC 连通性、安装版本和业务返回，区分连接失败与工程资源错误。'],
  ['ifa_project_status', '查询当前工程是否打开。返回官方 code/message；错误时工程状态为 unknown，不推断为无工程。'],
  ['ifa_project_summary', '只读查询当前 iFA 工程概要。没有可用工程资源时保留官方错误。'],
  ['ifa_plcs_list', '只读查询当前工程的 PLC 设备列表；不是在线设备扫描，也不连接 PLC。'],
  ['ifa_capabilities', '列出已开放的 P0/P1/P2 工具、RPC 和版本限制；此查询本身不修改工程或设备。']
];
async function startModbusOnly() {
  if (!process.env.IFA_MODBUS_CONFIG) throw new Error('--modbus-only 需要 IFA_MODBUS_CONFIG');
  const readOnly = process.env.IFA_PHASE !== 'P2';
  const server = new McpServer({ name: 'ifa-mcp', version: '0.6.2' }, {
    instructions: '当前仅接入 Modbus TCP 主站。先核实映射和目标，写入须获本次明确授权。'
  });
  const modbus = registerModbusTools(server, { readOnly });
  server.registerTool('ifa_capabilities', {
    description: '列出当前 Modbus 调试工具，工程接口未启用。', inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => {
    const data = { mode: 'modbus-only', readOnly, modbus };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  });
  await server.connect(configureClientTransport(new StdioServerTransport(), process.env.IFA_CLIENT_PROFILE));
}

async function startEngineering() {
  const config = loadConfig(), root = await loadApiRoot(config.profile), service = root.lookupService('Project.v1.IProjectService');
  const readonly = process.env.IFA_PHASE === 'P0';
  const phase = readonly ? 'P0' : process.env.IFA_PHASE === 'P1' ? 'P1' : 'P2';
  const OPERATIONS = phase === 'P2' ? ALL_OPERATIONS : P1_OPERATIONS;
  const extraRoot = phase === 'P2' ? await loadApiRoot(config.profile==='ifa-1.5.3.5'?'ifa-1.5.2.5':'ifa-1.5.3.5') : null;
  const client = readonly ? new IfaClient(config, service) : new ApiClient(config, root, { extraRoot });
  const workflows = readonly ? null : new Workflows(client);
  if (process.argv.includes('--diagnose')) {
    const result = await client.diagnose();
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    process.exitCode = result.reachable ? 0 : 1;
  } else {
    const server = new McpServer({ name: 'ifa-mcp', version: '0.6.2' }, { instructions: `支持工程管理、ST/类型/GVL编辑、PLC工程组态和编译诊断。XML实际交换受项目范围限制。仿真启停和下载不在范围内。需要调试运行值时，可使用本机配置启用的 ifa_modbus 工具。写入要求用户明确授权相应调试变量和值。工程写操作串行，不自动重试。编译请求成功不等于编译通过。` });
    const modbus = registerModbusTools(server, { readOnly: readonly });
    for (const [name, description] of descriptions) {
      if (!readonly && !['ifa_connection_status', 'ifa_capabilities'].includes(name)) continue;
      server.registerTool(name, { description, inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, async (_args, extra) => {
        const signal = extra?.signal;
        let result;
        if (name === 'ifa_connection_status') result = await client.diagnose({ signal });
        else if (name === 'ifa_capabilities') result = { phase, clientProfile: process.env.IFA_CLIENT_PROFILE || 'standard', readOnly: readonly, installation: installationInfo(config), modbus,
          tools: readonly ? descriptions.map(([name, description]) => ({ name, description })) : [
            ...descriptions.filter(([name]) => ['ifa_connection_status', 'ifa_capabilities'].includes(name)).map(([name, description]) => ({ name, description })),
            ...OPERATIONS.map(op => ({ name: op.name, description: op.description })),
            { name: 'ifa_project_inspect', description: '组合读取工程概要、PLC清单、项目树和逻辑设备。' }
          ], exposedRpcs: readonly ? READ_METHODS : OPERATIONS.filter(op=>!op.local).map(op => op.rpc),
          projectProtoMethods: Object.keys(service.methods), protocolCatalog: JSON.parse(fs.readFileSync(path.join(packageRoot, 'capabilities.json'), 'utf8')).profiles,
          catalogNote: '目录仅含版本统计，工程能力按本地协议加载，实际支持取决于运行时。',
          implementation: 'Node.js + official MCP SDK + protobufjs + unary HTTP/2 gRPC',
          p1Tools: readonly ? [] : P1_OPERATIONS.map(op => ({ name: op.name, rpc: op.rpc, mutating: op.mutating })),
          p2Tools: phase === 'P2' ? OPERATIONS.filter(op => op.phase === 'P2').map(op => ({ name: op.name, rpc: op.rpc, mutating: op.mutating, restricted: op.restricted })) : [],
          slaveTools: phase === 'P2' ? OPERATIONS.filter(op => op.phase === 'P2S').map(op => ({name:op.name,rpc:op.rpc,local:Boolean(op.local),mutating:op.mutating})) : [],
          executableRpcs: readonly ? READ_METHODS : OPERATIONS.filter(op => !op.restricted&&!op.local).map(op => op.rpc),
          pending: ['P4 设备上下装'], xmlExchange: 'schema-only; disabled by project scope', hmi: '暂不实施' };
        else result = await client.call({ ifa_project_status: 'HasActiveProject', ifa_project_summary: 'GetSolutionSummary', ifa_plcs_list: 'GetPlcs' }[name], { signal });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result,
          isError: result.transportOk === false || result.businessOk === false || result.reachable === false };
      });
    }
    if (!readonly) {
      for (const op of OPERATIONS) {
        const method = op.local ? null : client.methodFor(op.service, op.rpc);
        server.registerTool(op.name, { title: op.name, description: op.description, inputSchema: op.local ? op.schema : inputSchema(method.resolvedRequestType, op), outputSchema: operationOutputSchema,
          annotations: { readOnlyHint: !op.mutating, destructiveHint: Boolean(op.destructive || op.update || op.rpc === 'CloseProject'), idempotentHint: !op.mutating, openWorldHint: false } }, async (args, extra) => {
          const result = await workflows.execute(op.name, args, { signal: extra.signal });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: !result.businessOk };
        });
      }
      server.registerTool('ifa_project_inspect', { description: '组合读取工程概要、PLC清单、项目树和逻辑设备，返回实际ID以定位对象。', inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, async (_args, extra) => {
        const result = await workflows.inspect({}, { signal: extra.signal });
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: !result.businessOk };
      });
    }
    process.stderr.write(`iFA MCP ${phase} ready: ${config.endpoint}\n`);
    await server.connect(configureClientTransport(new StdioServerTransport(),process.env.IFA_CLIENT_PROFILE));
  }
}

try {
  if (process.argv.includes('--modbus-only')) await startModbusOnly();
  else await startEngineering();
} catch (error) { process.stderr.write(`iFA MCP 启动失败：${error.message}\n`); process.exitCode = 1; }
