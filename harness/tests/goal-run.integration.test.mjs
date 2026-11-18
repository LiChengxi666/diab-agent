import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runGoal} from '../src/goal-service.mjs';

test('standalone goal reads a snapshot and calls a Skill tool in the scheduled Harness session', {timeout: 90000}, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'diab-goal-run-'));
  const {snapshot} = JSON.parse(await readFile(new URL(
    '../skill-source/skills/blood-glucose-management/runtime/tests/fixtures/source-app-golden.json', import.meta.url,
  ), 'utf8'));
  const collections = new Set();
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://ns.example');
    assert.notEqual(init.method, 'POST');
    const collection = url.pathname.split('/').at(-1).replace('.json', '');
    collections.add(collection);
    const payload = {
      entries: snapshot.entries, treatments: snapshot.treatments,
      profile: [snapshot.profile], devicestatus: [snapshot.deviceStatus],
    };
    return Response.json(payload[collection] ?? []);
  });
  const modelRequests = [];
  const model = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    modelRequests.push(body);
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    const frame = choice => res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{index: 0, ...choice}],
    }) + '\n\n');
    const readSkill = body.messages.some(message => message.role === 'tool');
    if (!readSkill) {
      frame({delta: {role: 'assistant', tool_calls: [{index: 0, id: 'read-skill', type: 'function',
        function: {name: 'read_glucose_skill', arguments: '{"path":"SKILL.md","limit":600}'}}]}, finish_reason: null});
      frame({delta: {}, finish_reason: 'tool_calls'});
    } else {
      frame({delta: {role: 'assistant', content: 'Fixture decision complete: observe only.'}, finish_reason: null});
      frame({delta: {}, finish_reason: 'stop'});
    }
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  t.after(async () => {
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  await once(model, 'listening');
  const state = {};
  const run = {id: 'scheduled-fixture', reason: 'periodic', startedAt: snapshot.entries.at(-1).date};
  await runGoal({
    config: {intervalMinutes: 45, objective: 'Observe fixture data',
      model: {baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', model: 'fixture', apiKey: 'fixture'},
      nightscout: {url: 'https://ns.example'}},
    directory, state, run, signal: AbortSignal.timeout(45000), save: async () => {}, observe: () => {},
  });
  assert.equal(run.text, 'Fixture decision complete: observe only.');
  assert.ok(run.sessionId);
  assert.equal(state.sessionId, run.sessionId);
  assert.deepEqual(run.simulationActions, []);
  assert.ok(collections.has('entries'));
  assert.ok(collections.has('treatments'));
  const advertised = modelRequests[0].tools.map(tool => tool.function.name);
  assert.ok(advertised.includes('read_glucose_skill'));
  assert.ok(advertised.includes('run_simulation'));
  assert.ok(!advertised.includes('aaps_bolus'));
  assert.ok(!advertised.includes('aaps_record_carbs'));
  const messages = modelRequests.at(-1).messages;
  assert.match(JSON.stringify(messages.find(message => message.role === 'user')), /snapshotId/);
  assert.match(JSON.stringify(messages.find(message => message.role === 'tool')), /blood-glucose-management/);
});
