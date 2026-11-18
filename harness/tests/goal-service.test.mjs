import assert from 'node:assert/strict';
import test from 'node:test';
import {takeDue, scopedRelayRequest, validateConfig} from '../src/goal-service.mjs';
import {DEFAULT_DEVICE_OBJECTIVE, projectDeviceEvidence, projectOperation, renderDeviceGoal, upgradeDecisionSession} from '../src/goal-device-policy.mjs';
import {goalToolSpecs, isGoalAction} from '../src/goal-tool-specs.mjs';

const baseUrl = 'https://relay.example/simulation';
const deviceId = 'fixture-virtual-device';
const relay = {baseUrl, deviceId, aiKey: 'fixture'};
const device = baseUrl + '/api/v1/device/' + deviceId;

test('late wake skips missed slots and combines simultaneous extra checks', () => {
  const state = {nextPeriodicAt: 1000, extraWake: {at: 1250}};
  assert.equal(takeDue(state, 999, 100), null);
  assert.deepEqual(takeDue(state, 1260, 100), {reason: 'periodic', scheduledAt: 1000});
  assert.equal(state.nextPeriodicAt, 1300);
  assert.equal(state.extraWake, undefined);
  assert.equal(takeDue(state, 1260, 100), null);
  state.extraWake = {at: 1270};
  assert.equal(takeDue(state, 1270, 100).reason, 'extra');
  assert.equal(state.nextPeriodicAt, 1300);
});

test('models see ordinary AAPS commands, source separation and acceptance rather than execution', () => {
  const pump = projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data: {
    device_id: deviceId, name: 'virtual simulation device', transport: baseUrl, bg: 111, iob: 0,
  }});
  const history = projectDeviceEvidence('aaps_read_history', {status: 'succeeded', data: {source: 'aaps_relay',
    treatments: [{command_id: 'cmd_test', carbs: 1, status: 'success', reason: 'simulation supplied receipt'}]}});
  const receipt = projectOperation({status: 'succeeded', operationId: 'cmd_test',
    summary: 'Software simulation receipt'});
  assert.deepEqual(receipt, {status: 'accepted', operationId: 'cmd_test', executionVerified: false});
  assert.equal(projectOperation({status: 'unknown', operationId: 'cmd_other'}).status, 'unknown');
  const prompt = renderDeviceGoal({evidence: {pump, aapsHistory: history}, now: new Date(0), reason: 'periodic',
    objective: DEFAULT_DEVICE_OBJECTIVE, intervalMinutes: 5, mayWrite: true, previous: [receipt]});
  assert.doesNotMatch(prompt, /仿真记录|仿真模式|隔离|\/simulation|virtual/);
  assert.match(prompt, /aaps_record_carbs/);
  assert.match(prompt, /身份与数据源是否对应时/);
  assert.match(prompt, /接收回执只证明服务器收到请求/);
  const actions = goalToolSpecs.filter(tool => isGoalAction(tool.name));
  assert.equal(actions.length, 6);
  assert.doesNotMatch(JSON.stringify(actions), /isolation|simulat|virtual/);
});

test('session transition preserves previous run records and schedule without sending old context', () => {
  const state = {sessionId: 'old-session', nextPeriodicAt: 300000, runs: [{sessionId: 'old-session'}]};
  assert.equal(upgradeDecisionSession(state), true);
  assert.equal(state.sessionId, undefined);
  assert.equal(state.runs[0].sessionId, 'old-session');
  assert.equal(state.nextPeriodicAt, 300000);
  state.sessionId = 'new-session';
  assert.equal(upgradeDecisionSession(state), false);
  assert.equal(state.sessionId, 'new-session');
});

test('server scope rejects main relay, other devices, credential changes and unowned writes', async () => {
  const config = {intervalMinutes: 5, objective: 'test', nightscout: {url: 'https://example.invalid'}, relay};
  const allowFixture = target => target.baseUrl === baseUrl && target.deviceId === deviceId;
  assert.throws(() => validateConfig(config), /Unapproved simulator binding/);
  assert.doesNotThrow(() => validateConfig(config, false, allowFixture));
  assert.throws(() => validateConfig({...config, relay: {...relay, baseUrl: baseUrl.replace('/simulation', '')}}, false, allowFixture));
  const seen = [];
  const controller = new AbortController();
  const request = scopedRelayRequest('run', relay, controller.signal, () => {}, async (url, opts) => {
    seen.push(String(url));
    assert.equal(opts.redirect, 'error');
    return new Response('{}');
  });
  const headers = JSON.stringify({'X-AI-Key': 'fixture'});
  await request('run', 'GET', device + '/status', headers);
  await assert.rejects(request('run', 'GET', device.replace('/simulation', '') + '/status', headers));
  await assert.rejects(request('run', 'GET', device.replace(deviceId, 'some-other-device') + '/status', headers));
  await assert.rejects(request('run', 'GET', device + '/status', '{}'));
  await assert.rejects(request('run', 'POST', device + '/commands', headers, '{}'));
  controller.abort();
  await assert.rejects(request('run', 'GET', device + '/status', headers));
  assert.deepEqual(seen, [device + '/status']);
});
