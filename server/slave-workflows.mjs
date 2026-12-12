import { mapReads } from './parallel.mjs';
const D='DeviceSystem.v1.IDeviceSystemService',L='OpenApiLogic.v1.ILogicDeviceService';
const fail=(kind,message,extra={})=>({transportOk:false,businessOk:false,error:{kind,message},...extra});
const flatten=n=>n?[n,...(n.children||[]).flatMap(flatten)]:[];
const md5Value=result=>{try{return JSON.parse(result.data);}catch{return result.data;}};
const tags=mappings=>(mappings||[]).flatMap(m=>[m,...tags(m.subChannel)]);
export class SlaveWorkflows {
  constructor(owner){this.owner=owner;}
  call(s,m,i,o){return this.owner.call(s,m,i,o);}
  async context(plcName,options){
    const [inventory,plcs]=await Promise.all([this.owner.p2.inventory(options),this.call(L,'GetAllLogicDevices',{},options)]);
    if(!inventory.businessOk||!plcs.businessOk)return fail('READ_BEFORE_WRITE','无法读取工程或PLC清单。',{inventory,plcs});
    const candidates=plcs.data.filter(p=>p.name===plcName);
    if(candidates.length!==1)return fail('AMBIGUOUS_NAME','PLC名称必须精确唯一匹配。',{candidates});
    const plc=candidates[0], nodes=flatten(inventory.tree.data).filter(n=>n.deviceId===plc.identity);
    const ports=await this.call(D,'GetDevicePortItems',{deviceId:plc.identity},options);
    if(!ports.businessOk)return ports;
    return {businessOk:true,inventory,plc,nodes,ports};
  }
  async resolve(models,options){
    const results=await mapReads(models,async model=>{
      const result=await this.call(D,'GetMd5CodeByDeviceName',model,options);
      const md5=md5Value(result);
      return {...model,...result,md5:typeof md5==='string'&&/^[a-f\d]{32}$/i.test(md5)?md5:null};
    });
    return {transportOk:results.every(r=>r.transportOk),businessOk:results.every(r=>r.businessOk&&r.md5),results};
  }
  async inspect(input,options){
    const context=await this.context(input.plcName,options);if(!context.businessOk)return context;
    const targets=context.nodes.filter(n=>[206,214,235].includes(n.type));
    const page=targets.slice(input.offset,input.offset+input.limit);
    const parents=new Map(flatten(context.inventory.tree.data).flatMap(n=>(n.children||[]).map(c=>[c.identity,n.identity])));
    const compact=node=>{const {children,...value}=node;return {...value,parentId:parents.get(node.identity)};};
    const modules=input.includeModules?await mapReads(page,async node=>{
      const result=await this.call(L,'GetModuleInfo',{deviceId:context.plc.identity,nodeId:node.identity},options);
      return {node:compact(node),result:result.businessOk?{...result,data:{deviceInfo:result.data.deviceInfo,attribute:result.data.attribute,busTask:result.data.busTask,parameterCount:result.data.parameters?.length||0,variableMappingCount:result.data.mappings?.length||0,mappings:(result.data.mappings||[]).slice(0,10)},truncated:result.data.mappings?.length>10,note:'完整参数和映射请用ifa_module_inspect分页读取。'}:result};
    }):[];
    return {transportOk:true,businessOk:true,plc:context.plc,ports:context.ports.data,
      nodes:context.nodes.map(compact),axes:context.nodes.filter(n=>n.type===214).map(compact),modules,
      moduleReadFailures:modules.filter(m=>!m.result.businessOk).map(m=>({node:m.node,result:m.result})),
      pagination:{offset:input.offset,limit:input.limit,totalCount:targets.length,nextOffset:input.offset+input.limit<targets.length?input.offset+input.limit:null},
      note:'轴节点存在不单独证明伺服绑定；模块读取失败逐项保留。'};
  }
  async run(op,input,options){
    if(op.local){
      if(op.name==='ifa_device_models_resolve')return this.resolve(input.models,options);
      if(op.name==='ifa_slave_inspect')return this.inspect(input,options);
      if(op.name==='ifa_module_inspect'){
        const result=await this.call(L,'GetModuleInfo',{deviceId:input.deviceId,nodeId:input.nodeId},options);if(!result.businessOk)return result;
        const query=input.query.toLocaleLowerCase();
        const parameters=(result.data.parameters||[]).filter(p=>!query||(p.name||'').toLocaleLowerCase().includes(query));
        const mappings=tags(result.data.mappings).filter(m=>!query||(m.channel||'').toLocaleLowerCase().includes(query));
        const paging=items=>({offset:input.offset,limit:input.limit,totalCount:items.length,nextOffset:input.offset+input.limit<items.length?input.offset+input.limit:null});
        return {...result,data:{...result.data,parameters:parameters.slice(input.offset,input.offset+input.limit),mappings:mappings.slice(input.offset,input.offset+input.limit)},pagination:{parameters:paging(parameters),mappings:paging(mappings)},query:input.query};
      }
      return this.servoAxis(input,options);
    }
    if(Object.values(input).some(v=>typeof v==='string'&&!v.trim()))return fail('INPUT','名称和ID不能为空。');
    if(Object.hasOwn(input,'count')&&(!Number.isInteger(input.count)||input.count<1||input.count>32))return fail('INPUT','单次添加数量必须为1–32。');
    if(['AssignPort','UnAssignPort'].includes(op.rpc))return this.assign(op,input,options);
    const context=await this.context(input.plcName,options);if(!context.businessOk)return context;
    if(op.rpc==='CreateAndBindAxisToServo')return this.axis(op,input,context,options);
    if(op.rpc==='BindVarToIOChannel')return this.bindIO(op,input,context,options);
    return this.add(op,input,context,options);
  }
  async add(op,input,context,options){
    let parent,category;
    if(op.rpc==='AddInputOutputModule'){
      parent=context.ports.data.filter(p=>/Inovance_Bus|LocalBus/i.test(p.portName));category=1;
    }else if(op.rpc==='AddInputOutputModuleOfCoupler'){
      parent=context.nodes.filter(n=>n.name===input.rtuName);category=4;
      if(parent.length===1){
        const parents=new Map(flatten(context.inventory.tree.data).flatMap(n=>(n.children||[]).map(c=>[c.identity,n.identity])));
        let cursor=parent[0].identity;
        while(cursor&&!context.ports.data.some(p=>p.portID===cursor))cursor=parents.get(cursor);
        const port=context.ports.data.find(p=>p.portID===cursor);
        if(port?.portType===196608||/^LAN|EtherNet/i.test(port?.portName||''))category=5;
      }
    }else {parent=context.ports.data.filter(p=>p.portName===input.portName);category=parent[0]?.portType===196608||/^LAN|EtherNet/i.test(input.portName)?3:2;}
    if(parent.length!==1)return fail(parent.length?'AMBIGUOUS_PARENT':'PARENT_NOT_FOUND',
      op.rpc==='AddInputOutputModuleOfCoupler'?'rtuName必须是当前PLC内已存在耦合器的实例名称，不是型号；先添加耦合器，再使用addedDevices中的name。':'portName必须精确匹配当前PLC的实际端口；先调用ifa_slave_inspect。',
      {candidates:parent,availableParents:op.rpc==='AddInputOutputModuleOfCoupler'?context.nodes.filter(n=>n.type===206).map(({identity,name,description})=>({identity,name,description})):context.ports.data.map(({portID,portName})=>({portID,portName}))});
    const parentId=parent[0].portID||parent[0].identity;
    const model=input.servoTypeName||input.slaveTypeName||input.iOTypeName;
    const resolved=await this.resolve([{deviceModel:model,deviceType:category}],options);
    if(!resolved.businessOk)return {...resolved,error:{kind:'MODEL_NOT_FOUND',message:'该型号与总线类别无法解析；未添加。'}};
    const md5=resolved.results[0].md5;
    const snapshot=this.owner.snapshot(op,{context,resolved},input);
    const result=await this.owner.mutate(op,input,{...options,timeoutMs:15000});result.snapshot=snapshot;
    if(!result.transportOk)return {...result,outcome:'unknown',note:'创建可能已生效，不自动重试。'};
    if(!result.businessOk){
      const after=await this.context(input.plcName,options);
      result.readback=after;
      result.createdNodes=after.businessOk?after.nodes.filter(n=>!context.nodes.some(b=>b.identity===n.identity)):[];
      result.partialCompletion=result.createdNodes.length>0;
      result.diagnostic={plcName:input.plcName,parentId,requestedModel:model,lookupMd5:md5,
        unrepresentedDevices:context.inventory.devices.data.filter(d=>d.rootDeviceId===context.plc.identity&&d.diviceType===3&&!context.nodes.some(n=>n.identity===d.identity)).map(({identity,name})=>({identity,name})),
        nextStep:result.partialCompletion?'先检查createdNodes和ifa_slave_inspect，不能重放添加操作。':'官方业务失败且未读到新增节点；保留原始错误码。核对型号/端口及PLC组态状态后再决定后续操作，不自动重试。'};
      return result;
    }
    const after=await this.context(input.plcName,options),beforeIds=new Set(context.nodes.map(n=>n.identity));
    const parentAfter=after.businessOk?after.nodes.find(n=>n.identity===parentId):null;
    const descendants=new Set(flatten(parentAfter).map(n=>n.identity));
    const added=after.businessOk?after.inventory.devices.data.filter(d=>{
      const node=after.nodes.find(n=>n.identity===d.identity);
      const acknowledged=Array.isArray(result.data)&&result.data.some(item=>item.identity===d.identity&&item.deviceMD5===d.deviceMD5);
      const modelVerified=d.deviceMD5===md5||(acknowledged&&node?.description?.trim()===`(${model})`);
      return !context.inventory.devices.data.some(b=>b.identity===d.identity)&&node?.deviceId===context.plc.identity&&modelVerified&&descendants.has(d.identity);
    }):[];
    result.readback=after;result.addedDevices=added;result.expectedParentId=parentId;
    if(added.some(d=>d.deviceMD5!==md5))result.modelSelection={requestedModel:model,lookupMd5:md5,actualMd5:[...new Set(added.map(d=>d.deviceMD5))],note:'官方按型号添加接口选择了另一已安装版本；已核对模块型号说明、应答ID/MD5及实际父子关系，未声称选中了lookupMd5版本。'};
    result.createdNodes=after.businessOk?after.nodes.filter(n=>!beforeIds.has(n.identity)):[];
    result.verified=after.businessOk&&added.length===input.count;result.businessOk=Boolean(result.verified);
    if(!result.verified)result.outcome='acknowledged-but-readback-unconfirmed';return result;
  }
  async axis(op,input,context,options){
    if(context.nodes.some(n=>n.name===input.axisName))return fail('DUPLICATE','当前PLC已有同名节点；未创建轴。');
    const servos=context.inventory.devices.data.filter(d=>d.name===input.servoName&&context.nodes.some(n=>n.identity===d.identity&&n.type===206));
    if(servos.length!==1)return fail('AMBIGUOUS_SERVO','伺服实例必须同时存在于设备清单和当前PLC的硬件树中且名称唯一；平台残留设备或rootDeviceId字段不能单独证明归属。',
      {candidates:servos,platformCandidates:context.inventory.devices.data.filter(d=>d.name===input.servoName),nextStep:'先用ifa_slave_inspect核对实际PLC硬件树；未创建轴。'});
    const snapshot=this.owner.snapshot(op,context,input);
    const result=await this.owner.mutate(op,input,{...options,timeoutMs:15000});result.snapshot=snapshot;
    if(!result.transportOk)return {...result,outcome:'unknown'};if(!result.businessOk)return result;
    const after=await this.context(input.plcName,options);
    const axis=after.businessOk?after.nodes.find(n=>n.name===input.axisName&&n.type===214&&!context.nodes.some(b=>b.identity===n.identity)):null;
    const detail=axis?await this.call(L,'GetModuleInfo',{deviceId:context.plc.identity,nodeId:axis.identity},options):null;
    const values=detail?.businessOk?(detail.data.parameters||[]).filter(p=>/servo|伺服|关联|驱动/i.test(p.name||'')):[];
    const bindingVerified=values.length?values.some(p=>[input.servoName,servos[0].identity].includes(p.value?.simpleValue?.value)):null;
    return {...result,businessOk:Boolean(axis&&bindingVerified),verified:Boolean(axis&&bindingVerified),axisCreated:Boolean(axis),bindingAcknowledged:true,bindingVerified,
      partialCompletion:Boolean(axis&&!bindingVerified),completion:axis&&bindingVerified?'verified':axis?'partial':'unconfirmed',
      bindingEvidence:{status:bindingVerified===true?'confirmed':bindingVerified===false?'mismatch':'unavailable',source:'GetModuleInfo.parameters',associationFields:values.map(p=>({id:p.id,name:p.name,value:p.value})),
        note:'wDriveID、Logical device number、轴存在、code=0和总线任务名称均不单独证明关联到目标伺服。'},
      nextStep:axis&&!bindingVerified?{action:'inspect-existing-axis',deviceId:context.plc.identity,nodeId:axis.identity,servoId:servos[0].identity,doNotReplayCreate:true}:undefined,
      axis,servo:servos[0],readback:after,axisDetail:detail,outcome:axis&&bindingVerified?'verified':'axis-or-binding-unconfirmed',
      note:bindingVerified?'轴与伺服绑定已读回。':'官方接受绑定请求；轴存在与绑定证据分开报告，没有关联字段时不宣称独立读回通过。'};
  }
  async bindIO(op,input,context,options){
    const targets=context.nodes.filter(n=>n.name===input.iOTypeName&&n.type===206);
    if(targets.length!==1)return fail('AMBIGUOUS_MODULE','模块实例名必须精确唯一匹配，不能用型号代替实例名。',{candidates:targets});
    const args={deviceId:context.plc.identity,nodeId:targets[0].identity};
    const before=await this.call(L,'GetModuleInfo',args,options);if(!before.businessOk)return before;
    const channels=tags(before.data.mappings).filter(m=>m.channel===input.channelName);
    if(channels.length!==1)return fail('AMBIGUOUS_CHANNEL','通道名称必须精确唯一匹配模块映射。',{candidates:channels});
    const qualified=input.varName.match(/^(?:Main\.)?([A-Za-z_]\w*)$/);
    if(!qualified)return fail('VARIABLE_PATH','本机旧版绑定RPC固定写入Application.Main下，只接受已声明的Main标量变量（例如Main.byInput）；GVL及其他POU路径不适用。');
    const objects=context.nodes.filter(n=>n.name==='Main'&&n.type===236);
    if(objects.length!==1)return fail('AMBIGUOUS_VARIABLE','变量所属GVL或程序必须唯一匹配。');
    const declaration=await this.call(L,objects[0].type===211?'GetGlobalVarsTable':'GetSTProgram',{deviceId:context.plc.identity,nodeId:objects[0].identity},options);
    if(!declaration.businessOk)return declaration;
    const groups=declaration.data.variablesGroups||declaration.data.programUnit?.variablesGroups||[];
    const variable=groups.flatMap(g=>g.variables||[]).find(v=>v.name===qualified[1]);
    if(!variable)return fail('NOT_FOUND','未找到已声明的目标变量，未修改映射。');
    const snapshot=this.owner.snapshot(op,{context,module:before,declaration},input);
    const wireInput={...input,varName:qualified[1]};
    const result=await this.owner.mutate(op,wireInput,{...options,timeoutMs:15000});result.snapshot=snapshot;
    if(!result.transportOk)return {...result,outcome:'unknown'};if(!result.businessOk)return result;
    const after=await this.call(L,'GetModuleInfo',args,options);
    const resolvedVariable=`Application.Main.${qualified[1]}`;
    const verified=Boolean(after.businessOk&&tags(after.data.mappings).some(m=>m.channel===input.channelName&&m.tag===resolvedVariable));
    return {...result,businessOk:verified,verified,resolvedVariable,requestedVariable:input.varName,readback:after,...(!verified?{outcome:'acknowledged-but-readback-unconfirmed'}:{})};
  }
  async assign(op,input,options){
    const inventory=await this.owner.p2.inventory(options);if(!inventory.businessOk)return inventory;
    if(!inventory.devices.data.some(d=>d.identity===input.parentDeviceId))return fail('NOT_FOUND','父设备不存在。');
    const before=await this.owner.p2.topology(inventory,input,options);
    if(!before.businessOk||before.queries.some(q=>q.rpc?.endsWith('/GetDevicePortItems')&&!q.businessOk))return fail('PORT_READ','不能完整读取端口归属，未修改。',{readback:before});
    const port=before.ports.find(p=>p.portID===input.portId);if(!port)return fail('NOT_FOUND','实际端口ID不存在。');
    if(op.rpc==='UnAssignPort'&&port.homeDiviceID!==input.parentDeviceId)return fail('PORT_OWNER_MISMATCH','parentDeviceId必须是该端口当前分配到的设备ID；未发起取消。',{currentOwnerId:port.homeDiviceID,portId:input.portId});
    const snapshot=this.owner.snapshot(op,{inventory,before},input);
    const result=await this.owner.mutate(op,input,{...options,timeoutMs:15000});result.snapshot=snapshot;
    if(!result.transportOk)return {...result,outcome:'unknown'};
    const after=await this.owner.p2.topology(await this.owner.p2.inventory(options),input,options);
    if(!after.businessOk||after.queries.some(q=>q.rpc?.endsWith('/GetDevicePortItems')&&!q.businessOk))return {...result,businessOk:false,verified:false,outcome:'acknowledged-but-readback-unconfirmed',readback:after};
    const found=after.ports.filter(p=>p.portID===input.portId);
    const ownership={beforeOwnerId:port.homeDiviceID,afterOwnerIds:[...new Set(found.map(p=>p.homeDiviceID))]};
    if(!result.businessOk)return {...result,verified:false,readback:after,ownership,
      partialCompletion:found.length===0||found.some(p=>p.homeDiviceID!==port.homeDiviceID),outcome:'official-business-failure',
      note:'保留官方失败码并已再次读取端口归属；不自动重试，也不把删除设备或重新分配到其他设备当作取消成功。'};
    const verified=op.rpc==='AssignPort'?port.homeDiviceID!==input.parentDeviceId&&found.some(p=>p.homeDiviceID===input.parentDeviceId):port.homeDiviceID===input.parentDeviceId&&found.every(p=>p.homeDiviceID!==input.parentDeviceId);
    return {...result,businessOk:verified,verified,readback:after,ownership,...(!verified?{outcome:'acknowledged-but-readback-unconfirmed',note:'端口归属未得到独立证据，不能仅按code=0认定完成。'}:{})};
  }
  async servoAxis(input,options){
    // Preflight axis name before creating any resource. Calls run within the owner's single write queue.
    const context=await this.context(input.plcName,options);if(!context.businessOk)return context;
    if(context.nodes.some(n=>n.name===input.axisName))return fail('DUPLICATE','轴名已存在，未创建伺服。');
    const servoOp={service:D,rpc:'AddServoSystem'};
    const servo=await this.add(servoOp,{plcName:input.plcName,portName:input.portName,servoTypeName:input.servoTypeName,count:1},context,options);
    if(!servo.businessOk)return {...servo,stage:'servo',partialCompletion:Boolean(servo.partialCompletion||(servo.transportOk&&servo.code===0))};
    if(options.signal?.aborted)return {...fail('CANCELLED','伺服已添加，后续轴创建已取消。'),partialCompletion:true,servo};
    const refreshed=await this.context(input.plcName,options);
    if(!refreshed.businessOk)return {...refreshed,stage:'before-axis',partialCompletion:true,servo};
    const axis=await this.axis({service:L,rpc:'CreateAndBindAxisToServo'},{plcName:input.plcName,axisName:input.axisName,axisType:input.axisType,servoName:servo.addedDevices[0].name},refreshed,options);
    return {transportOk:axis.transportOk,businessOk:axis.businessOk,servo,axis,stage:axis.axisCreated&&!axis.bindingVerified?'verify-axis-binding':'axis',
      axisCreated:axis.axisCreated,bindingAcknowledged:axis.bindingAcknowledged,bindingVerified:axis.bindingVerified,completion:axis.completion,
      nextStep:axis.nextStep,partialCompletion:!axis.businessOk,note:'不自动回滚已建资源；后续失败时先查询，不能重放整个组合操作。'};
  }
}
