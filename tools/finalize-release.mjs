import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {version}=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
const release=path.join(root,'artifacts',`ifa-mcp-${version}-win-x64`);
const assets=['README_DSH.md','DSH_START_HERE.md','Generate-Config.ps1','使用限制.md','FB示例.json','mcp.example.json','dsh-cordis.patch.example.yml'];
const required=[...assets,'ifa-mcp.exe','THIRD_PARTY_NOTICES.txt','发行说明.txt','工具清单.md','验收结果.json',
 'ifa-modbus-worker.exe','PYTHON-LICENSE.txt','PYINSTALLER-COPYING.txt','Modbus调试地址规则.md','PLCSIM启动与下载.md','Modbus接入.md','modbus.config.example.json'];
const manifest='SHA256SUMS.txt';
const files=await fs.readdir(release,{withFileTypes:true});
for(const entry of files){
 if(!entry.isFile()||(!required.includes(entry.name)&&entry.name!==manifest))throw Error('Unexpected distribution file: '+entry.name);
}
const missing=required.filter(name=>!files.some(entry=>entry.name===name));
if(missing.length)throw Error('Missing distribution files: '+missing.join(', '));
for(const file of assets)await fs.copyFile(path.join(root,'tools/release',file),path.join(release,file));
const require=createRequire(import.meta.url);
const pkgRequire=createRequire(require.resolve('@yao-pkg/pkg/lib-es5/bin.js'));
const noticesFile=path.join(release,'THIRD_PARTY_NOTICES.txt');
let notices=await fs.readFile(noticesFile,'utf8');
for(const name of ['@yao-pkg/pkg','@yao-pkg/pkg-fetch']){
 if(notices.includes('## '+name))continue;
 const dir=path.dirname(pkgRequire.resolve(name+'/package.json'));
 const p=JSON.parse(await fs.readFile(path.join(dir,'package.json'),'utf8'));
 notices+='\n## '+name+'@'+p.version+'\n';
 for(const file of await fs.readdir(dir))if(/^(licen[cs]e|notice|copying)(\.|$)/i.test(file))notices+='\n'+await fs.readFile(path.join(dir,file),'utf8')+'\n';
}
await fs.writeFile(noticesFile,notices);
const log=await fs.readFile(path.join(root,'artifacts/release-build/pkg-build.log'),'utf8');
if(!log.includes('included as bytecode (no sources)')||/Warning|Failed to make bytecode|disclosed code|fallback.to.source/i.test(log))throw Error('Bytecode-only build not confirmed');
const summaryPath=path.join(release,'验收结果.json'),summary=JSON.parse(await fs.readFile(summaryPath,'utf8'));
if(summary.externalProtocolRequired!==true||summary.version!==version||summary.passed!==true||summary.modbusLoopback?.passed!==true||summary.configurationScript?.passed!==true){
 throw Error('A passing release verification for this version is required. Run verify-release.mjs first.');
}
async function digest(name){
 const data=await fs.readFile(path.join(release,name));
 if(!data.length)throw Error('Empty distribution file: '+name);
 return createHash('sha256').update(data).digest('hex');
}
const hashes=new Map();
for(const name of required)if(name!=='验收结果.json')hashes.set(name,await digest(name));
for(const name of ['ifa-mcp.exe','ifa-modbus-worker.exe','Generate-Config.ps1','dsh-cordis.patch.example.yml']){
 if(summary.verifiedSha256?.[name]!==hashes.get(name))throw Error('File changed since verification: '+name+'. Run verify-release.mjs again.');
}
summary.packaging={bytecodeOnlyBuildConfirmed:true,rawServerSourcesIncluded:false,rawProtosIncluded:false,sourceMapsIncluded:false,
 privateProjectsIncluded:false,credentialsIncluded:false,requiredFilesChecked:required.length,
 caveat:'No separate source files are distributed. Bytecode is not encryption or a reverse-engineering guarantee.'};
await fs.writeFile(summaryPath,JSON.stringify(summary,null,2));
hashes.set('验收结果.json',await digest('验收结果.json'));
const sums=required.sort().map(name=>hashes.get(name)+'  '+name+'\n').join('');
await fs.writeFile(path.join(release,manifest),sums);
console.log(JSON.stringify({release,files:(await fs.readdir(release)).length,exeBytes:(await fs.stat(path.join(release,'ifa-mcp.exe'))).size}));
