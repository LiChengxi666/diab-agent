import assert from 'node:assert/strict';
import test from 'node:test';
import {computeTherapyCandidates} from '../src/goal-therapy-candidates.mjs';
import {treatmentFacts} from '../src/goal-decision-facts.mjs';
import {projectDeviceEvidence, projectOperation, renderDeviceGoal} from '../src/goal-device-policy.mjs';
import {createNativeHarnessActions, AapsRelayClient} from '../dist/goal-shared.mjs';

const mmolProfile = {
  status: 'available', units: 'mmol', diaHours: 5,
  values: {
    basal: {status: 'available', value: 0.3, unit: 'U/h'},
    sens: {status: 'available', value: 2.5, unit: 'mmol/U'},
    carbratio: {status: 'available', value: 15, unit: 'g/U'},
    target_low: {status: 'available', value: 5, unit: 'mmol'},
    target_high: {status: 'available', value: 5, unit: 'mmol'},
  },
};

const onlinePump = (overrides = {}) => ({
  status: 'succeeded', source: 'aaps_relay', connection: 'online',
  data: {
    bg: 205, iob: 0.4, cob: 0, pump_connected: true, loop_mode: 'disabled',
    safety_limits: {max_single_bolus: 5, min_bg_for_bolus: 70, max_iob_for_bolus: 3.0, bolus_cooldown_minutes: 5},
    ...overrides,
  },
});

test('computeTherapyCandidates offers multi-modal options for sustained hyperglycemia with mmol profile', () => {
  const now = Date.parse('2026-11-30T06:00:00Z');
  const result = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {
        current: {at: '2026-11-30T05:56:00Z', value: 208, ageMinutes: 4},
        rates: [{minutes: 5, rateMgdlPerMinute: 0.4}, {minutes: 15, rateMgdlPerMinute: 0.2}],
      },
    },
    pump: onlinePump({iob: 0.4}),
    trendReview: {forecast: {status: 'available', points: [{minutes: 30, projectedMgdl: {continues: 214, tapers: 211}}]}},
    previous: [],
  });
  assert.equal(result.status, 'available');
  assert.equal(result.regime, 'hyperglycemia_sustained');
  assert.equal(result.inputs.profileIsfMgdlPerU, 45);
  assert.equal(result.inputs.profileTargetMgdl, 90);
  const tools = new Set(result.candidates.map(c => c.tool));
  assert.ok(tools.has('aaps_bolus'));
  assert.ok(tools.has('aaps_extended_bolus'));
  assert.ok(tools.has('aaps_temp_basal_percent'));
  assert.ok(tools.has('aaps_temp_target'));
  const bolus = result.candidates.find(c => c.tool === 'aaps_bolus');
  assert.ok(bolus.parameters.insulinU >= 0.5 && bolus.parameters.insulinU <= 1.5);
  const basal = result.candidates.find(c => c.tool === 'aaps_temp_basal_percent');
  assert.ok(basal.parameters.percent >= 150);
});

test('computeTherapyCandidates suppresses bolus/extended when relay IOB hits cap, while keeping elevated basal', () => {
  const now = Date.parse('2026-11-30T06:00:00Z');
  const result = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T05:56:00Z', value: 215, ageMinutes: 4}, rates: [{minutes: 15, rateMgdlPerMinute: 0.5}]},
    },
    pump: onlinePump({iob: 3.4}),
    trendReview: null,
    previous: [],
  });
  const tools = new Set(result.candidates.map(c => c.tool));
  assert.equal(tools.has('aaps_bolus'), false);
  assert.equal(tools.has('aaps_extended_bolus'), false);
  assert.equal(tools.has('aaps_temp_basal_percent'), true);
});

test('computeTherapyCandidates uses graded reduction for moderate drop and reversal cleanup for opposing agent actions', () => {
  const now = Date.parse('2026-11-30T06:00:00Z');
  const moderate = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T05:56:00Z', value: 102, ageMinutes: 4}, rates: [{minutes: 15, rateMgdlPerMinute: -0.9}]},
    },
    pump: onlinePump({bg: 102, iob: 0.8}),
    trendReview: {forecast: {status: 'available', points: [{minutes: 30, projectedMgdl: {continues: 75, tapers: 84}}]}},
    previous: [],
  });
  assert.equal(moderate.regime, 'gentle_fall_toward_low');
  const reduced = moderate.candidates.find(c => c.tool === 'aaps_temp_basal_percent');
  assert.equal(reduced.parameters.percent, 50);

  // Active agent 0% basal while BG rebounded & rising -> propose cancel_temp_basal
  const rebound = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T05:56:00Z', value: 138, ageMinutes: 4}, rates: [{minutes: 5, rateMgdlPerMinute: 0.8}]},
    },
    pump: onlinePump({bg: 138, iob: 0.2}),
    trendReview: null,
    previous: [{
      action: 'aaps_temp_basal_percent', status: 'succeeded', operationId: 'cmd_low',
      submittedAt: '2026-11-30T05:40:00Z', requestedParameters: {percent: 0, durationMinutes: 60},
    }],
  });
  assert.ok(rebound.candidates.some(c => c.tool === 'aaps_cancel_temp_basal'));
});

test('treatmentFacts preserves recordedInsulinU and recordedCarbsG even when carb-only Meal Bolus rows lack insulin', () => {
  const result = treatmentFacts({
    asOf: '2026-11-30T06:15:00Z',
    treatments: [
      {_id: 'm1', eventType: 'Meal Bolus', created_at: '2026-11-30T04:37:00Z', carbs: 65},
      {_id: 'm2', eventType: 'Meal Bolus', created_at: '2026-11-30T04:44:00Z', insulin: 4.2},
      {_id: 'm3', eventType: 'Meal Bolus', created_at: '2026-11-30T06:10:00Z', carbs: 50},
      {_id: 'm4', eventType: 'Meal Bolus', created_at: '2026-11-30T06:12:00Z', insulin: 1.2},
    ],
  });
  const meal = result.last4Hours.byEventType.find(r => r.eventType === 'Meal Bolus');
  assert.equal(meal.recordCount, 4);
  assert.equal(meal.insulinRecordCount, 2);
  assert.equal(meal.missingInsulinCount, 2);
  assert.equal(meal.insulinU, null);
  assert.equal(meal.recordedInsulinU, 5.4);
  assert.equal(meal.carbRecordCount, 2);
  assert.equal(meal.recordedCarbsG, 115);
});

test('new action tools encode EXTENDED, EXTENDED CANCEL, TEMPTARGET, absolute 0 basal, and enforce safety preflight', async () => {
  const now = new Date('2026-11-30T06:00:00Z');
  const sent = [];
  const baseUrl = 'https://relay.example/aapsserver';
  const deviceId = 'fixture-device';
  let statusPayload = {
    source: 'aaps_relay', device_id: deviceId, offline: false, pump_connected: true,
    last_seen: now.toISOString(), bg: 195, iob: 0.6,
    safety_limits: {max_single_bolus: 5, min_bg_for_bolus: 70, max_iob_for_bolus: 3.0},
  };
  const http = {
    async get(url) {
      if (url.endsWith('/status')) return {status: 200, data: {status: 'ok', data: statusPayload}};
      if (url.endsWith('/capabilities')) throw {response: {status: 404, data: {}}};
      return {status: 200, data: {status: 'ok', data: {device_id: deviceId, logs: []}}};
    },
    async post(_url, body) {
      sent.push(body.cmd);
      return {status: 201, data: {status: 'ok', data: {command_id: 'cmd_' + sent.length, cmd: body.cmd, status: 'approved'}}};
    },
  };
  const client = new AapsRelayClient({baseUrl, deviceId, aiKey: 'fixture'}, http);
  const actions = createNativeHarnessActions('test-session', {provider: async () => client, now: () => now, blockBolusOnUnresolvedAction: false});

  // 1. Extended bolus
  const p1 = await actions.prepare('prepare_extended_bolus', {insulinU: 0.6, durationMinutes: 90});
  assert.equal(p1.status, 'requires_user_confirmation');
  await actions.confirm(p1.approval.confirmationId, true);

  // 2. Cancel extended bolus
  const p2 = await actions.prepare('prepare_cancel_extended_bolus', {});
  assert.equal(p2.status, 'requires_user_confirmation');
  await actions.confirm(p2.approval.confirmationId, true);

  // 3. Temp target
  const p3 = await actions.prepare('prepare_temp_target', {preset: 'meal'});
  assert.equal(p3.status, 'requires_user_confirmation');
  await actions.confirm(p3.approval.confirmationId, true);

  // 4. Absolute 0 U/h basal cleanly routes to BASAL 0 30 (no integer ambiguity error!)
  const p4 = await actions.prepare('prepare_temp_basal_absolute', {rateUph: 0, durationMinutes: 30});
  assert.equal(p4.status, 'requires_user_confirmation');
  await actions.confirm(p4.approval.confirmationId, true);

  assert.deepEqual(sent, ['EXTENDED 0.6 90', 'EXTENDED CANCEL', 'TEMPTARGET MEAL', 'BASAL 0 30']);

  // 5. Preflight blocks bolus/extended when BG < 70 or IOB >= 3.0
  statusPayload = {...statusPayload, bg: 65};
  const blockedLow = await actions.prepare('prepare_bolus', {insulinU: 0.3});
  assert.equal(blockedLow.status, 'needs_information');
  assert.match(blockedLow.text, /低于安全下限/);

  statusPayload = {...statusPayload, bg: 195, iob: 3.2};
  const blockedIob = await actions.prepare('prepare_extended_bolus', {insulinU: 0.5, durationMinutes: 60});
  assert.equal(blockedIob.status, 'needs_information');
  assert.match(blockedIob.text, /IOB.*超过安全上限/);

  actions.close();
});

test('renderDeviceGoal preserves fallback reason and primary controller instructions', () => {
  const pump = projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data: {
    offline: false, pump_connected: true, bg: 190, iob: 0.5,
    safety_limits: {max_single_bolus: 5, min_bg_for_bolus: 70, max_iob_for_bolus: 3.0},
  }});
  assert.equal(pump.data.safety_limits.max_iob_for_bolus, 3.0);
  const prompt = renderDeviceGoal({
    evidence: {pump, aapsHistory: {source: 'nightscout', data: {fallbackReason: 'relay_history_empty'}}},
    now: new Date('2026-11-30T06:00:00Z'), reason: 'periodic',
    objective: 'fixture', intervalMinutes: 5, mayWrite: true, previous: [],
  });
  assert.match(prompt, /主控模式（Primary Controller）/);
  assert.match(prompt, /compute_therapy_candidates/);
  assert.match(prompt, /aaps_extended_bolus/);
  assert.match(prompt, /aaps_temp_target/);
  const {evidence} = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"evidence":')));
  assert.equal(evidence.configuredDevice.history.status, 'unavailable');
  assert.equal(evidence.configuredDevice.history.reason, 'relay_history_empty');
});

test('computeTherapyCandidates avoids overlapping an active in-flight temp basal and uses auditAt timing', () => {
  // Mirror live incident: BASAL 180 30 executed via auditAt 07:00:09Z -> at 07:18:00Z ~12 min remain
  const now = Date.parse('2026-11-30T07:18:00Z');
  const activeHigh = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T07:14:23Z', value: 190, ageMinutes: 3.6}, rates: [{minutes: 15, rateMgdlPerMinute: 1.0}]},
    },
    pump: onlinePump({bg: 190, iob: 2.75}),
    trendReview: null,
    previous: [{
      action: 'aaps_temp_basal_percent', status: 'succeeded', operationId: 'cmd_180',
      submittedAt: '2026-11-30T06:58:36Z',
      commandEvidence: {auditAt: '2026-11-30T07:00:09Z'},
      requestedParameters: {percent: 180, durationMinutes: 30},
    }],
  });
  assert.equal(activeHigh.candidates.some(c => c.tool === 'aaps_temp_basal_percent'), false);
  assert.ok(activeHigh.activeAgentActions.tempBasal.remainingMinutes > 11);

  // If severe hypo hits while a high temp basal is in-flight, propose cancel_temp_basal instead of overwriting directly
  const urgentDrop = computeTherapyCandidates({
    now,
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T07:14:23Z', value: 78, ageMinutes: 3.6}, rates: [{minutes: 15, rateMgdlPerMinute: -1.8}]},
    },
    pump: onlinePump({bg: 78, iob: 2.0}),
    trendReview: null,
    previous: [{
      action: 'aaps_temp_basal_percent', status: 'succeeded', operationId: 'cmd_180',
      submittedAt: '2026-11-30T06:58:36Z',
      commandEvidence: {auditAt: '2026-11-30T07:00:09Z'},
      requestedParameters: {percent: 180, durationMinutes: 30},
    }],
  });
  assert.equal(urgentDrop.candidates.some(c => c.tool === 'aaps_cancel_temp_basal'), true);
  assert.equal(urgentDrop.candidates.some(c => c.tool === 'aaps_temp_basal_percent'), false);

  // Once the 180% temp basal expires (07:30:09Z -> at 07:31:00Z), new temp basal is allowed again
  const afterExpiry = computeTherapyCandidates({
    now: Date.parse('2026-11-30T07:31:00Z'),
    decisionFacts: {
      profile: mmolProfile,
      cgm: {current: {at: '2026-11-30T07:28:00Z', value: 192, ageMinutes: 3}, rates: [{minutes: 15, rateMgdlPerMinute: 0.6}]},
    },
    pump: onlinePump({bg: 192, iob: 2.5}),
    trendReview: null,
    previous: [{
      action: 'aaps_temp_basal_percent', status: 'succeeded', operationId: 'cmd_180',
      submittedAt: '2026-11-30T06:58:36Z',
      commandEvidence: {auditAt: '2026-11-30T07:00:09Z'},
      requestedParameters: {percent: 180, durationMinutes: 30},
    }],
  });
  assert.equal(afterExpiry.candidates.some(c => c.tool === 'aaps_temp_basal_percent'), true);
});

test('AapsRelayClient distinguishes TTL-expired commands (v1 audit & v2 canonical) and preserves expiresAt', async () => {
  const baseUrl = 'https://relay.example.test';
  const deviceId = 'dev-ttl';
  const reqId = '11111111-1111-4111-8111-111111111111';
  const http = {
    async get(url) {
      if (url.endsWith('/capabilities')) {
        return {status: 200, data: {status: 'ok', data: {protocol_version: 2}}};
      }
      if (url.includes('/audit')) {
        return {
          status: 200,
          data: {
            status: 'ok',
            data: {
              device_id: deviceId,
              logs: [{
                log_id: 'log_exp1', command_id: 'cmd_exp1', action: 'failed',
                detail: 'expired: 指令超过 10 分钟 未被设备拉取，已自动过期作废 (TTL=600s)',
                timestamp: '2026-12-01T08:02:57Z',
              }],
            },
          },
        };
      }
      if (url.includes('/commands/cmd_exp_v2')) {
        return {
          status: 200,
          data: {
            status: 'ok',
            data: {
              command_id: 'cmd_exp_v2', device_id: deviceId, client_request_id: reqId,
              cmd: 'BASAL 150 30', status: 'expired',
              result: 'expired: TTL=600s', created_at: '2026-12-01T07:50:00Z', executed_at: null,
            },
          },
        };
      }
      throw new Error('Unexpected GET ' + url);
    },
    async post() {
      return {
        status: 201,
        data: {
          status: 'ok',
          data: {
            command_id: 'cmd_ttl_1', cmd: 'BOLUS 0.3', status: 'approved',
            created_at: '2026-12-01T08:00:00Z', expires_at: '2026-12-01T08:10:00Z',
          },
        },
      };
    },
  };
  const client = new AapsRelayClient({baseUrl, deviceId, aiKey: 'fixture'}, http);

  // 1. Submit preserves expiresAt
  const submitted = await client.invoke({name: 'aaps_bolus', arguments: {insulinU: 0.3}});
  assert.equal(submitted.status, 'pending');
  assert.equal(submitted.data.expiresAt, '2026-12-01T08:10:00Z');

  // 2. V1 audit expired log -> errorCode='expired', data.expired=true
  const v1 = await client.invoke({name: 'aaps_get_operation_status', arguments: {operationId: 'cmd_exp1'}});
  assert.equal(v1.status, 'failed');
  assert.equal(v1.errorCode, 'expired');
  assert.equal(v1.data.expired, true);
  assert.match(v1.summary, /自动过期作废/);
  const projected = projectOperation(v1);
  assert.equal(projected.reason, 'command_expired_unfetched');
  assert.equal(projected.expired, true);
  assert.equal(projected.commandEvidence.expired, true);

  // 3. V2 canonical status='expired' (executed_at=null) -> errorCode='expired', not invalid_response
  const v2 = await client.invoke({
    name: 'aaps_get_operation_status',
    arguments: {
      operationId: 'cmd_exp_v2',
      recoveryProtocolVersion: 2,
      clientRequestId: reqId,
      expectedCommand: 'BASAL 150 30',
    },
  });
  assert.equal(v2.status, 'failed');
  assert.equal(v2.errorCode, 'expired');
  assert.equal(v2.data.expired, true);
});

test('computeTherapyCandidates ignores TTL-lapsed accepted commands and pauses writes on consecutive expired commands with self-healing backoff', () => {
  const now = Date.parse('2026-12-01T08:15:00Z');
  const highFacts = {
    profile: mmolProfile,
    cgm: {current: {at: '2026-12-01T08:12:00Z', value: 190, ageMinutes: 3}, rates: [{minutes: 15, rateMgdlPerMinute: 0.8}]},
  };

  // 1. Accepted command whose expiresAt already passed does NOT occupy activeAgentActions.tempBasal
  const afterAcceptedTtl = computeTherapyCandidates({
    now, decisionFacts: highFacts, pump: onlinePump({bg: 190, iob: 0.5}), trendReview: null,
    previous: [{
      action: 'aaps_temp_basal_percent', status: 'accepted', operationId: 'cmd_old_acc',
      submittedAt: '2026-12-01T08:00:00Z',
      commandEvidence: {expiresAt: '2026-12-01T08:10:00Z'},
      requestedParameters: {percent: 150, durationMinutes: 30},
    }],
  });
  assert.equal(afterAcceptedTtl.activeAgentActions.tempBasal, null);
  assert.equal(afterAcceptedTtl.deviceReadyForWrite, true);
  assert.equal(afterAcceptedTtl.candidates.some(c => c.tool === 'aaps_temp_basal_percent'), true);

  // 2. Two consecutive recent expired commands -> pause writes (stale poll channel)
  const twoExpired = computeTherapyCandidates({
    now, decisionFacts: highFacts, pump: onlinePump({bg: 190, iob: 0.5}), trendReview: null,
    previous: [
      {
        action: 'aaps_bolus', status: 'failed', operationId: 'cmd_e1',
        reason: 'command_expired_unfetched', expired: true,
        submittedAt: '2026-12-01T07:45:00Z',
        commandEvidence: {auditAt: '2026-12-01T07:56:00Z', expired: true},
      },
      {
        action: 'aaps_temp_basal_percent', status: 'failed', operationId: 'cmd_e2',
        reason: 'command_expired_unfetched', expired: true,
        submittedAt: '2026-12-01T07:55:00Z',
        commandEvidence: {auditAt: '2026-12-01T08:06:00Z', expired: true},
      },
    ],
  });
  assert.equal(twoExpired.pollChannelStatus.stale, true);
  assert.equal(twoExpired.pollChannelStatus.consecutiveExpiredCount, 2);
  assert.equal(twoExpired.deviceReadyForWrite, false);
  assert.deepEqual(twoExpired.candidates, []);

  // 3. After 20-minute backoff (08:27Z), self-healing allows a fresh attempt
  const afterBackoff = computeTherapyCandidates({
    now: Date.parse('2026-12-01T08:27:00Z'),
    decisionFacts: highFacts, pump: onlinePump({bg: 190, iob: 0.5}), trendReview: null,
    previous: [
      {
        action: 'aaps_bolus', status: 'failed', operationId: 'cmd_e1',
        reason: 'command_expired_unfetched', expired: true,
        submittedAt: '2026-12-01T07:45:00Z',
        commandEvidence: {auditAt: '2026-12-01T07:56:00Z', expired: true},
      },
      {
        action: 'aaps_temp_basal_percent', status: 'failed', operationId: 'cmd_e2',
        reason: 'command_expired_unfetched', expired: true,
        submittedAt: '2026-12-01T07:55:00Z',
        commandEvidence: {auditAt: '2026-12-01T08:06:00Z', expired: true},
      },
    ],
  });
  assert.equal(afterBackoff.pollChannelStatus.stale, false);
  assert.equal(afterBackoff.pollChannelStatus.reason, 'backoff_elapsed_probe_allowed');
  assert.equal(afterBackoff.deviceReadyForWrite, true);
  assert.ok(afterBackoff.candidates.length > 0);

  // 4. Explicit relay command_channel_online=false immediately pauses writes
  const relayOfflineChannel = computeTherapyCandidates({
    now, decisionFacts: highFacts,
    pump: onlinePump({bg: 190, iob: 0.5, command_channel_online: false, last_poll_at: '2026-12-01T07:00:00Z'}),
    trendReview: null, previous: [],
  });
  assert.equal(relayOfflineChannel.pollChannelStatus.stale, true);
  assert.equal(relayOfflineChannel.pollChannelStatus.reason, 'relay_reported_command_channel_offline');
  assert.equal(relayOfflineChannel.deviceReadyForWrite, false);
  assert.deepEqual(relayOfflineChannel.candidates, []);
});
