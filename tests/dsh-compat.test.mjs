import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {dshSchema,dshToolMessage,configureClientTransport} from '../server/dsh-compat.mjs';
import {packageRoot} from '../server/config.mjs';

test('schema projection retains properties, required fields and boundary descriptions without mutating the original',()=>{
 const source={$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',required:['count'],additionalProperties:false,properties:{count:{type:'integer',minimum:1,maximum:32}}};
 const before=structuredClone(source),result=dshSchema(source);
 assert.deepEqual(source,before);assert.equal(result.type,'object');assert.deepEqual(result.required,['count']);assert.equal(result.additionalProperties,false);
 assert.equal(result.$schema,undefined);assert.equal(result.properties.count.minimum,undefined);assert.match(result.properties.count.description,/minimum=1/);
});
test('disjoint scalar unions use oneOf while overlapping unions remain server validated',()=>{
 const distinct=dshSchema({anyOf:[{type:'string'},{type:'number'}]});assert.equal(distinct.oneOf.length,2);
 const overlapping=dshSchema({anyOf:[{type:'number'},{type:'integer'}]});assert.equal(overlapping.oneOf,undefined);assert.match(overlapping.description,/服务器/);
});
test('recursive local references are bounded and no ref escapes the DSH presentation',()=>{
 const schema={type:'object',$defs:{Node:{type:'object',properties:{value:{type:'string'},children:{type:'array',items:{$ref:'#/$defs/Node'}}}}},properties:{node:{$ref:'#/$defs/Node'}}};
 const projected=dshSchema(schema),text=JSON.stringify(projected);assert.ok(!text.includes('$ref'));assert.ok(!text.includes('$defs'));assert.ok(text.includes('递归内容'));
 assert.equal(projected.properties.node.properties.value.type,'string');
});
test('ordinary call results and the default client transport remain untouched',async()=>{
 const result={jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'original'}],structuredContent:{businessOk:true,tools:[]}}};
 assert.equal(dshToolMessage(result),result);
 const seen=[],transport={send:async m=>seen.push(m)};
 assert.equal(configureClientTransport(transport,undefined),transport);await transport.send(result);assert.equal(seen[0],result);
 assert.throws(()=>configureClientTransport(transport,'typo'),/IFA_CLIENT_PROFILE/);
});
test('only tools/list schemas change, retaining annotations and count',()=>{
 const original={jsonrpc:'2.0',id:7,result:{tools:[{name:'test',annotations:{readOnlyHint:true},inputSchema:{$schema:'test',type:'object'},outputSchema:{$schema:'test',type:'object'}}]}};
 const projected=dshToolMessage(original);assert.equal(original.result.tools[0].inputSchema.$schema,'test');assert.equal(projected.result.tools.length,1);assert.equal(projected.result.tools[0].annotations.readOnlyHint,true);assert.equal(projected.result.tools[0].outputSchema.$schema,undefined);
});
test('DSH profile discovers every tool and the unchanged server still rejects invalid bounds and unknown fields',async t=>{
 const client=new Client({name:'dsh-compat-regression',version:'1.0.0'});t.after(()=>client.close());
 await client.connect(new StdioClientTransport({command:process.execPath,args:['server/index.mjs'],cwd:packageRoot,env:{...process.env,IFA_PHASE:'P2',IFA_CLIENT_PROFILE:'dsh'},stderr:'pipe'}));
 const {tools}=await client.listTools();assert.equal(tools.length,123);assert.ok(tools.every(tool=>!JSON.stringify(tool.inputSchema).includes('$ref')&&!tool.inputSchema.$schema));
 for(const args of [{models:[]},{models:[{deviceModel:'x',deviceType:99}]},{models:[{deviceModel:'x',deviceType:2}],unexpected:true}]){
  const result=await client.callTool({name:'ifa_device_models_resolve',arguments:args});assert.equal(result.isError,true);
 }
 const capabilities=(await client.callTool({name:'ifa_capabilities',arguments:{}})).structuredContent;assert.equal(capabilities.clientProfile,'dsh');assert.equal(capabilities.tools.length,123);
});
