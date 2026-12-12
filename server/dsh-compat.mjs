// DSH 0.2.1 accepts a limited JSON Schema vocabulary. This is a wire-only
// projection: tool registration and server-side Zod/Proto validation stay intact.
const annotations=['title','description','default','examples'];
const constraints=['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','pattern','format','minItems','maxItems'];
const finite=s=>Object.hasOwn(s,'const')?[s.const]:s.enum;
const kinds=s=>finite(s)?.map(v=>v===null?'null':Array.isArray(v)?'array':typeof v)||[s.type==='integer'?'number':s.type];
function disjoint(a,b){
 const av=finite(a),bv=finite(b);
 if(av&&bv)return !av.some(v=>bv.some(w=>JSON.stringify(v)===JSON.stringify(w)));
 const ak=kinds(a),bk=kinds(b);
 return ak.every(k=>k!==undefined&&!bk.includes(k))&&bk.every(k=>k!==undefined);
}
export function dshSchema(original){
 function pointer(ref){
  if(ref==='#')return original;
  if(!ref.startsWith('#/'))throw Error('Only local JSON Schema references are supported.');
  let value=original;
  for(const part of ref.slice(2).split('/')){
   const key=part.replaceAll('~1','/').replaceAll('~0','~');
   if(!value||!Object.hasOwn(value,key))throw Error('Unresolved JSON Schema reference.');
   value=value[key];
  }
  return value;
 }
 function project(schema,refs=new Set()){
  if(!schema||typeof schema!=='object'||Array.isArray(schema))return {};
  if(schema.$ref){
   if(refs.has(schema.$ref))return {description:'递归内容由服务器按原始Proto严格校验。'};
   return project(pointer(schema.$ref),new Set([...refs,schema.$ref]));
  }
  const value={};
  for(const key of annotations)if(Object.hasOwn(schema,key))value[key]=structuredClone(schema[key]);
  for(const key of ['type','enum','const','required'])if(Object.hasOwn(schema,key))value[key]=structuredClone(schema[key]);
  if(schema.properties)value.properties=Object.fromEntries(Object.entries(schema.properties).map(([k,v])=>[k,project(v,refs)]));
  if(Object.hasOwn(schema,'additionalProperties'))value.additionalProperties=typeof schema.additionalProperties==='boolean'?schema.additionalProperties:project(schema.additionalProperties,refs);
  if(schema.items)value.items=project(schema.items,refs);
  const alternatives=schema.anyOf||schema.oneOf;
  if(alternatives){
   const branches=[...new Map(alternatives.map(s=>{const p=project(s,refs);return [JSON.stringify(p),p];})).values()];
   if(branches.length===1)Object.assign(value,branches[0]);
   else if(branches.every((s,i)=>branches.slice(i+1).every(t=>disjoint(s,t))))value.oneOf=branches;
   else value.description=[value.description,'联合类型由服务器严格校验。'].filter(Boolean).join(' ');
  }
  const hints=constraints.filter(k=>Object.hasOwn(schema,k)).map(k=>`${k}=${schema[k]}`);
  if(hints.length)value.description=[value.description,'服务端约束：'+hints.join('；')+'。'].filter(Boolean).join(' ');
  return value;
 }
 const result=project(original);
 result.description=[result.description,'DSH兼容展示；完整边界和递归内容仍由服务器严格校验。'].filter(Boolean).join(' ');
 return result;
}
export function dshToolMessage(message){
 if(!message?.result||!Array.isArray(message.result.tools))return message;
 return {...message,result:{...message.result,tools:message.result.tools.map(tool=>({...tool,inputSchema:dshSchema(tool.inputSchema),...(tool.outputSchema?{outputSchema:dshSchema(tool.outputSchema)}:{})}))}};
}
export function configureClientTransport(transport,profile){
 if(!profile||profile==='standard')return transport;
 if(profile!=='dsh')throw Error('IFA_CLIENT_PROFILE仅支持standard或dsh。');
 const send=transport.send.bind(transport);
 transport.send=(message,options)=>send(dshToolMessage(message),options);
 return transport;
}
