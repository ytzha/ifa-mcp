import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function validateConfig(config) {
  const url = new URL(config.endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('MCP仅允许不含凭据和路径的本机HTTP端点。');
  }
  for (const [key, min, max] of [['timeoutMs', 100, 60000], ['maxResponseBytes', 1024, 64 * 1024 * 1024]]) {
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(`${key} 超出允许范围。`);
  }
  if (!['ifa-1.5.2.5','ifa-1.5.3.5'].includes(config.profile)) throw new Error('仅支持用户提供的 ifa-1.5.2.5 或 ifa-1.5.3.5 协议配置。');
  return Object.freeze({ ...config, endpoint: url.origin });
}

export function loadConfig(env = process.env) {
  const defaults = JSON.parse(fs.readFileSync(path.join(packageRoot, 'config.example.json'), 'utf8'));
  const configPath = env.IFA_CONFIG || path.join(packageRoot, 'config.local.json');
  const local = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
  if (env.IFA_CONFIG && !fs.existsSync(configPath)) throw new Error('IFA_CONFIG 指定的配置文件不存在。');
  const config = { ...defaults, ...local };
  if (env.IFA_ENDPOINT) config.endpoint = env.IFA_ENDPOINT;
  if (env.IFA_TIMEOUT_MS) config.timeoutMs = Number(env.IFA_TIMEOUT_MS);
  if (env.IFA_INSTALL_DIR) config.ifaInstallDir = env.IFA_INSTALL_DIR;
  const versionPath=path.join(config.ifaInstallDir,'IFAversion.xml');
  const installed=fs.existsSync(versionPath)?fs.readFileSync(versionPath,'utf8').match(/<BaseVersion>V(1\.5\.[23]\.5)<\/BaseVersion>/)?.[1]:null;
  config.profile=env.IFA_SCHEMA_PROFILE||local.profile||(installed?`ifa-${installed}`:defaults.profile);
  return validateConfig(config);
}

export function installationInfo(config) {
  const versionPath = path.join(config.ifaInstallDir, 'IFAversion.xml');
  const xml = fs.existsSync(versionPath) ? fs.readFileSync(versionPath, 'utf8') : '';
  const version = xml.match(/<BaseVersion>([^<]+)<\/BaseVersion>/)?.[1] ?? null;
  return { installed: fs.existsSync(path.join(config.ifaInstallDir, 'iFA.exe')), baseVersion: version,
    profileMatchesBaseVersion: version === `V${config.profile.replace('ifa-','')}`, profile: config.profile,
    protocolSource:config.profile==='ifa-1.5.3.5'?'用户提供的 V1.5.3.5 Proto；旧版独有RPC单独回退旧版声明，不代表新运行时仍支持。':'用户提供的 V1.5.2.5.Patch.20260810.010 Proto；本机工程服务方法名已核对',
    note: '基础版本匹配不代表所有补丁接口均已联调。' };
}
