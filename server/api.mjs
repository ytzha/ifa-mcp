import { randomUUID } from 'node:crypto';
import { IfaClient } from './ifa.mjs';
import { unary, GrpcError } from './grpc.mjs';
import { normalizeCounts } from './schema.mjs';

export class ApiClient extends IfaClient {
  constructor(config, root, options = {}) { super(config, root.lookupService('Project.v1.IProjectService'), options); this.root = root; this.extraRoot = options.extraRoot; }
  methodFor(service, name) { return this.root.lookupService(service).methods[name] || this.extraRoot?.lookupService(service).methods[name]; }
  async invoke(service, methodName, input = {}, { signal, timeoutMs } = {}) {
    const start = Date.now();
    const base = { operationId: randomUUID(), rpc: `${service}/${methodName}`, endpoint: this.config.endpoint };
    let result;
    try {
      const method = this.methodFor(service, methodName);
      if (!method) throw new Error('RPC 不在已加载的 Proto 中。');
      const wireInput=methodName==='AddSubDevice'&&method.resolvedRequestType.fields.parentId?
        Object.fromEntries(Object.entries({...input,parentId:input.parentId??input.portId}).filter(([key])=>key!=='portId')):input;
      const request = method.resolvedRequestType.fromObject(wireInput);
      const invalid = method.resolvedRequestType.verify(request); if (invalid) throw new Error(invalid);
      const payload = method.resolvedRequestType.encode(request).finish();
      const bytes = await unary({ ...this.config, timeoutMs: timeoutMs ?? this.config.timeoutMs, rpcPath: `/${base.rpc}`, payload, signal });
      const response = method.resolvedResponseType.toObject(method.resolvedResponseType.decode(bytes), { defaults: true, longs: String, enums: String, bytes: String });
      result = { ...base, transportOk: true, businessOk: response.code === 0, code: response.code, message: response.message, data: response.data, elapsedMs: Date.now() - start };
      result.schemaProfile = method.root === this.extraRoot ? (this.config.profile==='ifa-1.5.3.5'?'ifa-1.5.2.5':'ifa-1.5.3.5') : this.config.profile;
      const dataType = method.resolvedResponseType.fields.data?.resolvedType;
      if (dataType?.fields && response.data) {
        let normalized = normalizeCounts(response.data, dataType);
        let sourceHeader;
        if (methodName === 'GetSTMethod' && normalized.ReturnChoiceType === 'returnChoiceType') {
          normalized = { ...normalized };
          const source = await this.invoke(service, 'GetNodeDocumentString', { businessId: 2, deviceId: input.deviceId, nodeId: input.nodeId }, { signal, timeoutMs });
          if (source.businessOk && source.data?.Extension === 'ST') {
            const header = source.data.Text.split(/\r?\n/).find(line => /^\s*METHOD\b/i.test(line));
            const escaped = normalized.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const match = header?.match(new RegExp(`^\\s*METHOD\\s+(?:(?:PUBLIC|PRIVATE|PROTECTED|INTERNAL|FINAL|ABSTRACT|OVERRIDE)\\s+)*${escaped}\\s*(?::\\s*(.+?))?\\s*$`, 'iu'));
            if (match) {
              normalized.returnType = match[1]?.trim() || ''; normalized.ReturnChoiceType = normalized.returnType;
              sourceHeader = header;
            }
          }
          if (!sourceHeader) {
            delete normalized.ReturnChoiceType;
            result.metadataWarning = '无法从 ST 方法源文本确认返回类型。修改方法前必须明确返回类型，不能回传普通 getter 的占位串。';
          }
        }
        if (normalized !== response.data) {
          result.serverData = response.data; result.data = normalized;
          result.normalization = '数量字段按实际列表重算；ST 方法返回类型通过只读 ST 源文本确认，避免回传 getter 占位串。官方原始值保存在 serverData。';
          if (sourceHeader) result.returnTypeSource = { rpc: 'GetNodeDocumentString', format: 'ST', header: sourceHeader };
        }
      }
      if (methodName === 'HasActiveProject') result.projectState = result.businessOk ? (response.data ? 'open' : 'none') : 'unknown';
    } catch (error) {
      result = { ...base, transportOk: false, businessOk: false, elapsedMs: Date.now() - start,
        error: { kind: error instanceof GrpcError ? error.kind : 'REQUEST_OR_DECODE', message: error.message, ...(error.details || {}) } };
      if (error.details?.grpcStatus === '12' || error.details?.grpcStatus === 12) result.note = '当前 iFA 未实现该 RPC；保留版本限制，不自动替换为其他操作。';
    }
    this.writeLog(result); return result;
  }
}
