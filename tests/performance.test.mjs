import test from 'node:test';
import assert from 'node:assert/strict';
import { mapReads } from '../server/parallel.mjs';
import { inputSchema } from '../server/schema.mjs';
import { loadApiRoot } from '../server/proto.mjs';
import { ALL_OPERATIONS } from '../server/operations.mjs';
import { Workflows } from '../server/workflows.mjs';

test('bounded reads overlap, preserve order and cap concurrent requests at four', async () => {
  let active = 0, peak = 0;
  const result = await mapReads([0,1,2,3,4,5,6], async value => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 8-value)); active--; return value;
  });
  assert.deepEqual(result, [0,1,2,3,4,5,6]); assert.equal(peak, 4);
  assert.deepEqual(await mapReads([], () => assert.fail()), []);
});

test('schema reuse stays isolated by Proto root and operation mode', async () => {
  const a = await loadApiRoot(), b = await loadApiRoot();
  const op = ALL_OPERATIONS.find(o => o.rpc === 'GetPlcs');
  const type = a.lookupService(op.service).methods[op.rpc].resolvedRequestType;
  const schema = inputSchema(type, op);
  assert.equal(inputSchema(type, { ...op }), schema);
  assert.notEqual(inputSchema(type, { ...op, mutating: true }), schema);
  assert.notEqual(inputSchema(b.lookupService(op.service).methods[op.rpc].resolvedRequestType, op), schema);
  assert.equal(schema.safeParse({ unexpected: 1 }).success, false);
});

test('parallel inspection retains each error and passes through cancellation', async () => {
  const flows = new Workflows({}), controller = new AbortController(), calls = [];
  flows.call = async (_service, method, _input, options) => {
    assert.equal(options.signal, controller.signal); calls.push(method);
    await new Promise(resolve => setTimeout(resolve, 3));
    assert.equal(calls.length, 4);
    return { transportOk: true, businessOk: method !== 'GetPlcs', code: method === 'GetPlcs' ? 10014 : 0 };
  };
  const value = await flows.inspect({}, { signal: controller.signal });
  assert.equal(value.businessOk, false); assert.equal(value.results.plcs.code, 10014);
  assert.deepEqual(Object.keys(value.results), ['summary', 'plcs', 'tree', 'logicDevices']);
});
