import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { packageRoot } from './config.mjs';

const name = z.string().min(1).max(160);
const names = z.array(name).min(1).max(16);
const number = z.number().refine(value => !Number.isInteger(value) || Number.isSafeInteger(value),
  'Use an exact decimal string for a 64-bit integer outside the safe JSON range');
const scalar = z.union([number, z.boolean(), z.string().regex(/^-?(?:0|[1-9][0-9]{0,19})$/)]);
const write = z.strictObject({ name, value: z.union([scalar, z.array(scalar).min(1).max(125)]) });
const writes = z.array(write).min(1).max(8);
const condition = {
  name, expected: scalar, op: z.enum(['eq', 'ne', 'lt', 'le', 'gt', 'ge']).optional(),
  tolerance: z.number().min(0).max(1e100).optional()
};
const interval = z.number().int().min(20).max(5000).optional();
const timeout = z.number().int().min(0).max(30000).optional();
const confirm_write = z.boolean().default(false);

const tools = [
  ['status', '查看配置、从站地址和审计范围。此查询不连接 PLC。', {}],
  ['list_variables', '列出已映射变量、PLC 地址、类型和可写资格。', { contains: z.string().max(160).optional() }],
  ['validate_mapping', '离线审计现有绑定、物理地址跨度、重叠和占用清单。', {}],
  ['probe', '只连接配置中的单一 TCP 端点，区分 TCP 连通与 Modbus 响应。', {}],
  ['read', '通过 Modbus TCP 主站读取已映射变量，返回解析值、原始数据和读取时间。最多 64 项，合并相邻地址后最多 16 段。', {
    names: z.array(name).min(1).max(64)
  }],
  ['calibrate', '从一个已映射标量读取原始字，与已知值比较并报告候选字节序和字序。', { name, expected: scalar }],
  ['sample', '对已映射变量做有界轮询采样。时间来自主机，采样可能遗漏短脉冲。', {
    names, duration_ms: z.number().int().min(0).max(30000).optional(), interval_ms: interval
  }],
  ['wait_for', '轮询一个已映射变量并判断条件，timeout_ms=0 时只读一次。', {
    ...condition, timeout_ms: timeout, interval_ms: interval
  }],
  ['write', '按顺序逐项写入并读回已批准的调试变量，在第一项失败时停止。须有本次明确授权。', {
    writes, confirm_write
  }, true],
  ['run_test', '读回调试输入、提交新请求序号、等待匹配应答并检查输出。须有本次明确授权。', {
    inputs: writes, request: name, ack: name, assertions: z.array(z.strictObject(condition)).min(1).max(8),
    timeout_ms: timeout, interval_ms: interval, confirm_write
  }, true],
];

function workerCommand(env) {
  const packaged = path.join(process.pkg ? path.dirname(process.execPath) : packageRoot, 'ifa-modbus-worker.exe');
  if (fs.existsSync(packaged)) return { command: packaged, args: [], cwd: path.dirname(packaged) };
  return {
    command: env.IFA_MODBUS_PYTHON || (process.platform === 'win32' ? 'python.exe' : 'python3'),
    args: ['-X', 'utf8', '-B', path.join(packageRoot, 'modbus', 'modbus_worker.py')]
  };
}

function callWorker(worker, request, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(worker.command, worker.args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, cwd: worker.cwd || packageRoot
    });
    let stdout = '', stderr = '', failure;
    const cancel = () => child.stdin.end();
    const guard = setTimeout(() => {
      failure = new Error('Modbus 操作超过总时限。若已尝试写入，先检查现场状态。');
      cancel();
    }, 95_000);
    const hardStop = setTimeout(() => child.kill(), 105_000);
    const fail = error => { failure ??= error; };
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('\n')) cancel();
      if (stdout.length > 8 * 1024 * 1024) {
        fail(new Error('Modbus 报告超出输出限制，请减少采样数量或变量数'));
        child.kill();
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.once('close', code => {
      clearTimeout(guard);
      clearTimeout(hardStop);
      signal?.removeEventListener('abort', cancel);
      if (signal?.aborted) return reject(new Error('Modbus 操作已取消。已发送的写入可能已经执行。'));
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(stderr.trim() || 'Modbus 组件启动或运行失败'));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error('Modbus 组件返回了无效报告')); }
    });
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdin.write(JSON.stringify(request) + '\n');
    if (signal?.aborted) cancel();
  });
}

export function registerModbusTools(server, { readOnly, env = process.env }) {
  if (!env.IFA_MODBUS_CONFIG) return { enabled: false, tools: [], transport: 'Modbus TCP master' };
  const config = path.resolve(env.IFA_MODBUS_CONFIG);
  const worker = workerCommand(env);
  let tail = Promise.resolve();
  let pending = 0;
  const run = async (op, args, signal) => {
    if (pending >= 8) throw new Error('Modbus 调试队列已满，请等待当前操作结束');
    pending++;
    const operation = tail.then(() => {
      if (signal?.aborted) throw new Error('Modbus 操作在发送前已取消');
      return callWorker(worker, { config, operation: op, args }, signal);
    });
    tail = operation.catch(() => {});
    try { return await operation; }
    finally { pending--; }
  };
  const registered = [];
  for (const [op, description, inputSchema, mutating = false] of tools) {
    if (mutating && readOnly) continue;
    const name = 'ifa_modbus_' + op;
    const offline = ['status', 'validate_mapping', 'list_variables'].includes(op);
    registered.push({ name, description, mutating });
    server.registerTool(name, {
      description, inputSchema: z.strictObject(inputSchema), annotations: {
        readOnlyHint: !mutating, destructiveHint: mutating, idempotentHint: !mutating, openWorldHint: !offline
      }
    }, async (args, extra) => {
      let result;
      try { result = await run(op, args, extra?.signal); }
      catch (error) { result = { ok: false, error: { code: 'worker_error', message: error.message } }; }
      const failed = result.ok === false || result.passed === false || result.tcp_connected === false;
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: failed };
    });
  }
  return { enabled: true, tools: registered, transport: 'Modbus TCP master', writeToolsExposed: !readOnly };
}
