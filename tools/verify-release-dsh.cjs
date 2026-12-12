// Development-only. DSH native client, without model or credentials.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{pathToFileURL}=require('node:url');
const base=path.join(path.dirname(process.execPath),'resources/app.asar/dsh');
async function load(name){return import(pathToFileURL(require.resolve(name,{paths:[base]})).href);}
(async()=>{
 const {Client}=await load('@modelcontextprotocol/client');
 const {StdioClientTransport}=await load('@modelcontextprotocol/client/stdio');
 const {assertSupportedJsonSchema}=await load('@deepseek-ai/dsh-tools');
 const {createMcpToolDefinition}=await load('@deepseek-ai/dsh-mcp-client');
 const report={modelStarted:false,cloudRequests:0,phase:process.env.RELEASE_TEST_PHASE||'P2',schemaProfile:process.env.RELEASE_TEST_SCHEMA};
 const client=new Client({name:'dsh-binary-release-check',version:'1.0.0'},{capabilities:{},versionNegotiation:{mode:'auto'}});
 try{
  await client.connect(new StdioClientTransport({command:process.env.RELEASE_TEST_EXE,args:[],cwd:process.env.RELEASE_TEST_CWD,
   env:{IFA_PROTO_ROOT:process.env.IFA_PROTO_ROOT,IFA_PHASE:report.phase,IFA_CLIENT_PROFILE:'dsh',IFA_SCHEMA_PROFILE:report.schemaProfile,IFA_ENDPOINT:process.env.RELEASE_TEST_ENDPOINT,IFA_DATA_DIR:process.env.RELEASE_TEST_DATA}}));
  const tools=(await client.listTools()).tools;report.server=client.getServerVersion();report.toolCount=tools.length;
  report.schemaFailures=[];
  for(const t of tools)try{assertSupportedJsonSchema(t.inputSchema);}catch(e){report.schemaFailures.push({tool:t.name,error:e.message});}
  assert.equal(report.schemaFailures.length,0);
  assert.equal(report.toolCount,report.phase==='P2'?123:report.phase==='P1'?56:5);
  const calls=report.calls=[];
  async function call(name,args){
   const t=tools.find(t=>t.name===name);assert.ok(t,name);
   let raw;
   const def=createMcpToolDefinition({get:()=>undefined},{name:'mcp__ifa__'+name,rawName:name,description:t.description,inputSchema:t.inputSchema,outputSchema:t.outputSchema,
    call:async(a,exec)=>(raw=await client.callTool({name,arguments:a},{signal:exec.signal,toolDefinition:t}),raw)});
   assertSupportedJsonSchema(def.parameters);assertSupportedJsonSchema(def.output.schema);
   const started=performance.now();
   await def.execute(args,{signal:new AbortController().signal});
   assert.notEqual(raw.isError,true,JSON.stringify(raw));
   calls.push({name,passed:true,elapsedMs:Math.round((performance.now()-started)*100)/100});
   return raw.structuredContent;
  }
  const cap=await call('ifa_capabilities',{});assert.equal(cap.clientProfile,'dsh');assert.equal(cap.installation.profile,report.schemaProfile);
  const diag=await call('ifa_connection_status',{});assert.equal(diag.reachable,true);assert.equal(diag.fullySuccessful,true);
  await call('ifa_plcs_list',{});
  if(report.phase==='P2'){
   await call('ifa_device_models_resolve',{models:[{deviceModel:'SV660_1Axis_00911',deviceType:2}]});
   const example=JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.RELEASE_TEST_EXE),'FB示例.json'),'utf8'));
   const args=example.创建.arguments;args.deviceId='fixture-device';args.parentNodeId='fixture-parent';
   const created=await call('ifa_st_function_block_create',args);assert.equal(created.businessOk,true);assert.equal(created.verified,true);
   const getArgs={deviceId:args.deviceId,nodeId:created.data};
   const read=await call('ifa_st_function_block_get',getArgs);assert.equal(read.data.body,'iOutput := iInput + 1;');
   const updated=await call('ifa_st_function_block_update',{...getArgs,sTFunctionBlock:{body:'iOutput := iInput + 2;'}});
   assert.equal(updated.verified,true);
   const unchanged=await call('ifa_st_function_block_update',{...getArgs,sTFunctionBlock:{body:'iOutput := iInput + 2;'}});
   assert.equal(unchanged.noChanges,true);assert.equal(unchanged.mutationPerformed,false);
   try{const invalid=await client.callTool({name:'ifa_device_models_resolve',arguments:{models:[]}});assert.equal(invalid.isError,true);}
   catch(e){assert.equal(e.code,-32602);}
   report.strictValidationPreserved=true;
  }
  report.passed=true;
 }finally{await client.close();}
 fs.writeFileSync(process.env.RELEASE_TEST_REPORT,JSON.stringify(report,null,2));
 console.log(JSON.stringify(report));
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
