import fs from 'node:fs/promises';
import path from 'node:path';
import http2 from 'node:http2';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadApiRoot } from '../server/proto.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {version}=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
const release=path.resolve(process.argv[2]||path.join(root,`artifacts/ifa-mcp-${version}-win-x64`));
const exe=path.join(release,'ifa-mcp.exe');
const protocolRoot = process.env.IFA_PROTO_ROOT || path.join(root, 'proto');
process.env.IFA_PROTO_ROOT = protocolRoot;
const checkDir=path.join(root,'artifacts','release-check-'+Date.now());
await fs.mkdir(checkDir,{recursive:true});
const summary={version,checkedAt:new Date().toISOString(),binaryOnly:true,modelStarted:false,cloudRequests:0,
 fixtureNote:'DSH native adapter with independent in-memory gRPC fixture, not actual iFA compilation or PLC execution.',runs:[]};
function run(command,args,env={},cwd=checkDir,timeoutMs=60000){
 return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{cwd,windowsHide:true,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',d=>stdout+=d);child.stderr.setEncoding('utf8').on('data',d=>stderr+=d);
  const timer=setTimeout(()=>{child.kill();reject(Error('Timed out: '+command));},timeoutMs);
  child.on('error',error=>{clearTimeout(timer);reject(error);});child.on('close',code=>{clearTimeout(timer);resolve({code,stdout,stderr});});
 });
}
summary.verifiedSha256={};
for(const name of ['ifa-mcp.exe','ifa-modbus-worker.exe','Generate-Config.ps1','dsh-cordis.patch.example.yml']){
 const file=path.join(release,name),stat=await fs.lstat(file);
 assert.ok(stat.isFile()&&stat.size>0,'Expected a non-empty release file: '+name);
 summary.verifiedSha256[name]=createHash('sha256').update(await fs.readFile(file)).digest('hex');
}
const versionCheck=await run(exe,['--version']);assert.equal(versionCheck.code,0,versionCheck.stderr);assert(versionCheck.stdout.includes(version));summary.versionCommand=true;
// A new empty protocol directory must never yield embedded engineering schemas.
const missing = await run(exe,['--diagnose'],{IFA_PROTO_ROOT:path.join(checkDir,'empty-proto')});
assert.notEqual(missing.code,0);
assert.match(missing.stderr,/IFA_PROTO_ROOT/);
summary.externalProtocolRequired = true;
// Exercise configuration generation in isolation. The script only checks for the presence of the executable.
const configDir=path.join(checkDir,'config test'),script=path.join(configDir,'Generate-Config.ps1');
await fs.mkdir(configDir);
await fs.copyFile(path.join(release,'Generate-Config.ps1'),script);
await fs.writeFile(path.join(configDir,'ifa-mcp.exe'),'');
const generated=await run(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',script],{},configDir);
assert.equal(generated.code,0,generated.stderr+'\n'+generated.stdout);
const config=JSON.parse(await fs.readFile(path.join(configDir,'mcp.generated.json'),'utf8')).mcpServers.ifa;
const base=configDir.replaceAll('\\','/'),command=base+'/ifa-mcp.exe';
assert.equal(config.command,command);
assert.equal(config.cwd,base);
assert.equal(config.env.IFA_CLIENT_PROFILE,'dsh');
assert.equal(config.env.IFA_PHASE,'P2');
const patch=await fs.readFile(path.join(configDir,'dsh-cordis.patch.generated.yml'),'utf8');
const example=await fs.readFile(path.join(release,'dsh-cordis.patch.example.yml'),'utf8');
for(const [key,value] of Object.entries({command,cwd:base})){
 assert.ok(patch.includes(key+": '"+value.replaceAll("'","''")+"'"),'Unexpected DSH '+key);
}
const readTimeout=yaml=>Number(/^\s*toolCallTimeoutMs:\s*(\d+)\s*$/m.exec(yaml)?.[1]);
const toolCallTimeoutMs=readTimeout(patch);
assert.equal(toolCallTimeoutMs,120000,'Expected the two-minute DSH tool timeout');
assert.equal(readTimeout(example),toolCallTimeoutMs,'DSH timeout differs from the packaged example');
summary.configurationScript={passed:true,generatedJsonAndPatch:true,toolCallTimeoutMs,profileInstallTested:false};

// The suite starts a local TCP peer and supplies its own temporary map for each client.
const modbus=await run(process.execPath,['--test','--test-reporter=tap','tests/modbus-integration.test.mjs'],{
 IFA_MODBUS_TEST_EXE:exe,IFA_MODBUS_PYTHON:path.join(checkDir,'no-external-python.exe'),
 IFA_PHASE:'P2',IFA_CLIENT_PROFILE:'standard',IFA_DATA_DIR:path.join(checkDir,'modbus-data')
},root,180000);
assert.equal(modbus.code,0,modbus.stdout+'\n'+modbus.stderr);
const tests=Number(/^# tests (\d+)\s*$/m.exec(modbus.stdout)?.[1]);
const passedTests=Number(/^# pass (\d+)\s*$/m.exec(modbus.stdout)?.[1]);
assert.ok(tests>0&&passedTests===tests,'Expected all packaged Modbus tests to run and pass.\n'+modbus.stdout);
summary.modbusLoopback={passed:true,tests,passedTests,packagedWorker:true,peer:'127.0.0.1',livePlcTested:false};
const live=await run(exe,['--diagnose'],{IFA_DATA_DIR:path.join(checkDir,'live-data')});
const liveData=JSON.parse(live.stdout);summary.currentIfa={reachable:liveData.reachable,fullySuccessful:liveData.fullySuccessful,
 profile:liveData.installation.profile,exitCode:live.code,note:liveData.reachable?'Live read-only connectivity checked.':'iFA endpoint unreachable. No live engineering acceptance this run.'};
assert.equal(live.code,liveData.reachable?0:1);
for(const schema of ['ifa-1.5.2.5','ifa-1.5.3.5']){
 const proto=await loadApiRoot(schema),sessions=new Set(),server=http2.createServer();
 let state,created=0,updated=0;
 server.on('session',s=>{sessions.add(s);s.on('close',()=>sessions.delete(s));});
 server.on('stream',(s,h)=>{
  s.on('error',()=>{});const chunks=[];
  s.on('data',d=>chunks.push(d));
  s.on('end',()=>{
   try{
    const [serviceName,methodName]=String(h[':path']).slice(1).split('/');
    const method=proto.lookupService(serviceName).methods[methodName];assert.ok(method,methodName);
    const frame=Buffer.concat(chunks);
    const request=method.resolvedRequestType.toObject(method.resolvedRequestType.decode(frame.subarray(5)),{enums:String,longs:String});
    let data;
    if(methodName==='HasActiveProject')data=true;
    else if(methodName==='GetSolutionSummary')data={};
    else if(methodName==='GetPlcs')data=[];
    else if(methodName==='GetMd5CodeByDeviceName')data='0123456789abcdef0123456789abcdef';
    else if(methodName==='GetLogicChildrenNodes')data=[];
    else if(methodName==='CreateSTFunctionBlock'){state=request.sTFunctionBlock;created++;data='fixture-fb';}
    else if(methodName==='GetSTFunctionBlock')data=state;
    else if(methodName==='UpdateSTFunctionBlock'){state=request.sTFunctionBlock;updated++;data=true;}
    else throw Error('Unexpected fixture RPC '+methodName);
    const bytes=method.resolvedResponseType.encode(method.resolvedResponseType.fromObject({code:0,message:'fixture success',data})).finish();
    s.respond({':status':200,'content-type':'application/grpc'},{waitForTrailers:true});
    s.on('wantTrailers',()=>s.sendTrailers({'grpc-status':'0'}));
    const header=Buffer.alloc(5);header.writeUInt32BE(bytes.length,1);s.end(Buffer.concat([header,bytes]));
   }catch(e){console.error(e);s.close(http2.constants.NGHTTP2_INTERNAL_ERROR);}
  });
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const endpoint='http://127.0.0.1:'+server.address().port;
 try{
  const binaryClient=new Client({name:'binary-check',version:'1.0'});
  const sourceClient=new Client({name:'source-check',version:'1.0'});
  try{
   await binaryClient.connect(new StdioClientTransport({command:exe,args:[],cwd:checkDir,env:{IFA_PROTO_ROOT:protocolRoot,IFA_SCHEMA_PROFILE:schema,IFA_DATA_DIR:path.join(checkDir,'catalog-data'),IFA_ENDPOINT:endpoint}}));
   await sourceClient.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'server/index.mjs')],cwd:root,env:{IFA_PROTO_ROOT:protocolRoot,IFA_SCHEMA_PROFILE:schema,IFA_ENDPOINT:endpoint}}));
   const bt=(await binaryClient.listTools()).tools,st=(await sourceClient.listTools()).tools;
   assert.deepEqual(bt,st,'Packaged reflection must preserve every original schema, annotation and description');
   summary.runs.push({schema,client:'official SDK',toolCount:bt.length,fullSchemaParity:true});
   if(schema==='ifa-1.5.3.5'){
    const text='# 工具清单 · iFA MCP '+version+'\n\n默认P2共'+bt.length+'个工具。启用 Modbus 后新增的工具见 Modbus接入.md。此表表示注册范围，不能替代运行时可用性验证。新版旧RPC限制见使用限制.md。参数以实际tools/list为准。\n\n| 工具 | 类型 | 用途 |\n|---|---|---|\n'
     +bt.map(t=>'| '+t.name+' | '+(t.annotations?.readOnlyHint?'只读':'工程写入/操作')+' | '+(t.description||'').replaceAll('|','/').replaceAll('\n',' ')+' |').join('\n')+'\n';
    await fs.writeFile(path.join(release,'工具清单.md'),text);
   }
  }finally{await binaryClient.close();await sourceClient.close();}
  for(const phase of ['P2',...(schema==='ifa-1.5.3.5'?['P1','P0']:[])]){
   const report=path.join(checkDir,schema+'-'+phase+'.json');
   const app=process.env.RELEASE_DSH_EXE||path.join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness','DeepSeek Harness.exe');
   const result=await run(app,['--expose-internals',path.join(root,'tools/verify-release-dsh.cjs')],{
    ELECTRON_RUN_AS_NODE:'1',RELEASE_TEST_EXE:exe,RELEASE_TEST_CWD:checkDir,RELEASE_TEST_ENDPOINT:endpoint,
    RELEASE_TEST_DATA:path.join(checkDir,schema+'-'+phase+'-data'),RELEASE_TEST_PHASE:phase,RELEASE_TEST_SCHEMA:schema,RELEASE_TEST_REPORT:report
   });
   assert.equal(result.code,0,result.stderr+'\n'+result.stdout);
   summary.runs.push({schema,client:'DSH bundled native MCP adapter',...(JSON.parse(await fs.readFile(report,'utf8')))});
  }
  assert.equal(created,1);assert.equal(updated,1);
  summary.runs.push({schema,fixtureCreates:created,fixtureUpdates:updated,repeatedWriteSkipped:true});
 }finally{for(const s of sessions)s.destroy();await new Promise(resolve=>server.close(resolve));}
}
summary.passed=true;
await fs.writeFile(path.join(checkDir,'summary.json'),JSON.stringify(summary,null,2));
await fs.writeFile(path.join(release,'验收结果.json'),JSON.stringify(summary,null,2));
console.log(JSON.stringify({passed:true,checkDir,summary},null,2));
