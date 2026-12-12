// Build-time only. This file and all intermediate JS/Proto files stay outside the ZIP.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const buildDir = path.join(root, 'artifacts', 'release-build');
const releaseDir = path.join(root, 'artifacts', `ifa-mcp-${pkg.version}-win-x64`);
await fs.mkdir(buildDir, { recursive: true });
await fs.mkdir(releaseDir, { recursive: true });
// Do not reuse a potentially contaminated staging directory.
if ((await fs.readdir(releaseDir)).length) throw new Error(`Release directory must be empty: ${releaseDir}`);
const defaults = JSON.parse(await fs.readFile(path.join(root, 'config.example.json'), 'utf8'));
const catalog = JSON.parse(await fs.readFile(path.join(root, 'capabilities.json'), 'utf8'));
const index = path.join(root, 'server', 'index.mjs');
const bundle = path.join(buildDir, 'ifa-public.cjs');
const result = await build({
  entryPoints: [index], outfile: bundle, bundle: true, platform: 'node', target: 'node24', format: 'cjs',
  minify: true, sourcemap: false, legalComments: 'none', metafile: true,
  plugins: [{ name: 'embedded-release-assets', setup(b) {
    b.onLoad({ filter: /server[\\/]config\.mjs$/ }, async args => ({ loader: 'js', contents:
      (await fs.readFile(args.path, 'utf8'))
        .replace("path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')", "path.resolve(process.env.IFA_DATA_DIR || path.dirname(process.execPath))")
        .replace("JSON.parse(fs.readFileSync(path.join(packageRoot, 'config.example.json'), 'utf8'))", JSON.stringify(defaults))
    }));
    b.onLoad({ filter: /server[\\/]index\.mjs$/ }, async args => ({ loader: 'js', contents:
      (await fs.readFile(args.path, 'utf8'))
        .replace("JSON.parse(fs.readFileSync(path.join(packageRoot, 'capabilities.json'), 'utf8'))", JSON.stringify(catalog))
        .replace('try {', `if (process.argv.includes('--version')) { process.stdout.write('iFA MCP ${pkg.version} (Windows x64 bytecode)\\n'); } else (async()=>{try {`)
        + '\n})();\n'
    }));
  }}]
});
await fs.writeFile(path.join(buildDir, 'package.json'), JSON.stringify({ name:'ifa-mcp-binary', version:pkg.version, private:true, license:'UNLICENSED' }));
await fs.writeFile(path.join(buildDir, 'bundle-meta.json'), JSON.stringify(result.metafile, null, 2));
for (const input of Object.keys(result.metafile.inputs)) {
  if (/[.](proto|7z|protoset|desc)$/i.test(input)) throw new Error('Unexpected protocol input: ' + input);
}
const executable = path.join(releaseDir, 'ifa-mcp.exe');
const cli = require.resolve('@yao-pkg/pkg/lib-es5/bin.js');
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [cli, bundle, '--target', 'node24-win-x64', '--output', executable, '--compress', 'Brotli', '--debug'], {
    cwd: buildDir, windowsHide: true, env: { ...process.env, PKG_CACHE_PATH:path.join(root, 'artifacts', 'pkg-cache') }, stdio:['ignore','pipe','pipe']
  });
  let log = '';
  for(const stream of [child.stdout,child.stderr]) stream.on('data',data=>{ log+=data; process.stderr.write(data); });
  child.on('error',reject);
  child.on('exit',async code=>{
    await fs.writeFile(path.join(buildDir,'pkg-build.log'),log);
    if(code!==0) return reject(new Error(`pkg exited ${code}`));
    if (/Warning|Failed to make bytecode|fallback.to.source|disclosed code/i.test(log)) return reject(new Error('Review pkg warning before distributing.'));
    resolve();
  });
});
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build the bundled Modbus worker on Windows x64.');
const python = process.env.IFA_BUILD_PYTHON || 'python.exe';
const workerDir = path.join(buildDir, 'modbus-worker');
await fs.mkdir(workerDir, { recursive: true });
const workerArgs = [
  '-m', 'PyInstaller', '--noconfirm', '--onefile', '--console', '--noupx',
  '--name', 'ifa-modbus-worker', '--distpath', releaseDir, '--workpath', workerDir,
  '--specpath', workerDir, path.join(root, 'modbus', 'modbus_worker.py')
];
await new Promise((resolve, reject) => {
  const child = spawn(python, workerArgs, { cwd: root, windowsHide: true, stdio: 'inherit' });
  child.once('error', reject);
  child.once('close', code => code === 0 ? resolve() : reject(new Error(`PyInstaller exited ${code}`)));
});
const licenses = await new Promise((resolve, reject) => {
  const code = "import importlib.metadata as m, json, pathlib, sys; d=m.distribution('pyinstaller'); print(json.dumps([str(pathlib.Path(sys.base_prefix)/'LICENSE.txt'),str(next(d.locate_file(f) for f in d.files if f.name=='COPYING.txt'))]))";
  const child = spawn(python, ['-c', code], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
  child.once('error', reject);
  child.once('close', code => {
    if (code !== 0) return reject(new Error('Could not locate bundled runtime licenses'));
    try { resolve(JSON.parse(stdout)); }
    catch (error) { reject(error); }
  });
});
for (const [index, source] of licenses.entries()) {
  await fs.copyFile(source, path.join(releaseDir, ['PYTHON-LICENSE.txt', 'PYINSTALLER-COPYING.txt'][index]));
}
for (const name of ['Modbus调试地址规则.md', 'PLCSIM启动与下载.md', 'modbus.config.example.json']) {
  await fs.copyFile(path.join(root, name), path.join(releaseDir, name));
}
await fs.copyFile(path.join(root, 'tools', 'release', 'Modbus接入.md'), path.join(releaseDir, 'Modbus接入.md'));
// Collect notices from exactly the runtime packages included by esbuild.
const packages = new Map();
for(const name of ['@yao-pkg/pkg','@yao-pkg/pkg-fetch']) {
  const dir=path.dirname(createRequire(require.resolve('@yao-pkg/pkg/lib-es5/bin.js')).resolve(name+'/package.json'));
  packages.set(name,{dir,p:JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'))});
}
for(const input of Object.keys(result.metafile.inputs)) {
  if(!input.includes('node_modules')) continue;
  let dir=path.dirname(path.resolve(root,input));
  while(dir!==path.dirname(dir)) {
    try { const p=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8')); if(p.name){ packages.set(`${p.name}@${p.version}`,{dir,p}); break; } } catch {}
    dir=path.dirname(dir);
  }
}
let notices='# Third-party notices\n\nThe executable embeds the following open-source components. Their licenses do not grant rights to the proprietary iFA MCP application.\n';
for(const [name,{dir,p}] of [...packages].sort((a,b)=>a[0].localeCompare(b[0]))) {
  notices+=`\n## ${name}\nLicense: ${typeof p.license==='string'?p.license:JSON.stringify(p.license)}\n`;
  for(const name of await fs.readdir(dir)) if(/^(licen[cs]e|copying|notice)(\.|$)/i.test(name)) {
    const file=path.join(dir,name); if((await fs.stat(file)).isFile()) notices+=`\n${name}\n\n${await fs.readFile(file,'utf8')}\n`;
  }
}
const nodeLicense=await fs.readFile(path.join(root,'tools','release','NODE-LICENSE.txt'),'utf8');
notices+='\n## Node.js runtime and bundled third-party components\n\n'+nodeLicense;
await fs.writeFile(path.join(releaseDir,'THIRD_PARTY_NOTICES.txt'),notices);
for(const name of ['README_DSH.md','DSH_START_HERE.md','Generate-Config.ps1','使用限制.md','FB示例.json','mcp.example.json','dsh-cordis.patch.example.yml']) await fs.copyFile(path.join(root,'tools','release',name),path.join(releaseDir,name));
await fs.writeFile(path.join(releaseDir,'发行说明.txt'),`iFA MCP ${pkg.version}\r\nWindows x64, bundled Node.js runtime and optional Modbus worker with bundled CPython runtime.\r\nEngineering features require local protocol definitions. See README_DSH.md.\r\nNo server source, source maps, raw Proto, credentials or engineering projects are included.\r\nBytecode is not encryption and cannot guarantee protection against reverse engineering.\r\n`);
console.log(JSON.stringify({version:pkg.version,releaseDir,executable,runtimePackages:packages.size}));
