import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import crypto from 'node:crypto';
import {z} from 'zod';import {loadApiRoot} from '../server/proto.mjs';import {Workflows} from '../server/workflows.mjs';
import {SLAVE_OPERATIONS,SLAVE_LOCAL_OPERATIONS} from '../server/slave-operations.mjs';import {inputSchema} from '../server/schema.mjs';import {packageRoot} from '../server/config.mjs';
const root=await loadApiRoot(),model='a'.repeat(32),other='b'.repeat(32),ok=data=>({transportOk:true,businessOk:true,code:0,data});
function harness(handler=()=>undefined){
 const nodes=[{identity:'eth',name:'EtherCAT',deviceId:'plc',type:232,children:[]},{identity:'bus',name:'Inovance_Bus',deviceId:'plc',type:229,children:[]},{identity:'main',name:'Main',deviceId:'plc',type:236,children:[]}];
 const state={tree:{identity:'project',children:[{identity:'plc',name:'PLC',deviceId:'plc',type:201,children:nodes}]},devices:[{identity:'plc',name:'PLC',diviceType:1,rootDeviceId:'plc'}],ports:[{portID:'eth',portName:'EtherCAT',homeDiviceID:'plc'},{portID:'bus',portName:'Inovance_Bus',homeDiviceID:'plc'}],mappings:[{channel:'Input',tag:'',dataType:'USINT'}]};
 const calls=[];
 const add=(name='Servo',md5=model,parent='eth',rootDeviceId='plc')=>{const value={identity:crypto.randomUUID(),name,deviceMD5:md5,rootDeviceId};state.devices.push(value);nodes.find(n=>n.identity===parent).children.push({identity:value.identity,name,description:` (${name})`,deviceId:'plc',type:206,children:[]});return value;};
 const client={root,config:{endpoint:'http://127.0.0.1:9000'},methodFor:(s,m)=>root.lookupService(s).methods[m],invoke:async(s,m,i)=>{
  calls.push({m,i});const result=await handler(m,i,state,add);if(result!==undefined)return structuredClone(result);
  if(m==='GetProjectTreeExportNodeItem')return ok(structuredClone(state.tree));
  if(m==='GetDeviceItems')return ok(structuredClone(state.devices));
  if(m==='GetAllLogicDevices')return ok([{identity:'plc',name:'PLC'}]);
  if(m==='GetDevicePortItems')return ok(structuredClone(state.ports));
  if(m==='GetDeviceProtocolItems'||m==='GetLinksByPort')return ok([]);
  if(m==='GetMd5CodeByDeviceName')return ok(JSON.stringify(model));
  if(m==='GetSTProgram')return ok({programUnit:{variablesGroups:[{variables:[{name:'byInput',type:'USINT'}]}]}});
  if(m==='GetModuleInfo')return ok({mappings:structuredClone(state.mappings),parameters:[]});
  throw Error('Unexpected RPC '+m);
 }};
 return {calls,state,add,flow:new Workflows(client,{snapshotsDir:path.join(packageRoot,'artifacts','slave-unit',crypto.randomUUID())})};
}
const servo={plcName:'PLC',portName:'EtherCAT',servoTypeName:'Servo',count:1};
test('all eight fixed RPC schemas and four local workflow schemas are strict and serializable',()=>{
 assert.equal(SLAVE_OPERATIONS.length,8);assert.equal(SLAVE_LOCAL_OPERATIONS.length,4);
 for(const op of SLAVE_OPERATIONS){const schema=inputSchema(root.lookupService(op.service).methods[op.rpc].resolvedRequestType,op);assert.ok(z.toJSONSchema(schema));assert.equal(schema.safeParse({madeUp:1}).success,false);}
 for(const op of SLAVE_LOCAL_OPERATIONS)assert.ok(z.toJSONSchema(op.schema));
});
test('invalid batch counts, unknown ports and unresolved models never mutate',async()=>{
 for(const count of [0,33]){const h=harness(()=>assert.fail('RPC must not run'));assert.equal((await h.flow.execute('ifa_servo_add',{...servo,count})).businessOk,false);}
 const h=harness();assert.equal((await h.flow.execute('ifa_servo_add',{...servo,portName:'Missing'})).error.kind,'PARENT_NOT_FOUND');assert.ok(!h.calls.some(c=>c.m==='AddServoSystem'));
 const missing=harness(m=>m==='GetMd5CodeByDeviceName'?ok('null'):undefined);assert.equal((await missing.flow.execute('ifa_servo_add',servo)).error.kind,'MODEL_NOT_FOUND');assert.ok(!missing.calls.some(c=>c.m==='AddServoSystem'));
});
test('servo creation verifies exact new ID, model, count and parent',async()=>{
 const h=harness((m,i,s,add)=>m==='AddServoSystem'?ok([add()]):undefined);
 const result=await h.flow.execute('ifa_servo_add',servo);assert.equal(result.businessOk,true);assert.equal(result.addedDevices.length,1);assert.ok(result.snapshot);
});
test('a same-model device under the wrong parent cannot confirm creation',async()=>{
 const h=harness((m,i,s,add)=>m==='AddServoSystem'?ok([add('Servo',model,'bus')]):undefined);
 assert.equal((await h.flow.execute('ifa_servo_add',servo)).businessOk,false);
});
test('helper revision choice requires matching acknowledgement and exact model label',async()=>{
 for(const labelMatches of [true,false]){
  const h=harness((m,i,s,add)=>m==='AddServoSystem'?ok([add(labelMatches?'Servo':'Wrong',other)]):undefined);
  const result=await h.flow.execute('ifa_servo_add',servo);assert.equal(result.businessOk,labelMatches);if(labelMatches)assert.equal(result.modelSelection.actualMd5[0],other);
 }
});

test('Ethernet slave resolution uses category three rather than EtherCAT category two',async()=>{
 const h=harness((m,i,s,add)=>{
  if(m==='GetMd5CodeByDeviceName'){assert.equal(i.deviceType,3);return ok(JSON.stringify(model));}
  if(m==='AddNetworkSlaveModule')return ok([add('Coupler')]);
 });h.state.ports[0].portName='LAN1';h.state.ports[0].portType=196608;
 assert.equal((await h.flow.execute('ifa_network_slave_add',{plcName:'PLC',portName:'LAN1',slaveTypeName:'Coupler',count:1})).businessOk,true);
});

test('IO below an Ethernet coupler resolves category five',async()=>{
 const h=harness((m,i,s)=>{
  if(m==='GetMd5CodeByDeviceName'){assert.equal(i.deviceType,5);return ok(JSON.stringify(model));}
  if(m==='AddInputOutputModuleOfCoupler'){
   const coupler=s.tree.children[0].children[0].children[0];
   const item={identity:'io',name:'IO',deviceMD5:model,rootDeviceId:'self'};
   coupler.children.push({identity:'io',name:'IO',deviceId:'plc',type:206,children:[]});s.devices.push(item);return ok([item]);
  }
 });h.state.ports[0].portName='LAN1';h.state.ports[0].portType=196608;h.add('Coupler');
 assert.equal((await h.flow.execute('ifa_coupler_io_add',{plcName:'PLC',rtuName:'Coupler',iOTypeName:'IO',count:1})).businessOk,true);
});
test('nested module rootDeviceId is not substituted for actual tree membership',async()=>{
 const h=harness((m,i,s,add)=>m==='AddServoSystem'?ok([add('Servo',model,'eth','self')]):undefined);
 assert.equal((await h.flow.execute('ifa_servo_add',servo)).businessOk,true);
});
test('wrong batch size and timeout never claim success or replay a write',async()=>{
 const h=harness((m,i,s,add)=>m==='AddServoSystem'?ok([add()]):undefined);
 assert.equal((await h.flow.execute('ifa_servo_add',{...servo,count:2})).businessOk,false);
 const stalled=harness(m=>m==='AddServoSystem'?{transportOk:false,businessOk:false,error:{kind:'TIMEOUT'}}:undefined);
 assert.equal((await stalled.flow.execute('ifa_servo_add',servo)).outcome,'unknown');assert.equal(stalled.calls.filter(c=>c.m==='AddServoSystem').length,1);
});

test('a business failure after creating a resource reports partial completion without retry',async()=>{
 const h=harness((m,i,s,add)=>{if(m==='AddServoSystem'){add();return {transportOk:true,businessOk:false,code:10005};}});
 const result=await h.flow.execute('ifa_servo_add',servo);assert.equal(result.businessOk,false);assert.equal(result.partialCompletion,true);assert.equal(result.createdNodes.length,1);
 assert.equal(h.calls.filter(c=>c.m==='AddServoSystem').length,1);
});
test('axis existence and binding evidence are separate; wrong or missing association remains unconfirmed',async()=>{
 for(const target of ['Servo','Other',null]){
  const h=harness((m,i,s)=>{
   if(m==='CreateAndBindAxisToServo'){s.tree.children[0].children.push({identity:'axis',name:'Axis',deviceId:'plc',type:214,children:[]});return ok(true);}
   if(m==='GetModuleInfo')return ok({parameters:target?[{name:'AssociatedServo',value:{simpleValue:{value:target}}}]:[]});
  });h.add();
  const result=await h.flow.execute('ifa_axis_servo_create',{plcName:'PLC',axisName:'Axis',axisType:'总线控制轴',servoName:'Servo'});
  assert.equal(result.axisCreated,true);assert.equal(result.bindingAcknowledged,true);assert.equal(result.businessOk,target==='Servo');
 }
});
test('existing axis name stops composite before creating any servo',async()=>{
 const h=harness();h.state.tree.children[0].children.push({identity:'axis',name:'Axis',type:214,deviceId:'plc'});
 const result=await h.flow.execute('ifa_servo_axis_create',{plcName:servo.plcName,portName:servo.portName,servoTypeName:servo.servoTypeName,axisName:'Axis',axisType:'总线控制轴'});
 assert.equal(result.error.kind,'DUPLICATE');assert.ok(!h.calls.some(c=>c.m==='AddServoSystem'));
});
test('IO binding sends the declared Main scalar and verifies the complete returned path',async()=>{
 const h=harness((m,i,s)=>{if(m==='BindVarToIOChannel'){assert.equal(i.varName,'byInput');s.mappings[0].tag='Application.Main.byInput';return ok(true);}});h.add('Module');
 const result=await h.flow.execute('ifa_io_variable_bind',{plcName:'PLC',iOTypeName:'Module',channelName:'Input',varName:'Main.byInput'});
 assert.equal(result.businessOk,true);assert.equal(result.resolvedVariable,'Application.Main.byInput');
});
test('unknown channel, GVL paths and missing declarations never invoke binding',async()=>{
 for(const change of [{channelName:'Missing'},{varName:'GVL.byInput'},{varName:'Main.notDeclared'}]){
  const h=harness();h.add('Module');
  const value=await h.flow.execute('ifa_io_variable_bind',{plcName:'PLC',iOTypeName:'Module',channelName:'Input',varName:'Main.byInput',...change});
  assert.equal(value.businessOk,false);assert.ok(!h.calls.some(c=>c.m==='BindVarToIOChannel'));
 }
});
test('incorrect returned IO paths stay unconfirmed',async()=>{
 const h=harness((m,i,s)=>{if(m==='BindVarToIOChannel'){s.mappings[0].tag='Application.Main.GVL.byInput';return ok(true);}});h.add('Module');
 assert.equal((await h.flow.execute('ifa_io_variable_bind',{plcName:'PLC',iOTypeName:'Module',channelName:'Input',varName:'byInput'})).businessOk,false);
});
test('parameter inspection filters and paginates without sending local options to the RPC',async()=>{
 const h=harness((m,i)=>{if(m==='GetModuleInfo'){assert.deepEqual(i,{deviceId:'plc',nodeId:'n'});return ok({parameters:[{name:'DriveID'},{name:'CycleTime'},{name:'DriveType'}],mappings:[]});}});
 const result=await h.flow.execute('ifa_module_inspect',{deviceId:'plc',nodeId:'n',query:'drive',limit:1});
 assert.equal(result.data.parameters[0].name,'DriveID');assert.equal(result.pagination.parameters.totalCount,2);assert.equal(result.pagination.parameters.nextOffset,1);
});
test('inspection preserves module read failures instead of pretending an empty configuration',async()=>{
 const h=harness(m=>m==='GetModuleInfo'?{transportOk:true,businessOk:false,code:10014}:undefined);h.add();
 const result=await h.flow.execute('ifa_slave_inspect',{plcName:'PLC'});assert.equal(result.businessOk,true);assert.equal(result.moduleReadFailures.length,1);assert.equal(result.moduleReadFailures[0].result.code,10014);assert.ok(!Object.hasOwn(result.nodes[0],'children'));
});

test('composite preserves the created servo when the axis step fails and never repeats either mutation',async()=>{
 const h=harness((m,i,s,add)=>{
  if(m==='AddServoSystem')return ok([add()]);
  if(m==='CreateAndBindAxisToServo')return {transportOk:true,businessOk:false,code:123,message:'Axis failure'};
 });
 const result=await h.flow.execute('ifa_servo_axis_create',{plcName:'PLC',portName:'EtherCAT',servoTypeName:'Servo',axisName:'Axis',axisType:'总线控制轴'});
 assert.equal(result.partialCompletion,true);assert.equal(result.axis.code,123);assert.equal(result.servo.addedDevices.length,1);
 assert.equal(h.calls.filter(c=>c.m==='AddServoSystem').length,1);assert.equal(h.calls.filter(c=>c.m==='CreateAndBindAxisToServo').length,1);
});

test('port assignment requires observed ownership change and preserves official unassign errors',async()=>{
 const h=harness((m,i,s)=>{
  if(m==='GetDevicePortItems')return ok(s.ports.filter(p=>p.homeDiviceID===i.deviceId));
  if(m==='AssignPort'){s.ports[0].homeDiviceID=i.parentDeviceId;return ok(true);}
  if(m==='UnAssignPort')return {transportOk:true,businessOk:false,code:10032,message:'取消端口分配失败'};
 });h.state.devices.push({identity:'other',name:'Other'});
 assert.equal((await h.flow.execute('ifa_port_assign',{portId:'eth',parentDeviceId:'other'})).businessOk,true);
 const value=await h.flow.execute('ifa_port_unassign',{portId:'eth',parentDeviceId:'other'});assert.equal(value.code,10032);assert.equal(value.businessOk,false);
});

test('failed port readback cannot prove that an unassigned port disappeared',async()=>{
 let written=false;
 const h=harness(m=>{
  if(m==='GetDevicePortItems'&&written)return {transportOk:false,businessOk:false,rpc:'DeviceSystem.v1.IDeviceSystemService/GetDevicePortItems'};
  if(m==='UnAssignPort'){written=true;return ok(true);}
 });
 const value=await h.flow.execute('ifa_port_unassign',{portId:'eth',parentDeviceId:'plc'});
 assert.equal(value.verified,false);assert.equal(value.businessOk,false);assert.equal(value.outcome,'acknowledged-but-readback-unconfirmed');
});

test('missing coupler reports actual instance candidates without attempting a write',async()=>{
 const h=harness();h.add('Coupler_Instance');
 const result=await h.flow.execute('ifa_coupler_io_add',{plcName:'PLC',rtuName:'Coupler_Model',iOTypeName:'IO',count:1});
 assert.equal(result.error.kind,'PARENT_NOT_FOUND');assert.equal(result.availableParents[0].name,'Coupler_Instance');
 assert.ok(!h.calls.some(c=>c.m==='AddInputOutputModuleOfCoupler'));
});

test('axis without association metadata is explicitly partial and cannot be confirmed by drive numbers',async()=>{
 const h=harness((m,i,s)=>{
  if(m==='CreateAndBindAxisToServo'){s.tree.children[0].children.push({identity:'axis',name:'Axis',deviceId:'plc',type:214,children:[]});return ok(true);}
  if(m==='GetModuleInfo')return ok({parameters:[{name:'wDriveID',value:{simpleValue:{value:'0'}}},{name:'Logical device number',value:{simpleValue:{value:'0'}}}],busTask:{taskName:'Servo'}});
 });h.add();
 const result=await h.flow.execute('ifa_axis_servo_create',{plcName:'PLC',axisName:'Axis',axisType:'总线控制轴',servoName:'Servo'});
 assert.equal(result.businessOk,false);assert.equal(result.bindingVerified,null);assert.equal(result.completion,'partial');assert.equal(result.partialCompletion,true);
 assert.equal(result.bindingEvidence.status,'unavailable');assert.equal(result.nextStep.nodeId,'axis');assert.equal(result.nextStep.doNotReplayCreate,true);
});

test('composite exposes the existing axis and pending binding directly instead of inviting a replay',async()=>{
 const h=harness((m,i,s,add)=>{
  if(m==='AddServoSystem')return ok([add()]);
  if(m==='CreateAndBindAxisToServo'){s.tree.children[0].children.push({identity:'axis',name:'Axis',deviceId:'plc',type:214,children:[]});return ok(true);}
 });
 const args={plcName:'PLC',portName:'EtherCAT',servoTypeName:'Servo',axisName:'Axis',axisType:'总线控制轴'};
 const result=await h.flow.execute('ifa_servo_axis_create',args);assert.equal(result.stage,'verify-axis-binding');assert.equal(result.axisCreated,true);assert.equal(result.bindingVerified,null);assert.equal(result.nextStep.doNotReplayCreate,true);
 assert.equal((await h.flow.execute('ifa_servo_axis_create',args)).error.kind,'DUPLICATE');assert.equal(h.calls.filter(c=>c.m==='AddServoSystem').length,1);
});

test('unassigning from a stale owner is rejected before mutation',async()=>{
 const h=harness();h.state.devices.push({identity:'other',name:'Other'});
 const result=await h.flow.execute('ifa_port_unassign',{portId:'eth',parentDeviceId:'other'});
 assert.equal(result.error.kind,'PORT_OWNER_MISMATCH');assert.equal(result.currentOwnerId,'plc');assert.ok(!h.calls.some(c=>c.m==='UnAssignPort'));
});

test('official unassign failure still reads ownership and preserves partial state changes',async()=>{
 const h=harness((m,i,s)=>{
  if(m==='GetDevicePortItems')return ok(s.ports.filter(p=>p.homeDiviceID===i.deviceId));
  if(m==='UnAssignPort'){s.ports[0].homeDiviceID='other';return {transportOk:true,businessOk:false,code:10032};}
 });h.state.devices.push({identity:'other',name:'Other'});
 const result=await h.flow.execute('ifa_port_unassign',{portId:'eth',parentDeviceId:'plc'});
 assert.equal(result.code,10032);assert.equal(result.businessOk,false);assert.equal(result.partialCompletion,true);assert.deepEqual(result.ownership,{beforeOwnerId:'plc',afterOwnerIds:['other']});assert.equal(h.calls.filter(c=>c.m==='UnAssignPort').length,1);
});

test('slave helper failure preserves its code and identifies inconsistent PLC inventory without retrying',async()=>{
 const h=harness(m=>m==='AddNetworkSlaveModule'?{transportOk:true,businessOk:false,code:10005}:undefined);
 h.state.devices.push({identity:'ghost',name:'Ghost',diviceType:3,rootDeviceId:'plc'});
 const result=await h.flow.execute('ifa_network_slave_add',{plcName:'PLC',portName:'EtherCAT',slaveTypeName:'Coupler',count:1});
 assert.equal(result.code,10005);assert.equal(result.diagnostic.unrepresentedDevices[0].identity,'ghost');assert.equal(result.partialCompletion,false);assert.equal(h.calls.filter(c=>c.m==='AddNetworkSlaveModule').length,1);
});

test('axis refuses a stale platform-only servo before invoking creation',async()=>{
 const h=harness();h.state.devices.push({identity:'ghost',name:'Servo',rootDeviceId:'plc'});
 const result=await h.flow.execute('ifa_axis_servo_create',{plcName:'PLC',axisName:'Axis',axisType:'总线控制轴',servoName:'Servo'});
 assert.equal(result.error.kind,'AMBIGUOUS_SERVO');assert.equal(result.platformCandidates[0].identity,'ghost');assert.ok(!h.calls.some(c=>c.m==='CreateAndBindAxisToServo'));
});

test('axis uses actual hardware-tree membership even when the servo root field points to itself',async()=>{
 const h=harness((m,i,s)=>{if(m==='CreateAndBindAxisToServo'){s.tree.children[0].children.push({identity:'axis',name:'Axis',deviceId:'plc',type:214,children:[]});return ok(true);}});h.add('Servo',model,'eth','self');
 const result=await h.flow.execute('ifa_axis_servo_create',{plcName:'PLC',axisName:'Axis',axisType:'总线控制轴',servoName:'Servo'});
 assert.equal(result.axisCreated,true);assert.equal(result.bindingVerified,null);assert.equal(h.calls.filter(c=>c.m==='CreateAndBindAxisToServo').length,1);
});
