import http2 from 'node:http2';

export class GrpcError extends Error {
  constructor(kind, message, details = {}) { super(message); this.name = 'GrpcError'; this.kind = kind; this.details = details; }
}

// Reuse HTTP/2 connections; each stream retains its own timeout and cancellation.
// No proxy, redirects, auth credentials, retries, compression or streaming RPCs.
const sessions = new Map();
function acquire(endpoint) {
  let entry = sessions.get(endpoint);
  if (!entry || entry.session.closed || entry.session.destroyed) {
    const session = http2.connect(endpoint);
    entry = { session, active: 0, idle: null, failures: new Set() };
    sessions.set(endpoint, entry);
    const retire = () => {
      if (sessions.get(endpoint) === entry) sessions.delete(endpoint);
      clearTimeout(entry.idle);
    };
    session.on('error', error => { retire(); for (const fail of [...entry.failures]) fail(error); });
    session.on('close', retire);
    session.on('goaway', () => { retire(); session.close(); });
  }
  clearTimeout(entry.idle); entry.active++; entry.session.ref();
  return { session: entry.session, onError: callback => entry.failures.add(callback), release(callback) {
    entry.failures.delete(callback);
    if (--entry.active !== 0) return;
    entry.session.unref();
    if (sessions.get(endpoint) !== entry) return;
    entry.idle = setTimeout(() => {
      if (sessions.get(endpoint) === entry) sessions.delete(endpoint);
      entry.session.close();
    }, 30000);
    entry.idle.unref();
  } };
}

export function unary({ endpoint, rpcPath, payload, timeoutMs, maxResponseBytes, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GrpcError('CANCELLED', '请求已取消。'));
    let session, lease, request, responseHeaders, trailers, settled = false, received = 0;
    const chunks = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      request?.close(); lease?.release(connectionError); error ? reject(error) : resolve(value);
    };
    const connectionError = error => finish(new GrpcError('CONNECTION', '无法连接 iFA 本机服务。', { cause: error.code || error.message }));
    const cancel = () => finish(new GrpcError('CANCELLED', '请求已取消。'));
    const timer = setTimeout(() => finish(new GrpcError('TIMEOUT', `iFA 在 ${timeoutMs}ms 内没有完成响应。`)), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      lease = acquire(endpoint); session = lease.session;
      lease.onError(connectionError);
      request = session.request({ ':method': 'POST', ':path': rpcPath, 'content-type': 'application/grpc+proto', te: 'trailers',
        'grpc-timeout': `${timeoutMs}m`, 'grpc-accept-encoding': 'identity' });
      request.on('response', headers => { responseHeaders = headers; });
      request.on('trailers', headers => { trailers = headers; });
      request.on('error', error => finish(new GrpcError('CONNECTION', 'iFA 响应流异常。', { cause: error.code || error.message })));
      request.on('aborted', () => finish(new GrpcError('CONNECTION', 'iFA 中断了响应流。')));
      request.on('close', () => { if (!settled) finish(new GrpcError('CONNECTION', 'iFA 响应流提前关闭。')); });
      request.on('data', chunk => {
        received += chunk.length;
        if (received > maxResponseBytes + 5) finish(new GrpcError('RESPONSE_TOO_LARGE', 'iFA 响应超过配置上限。'));
        else chunks.push(chunk);
      });
      request.on('end', () => {
        if (settled) return;
        if (responseHeaders?.[':status'] !== 200 || !String(responseHeaders?.['content-type'] || '').startsWith('application/grpc')) {
          return finish(new GrpcError('PROTOCOL', '端点未返回有效的 gRPC HTTP/2 响应。', { httpStatus: responseHeaders?.[':status'] }));
        }
        const status = trailers?.['grpc-status'] ?? responseHeaders?.['grpc-status'];
        if (status === undefined) return finish(new GrpcError('PROTOCOL', '响应缺少 grpc-status。'));
        if (String(status) !== '0') {
          let message = String(trailers?.['grpc-message'] ?? responseHeaders?.['grpc-message'] ?? '');
          try { message = decodeURIComponent(message); } catch { /* Preserve malformed server text. */ }
          return finish(new GrpcError('GRPC_STATUS', message || 'iFA 返回 gRPC 错误。', { grpcStatus: String(status) }));
        }
        const body = Buffer.concat(chunks);
        if (body.length < 5 || body[0] !== 0 || body.readUInt32BE(1) !== body.length - 5) {
          return finish(new GrpcError('PROTOCOL', '仅支持单个未压缩的完整 unary gRPC 消息。'));
        }
        finish(null, body.subarray(5));
      });
      const header = Buffer.alloc(5); header.writeUInt32BE(payload.length, 1);
      request.end(Buffer.concat([header, payload]));
    } catch (error) { finish(new GrpcError('CONNECTION', '无法发起 iFA 请求。', { cause: error.code || error.message })); }
  });
}
