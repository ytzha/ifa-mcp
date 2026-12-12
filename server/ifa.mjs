import { loadApiRoot } from './proto.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { packageRoot, installationInfo } from './config.mjs';
import { unary, GrpcError } from './grpc.mjs';

export const READ_METHODS = Object.freeze(['HasActiveProject', 'GetSolutionSummary', 'GetPlcs']);
export async function loadProjectService() {
  const root = await loadApiRoot();
  return root.lookupService('Project.v1.IProjectService');
}

export class IfaClient {
  constructor(config, service, { log = true } = {}) { this.config = config; this.service = service; this.log = log; }
  async call(methodName, { signal } = {}) {
    if (!READ_METHODS.includes(methodName)) throw new Error('P0 未开放此 RPC。');
    const operationId = randomUUID(), start = Date.now();
    const base = { operationId, rpc: `Project.v1.IProjectService/${methodName}`, endpoint: this.config.endpoint };
    let result;
    try {
      const method = this.service.methods[methodName];
      const payload = method.resolvedRequestType.encode({}).finish();
      const bytes = await unary({ ...this.config, rpcPath: `/${base.rpc}`, payload, signal });
      const response = method.resolvedResponseType.toObject(method.resolvedResponseType.decode(bytes), { defaults: true, longs: String, enums: String, bytes: String });
      // On this installation GetPlcs returns code=0/message=成功. Preserve all other codes.
      result = { ...base, transportOk: true, businessOk: response.code === 0, code: response.code,
        message: response.message, data: response.data, elapsedMs: Date.now() - start };
      if (methodName === 'HasActiveProject') result.projectState = result.businessOk ? (response.data ? 'open' : 'none') : 'unknown';
    } catch (error) {
      result = { ...base, transportOk: false, businessOk: false, elapsedMs: Date.now() - start,
        error: { kind: error instanceof GrpcError ? error.kind : 'DECODE', message: error.message, ...(error.details || {}) } };
    }
    this.writeLog(result); return result;
  }
  writeLog(result) {
    if (!this.log) return;
    try {
      const dir = path.join(packageRoot, 'logs'); mkdirSync(dir, { recursive: true });
      // Log timing and status only: no project content, paths, response data or credentials.
      appendFileSync(path.join(dir, `operations-${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({
        time: new Date().toISOString(), operationId: result.operationId, rpc: result.rpc,
        transportOk: result.transportOk, businessOk: result.businessOk, code: result.code,
        errorKind: result.error?.kind, elapsedMs: result.elapsedMs }) + '\n');
    } catch { process.stderr.write('无法写入本地操作日志。\n'); }
  }
  async diagnose(options) {
    const installation = installationInfo(this.config);
    const results = await Promise.all(READ_METHODS.map(method => this.call(method, options)));
    return { phase: 'P0', endpoint: this.config.endpoint, installation, reachable: results.some(r => r.transportOk),
      fullySuccessful: results.every(r => r.businessOk), results,
      note: '传输可达与业务成功分别判断；10014 获取资源失败不能直接认定为没有打开工程。' };
  }
}
