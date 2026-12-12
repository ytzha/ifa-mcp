import protobuf from 'protobufjs';
import path from 'node:path';
import fs from 'node:fs';
import { packageRoot } from './config.mjs';

const profiles = new Map([['ifa-1.5.2.5', '.Protos'], ['ifa-1.5.3.5', 'v1.5.3.5/.Protos']]);

// Resolve vendor imports only inside the selected user's local profile.
export async function loadApiRoot(profile = 'ifa-1.5.2.5') {
  if (!profiles.has(profile)) throw new Error('Unsupported iFA schema profile');
  const configured = process.env.IFA_PROTO_ROOT;
  if (configured && !path.isAbsolute(configured)) throw new Error('IFA_PROTO_ROOT 必须使用绝对路径');
  const base = process.pkg ? path.dirname(process.execPath) : packageRoot;
  const dir = path.join(configured || path.join(base, 'proto'), profiles.get(profile));
  const entry = ['IProjectService.proto', 'ILogicDeviceService.proto', 'IDeviceSystemService.proto'];
  for (const name of [...entry, 'FABaseStruct.proto']) {
    if (!fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`缺少自备协议 ${profile}/${name}。请按 README 设置 IFA_PROTO_ROOT，或使用 --modbus-only 仅连接 Modbus。`);
    }
  }
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => {
    if (target === 'google/protobuf/timestamp.proto') return target;
    const name = path.posix.basename(target);
    if (!/^[A-Za-z0-9_]+[.]proto$/.test(name)) throw new Error('Unsupported local Proto import');
    return path.join(dir, name);
  };
  await root.load(entry);
  return root.resolveAll();
}
