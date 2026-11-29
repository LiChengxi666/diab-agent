import test from 'node:test';
import assert from 'node:assert/strict';
import {treatmentFacts} from '../src/goal-decision-facts.mjs';
import {projectDeviceEvidence, projectOperation, priorOperation} from '../src/goal-device-policy.mjs';
import {goalTrendReview} from '../src/goal-trend-review.mjs';
import {schedulerFacts, takeDue} from '../src/goal-service.mjs';
import {simulationInputEvidence} from '../src/runtime-tools.mjs';
import {AapsRelayClient} from '../dist/goal-shared.mjs';

const asOf = '2026-01-01T12:30:00Z';
const meal = {_id: 'meal', eventType: 'Meal Bolus', created_at: '2026-01-01T10:14:00Z', insulin: 7};
const corrections = Array.from({length: 13}, (_, i) => ({_id: `c${i}`, eventType: 'Correction Bolus',
  date: Date.parse(meal.created_at) + (i + 1) * 300000, insulin: 0.2}));

test('correction count/sum excludes calculators and deduplicates stable identities', () => {
  const result = treatmentFacts({asOf, treatments: [meal, ...corrections, corrections[0],
    {...corrections[0], _id: 'wizard', eventType: 'Bolus Wizard', insulin: 99}]});
  const types = result.sinceLatestMealBolus.byEventType;
  assert.equal(types.find(row => row.eventType === 'Correction Bolus').recordCount, 13);
  assert.equal(types.find(row => row.eventType === 'Correction Bolus').insulinU, 2.6);
  assert.equal(types.find(row => row.eventType === 'Meal Bolus').insulinU, 7);
  assert.equal(types.find(row => row.eventType === 'Bolus Wizard').insulinU, null);
});

test('conflicting IDs, invalid doses and unavailable collections do not fabricate totals', () => {
  const result = treatmentFacts({asOf, treatments: [corrections[0], {...corrections[0], insulin: 7},
    {...corrections[1], insulin: null}, {...corrections[2], date: NaN}]});
  assert.equal(result.conflictingIdsExcluded, 1);
  assert.equal(result.invalidTimeRows, 1);
  const correction = result.last4Hours.byEventType.find(row => row.eventType === 'Correction Bolus');
  assert.equal(correction.recordCount, 1);
  assert.equal(correction.insulinRecordCount, 0);
  assert.equal(correction.insulinU, null);
  assert.equal(treatmentFacts({asOf, treatments: [], unavailableCollections: ['treatments']}).status, 'unavailable');
});

test('temporary basal derives the full two-hour nominal interval without asserting actual delivery', () => {
  const result = treatmentFacts({asOf, treatments: [
    {_id: 'old', eventType: 'Temp Basal', created_at: '2026-01-01T11:25:00Z', absolute: 0, duration: 120},
    {_id: 'new', eventType: 'Temp Basal', created_at: '2026-01-01T11:58:43.775Z', absolute: 0, duration: 120}]});
  assert.equal(result.tempBasals[1].nominalEndAt, '2026-01-01T13:58:43.775Z');
  assert.equal(result.tempBasals[1].minutesUntilNominalEnd, 88.73);
  assert.equal(result.tempBasals[1].absoluteUph, 0);
  assert.equal(result.tempBasals[1].currentDeliveryVerified, false);
  assert.equal(result.tempBasals[0].subsequentTempBasalAt, result.tempBasals[1].startAt);
});

test('receipt preserves original command timestamps without query-time renewal or leaking fields', () => {
  const receipt = projectOperation({status: 'succeeded', operationId: 'fixture', data: {
    cmd: 'BASAL 0 60', executed_at: '2026-01-01T09:28:00Z', secret: 'must-not-leak'}});
  assert.equal(receipt.commandEvidence.executed_at, '2026-01-01T09:28:00Z');
  assert.equal(receipt.commandEvidence.secret, undefined);
  assert.equal(receipt.commandEvidence.currentDeliveryVerified, false);
  const previous = priorOperation({operationId: 'fixture', status: 'succeeded',
    lastCheckedAt: asOf, requestedParameters: {percent: 0, durationMinutes: 60, secret: 'no'}});
  assert.equal(previous.submittedAt, null);
  assert.deepEqual(previous.requestedParameters, {percent: 0, durationMinutes: 60});
});

test('fresh contact does not fabricate sampling times or erase signed IOB', () => {
  const data = projectDeviceEvidence('aaps_read_pump_status', {status: 'succeeded', data: {
    last_seen: asOf, timestamp: asOf, bg: 110, iob: -0.2, source_timestamps: {bg: '2026-01-01T12:10:00Z'},
  }}, Date.parse(asOf));
  assert.equal(data.heartbeatFreshness, 'recent');
  assert.equal(data.fieldFreshness.bg, 'stale');
  assert.equal(data.fieldFreshness.iob, 'unknown');
  assert.equal(data.data.iob, -0.2);
  assert.equal(data.sourceTimestamps.iob, undefined);
});

test('future forecasts remain pending and branches sharing a measurement are identified', () => {
  const anchor = Date.parse('2026-01-01T12:00:00Z');
  const entries = [-15, -10, -5, 0].map(m => ({date: anchor + m * 60000, sgv: 120 + m}));
  const initial = goalTrendReview({asOf: new Date(anchor).toISOString(), entries}, []);
  const prior = {id: 'forecast', status: 'completed', trendForecast: initial.forecast};
  const early = goalTrendReview({asOf: new Date(anchor + 300000).toISOString(), entries}, [prior]);
  assert.equal(early.checks.length, 0);
  assert.equal(early.pending.length, 3);
  const mature = goalTrendReview({asOf: new Date(anchor + 900000).toISOString(),
    entries: [...entries, {date: anchor + 900000, sgv: 100}]}, [prior]);
  assert.equal(mature.checks.length, 1);
  assert.equal(mature.checks[0].minutes, 15);
  assert.equal(mature.checks[0].observationId, mature.checks[0].observedAt);
  assert.equal(mature.checks[0].errorsMgdl.continues, -35);
});

test('scheduler exposes consumed extra wake and the actual next periodic cycle', () => {
  const now = Date.parse(asOf);
  const state = {nextPeriodicAt: now, extraWake: {at: now + 45000, reason: 'fixture'}};
  const run = takeDue(state, now, 300000);
  assert.equal(run.mergedWake.at, now + 45000);
  const facts = schedulerFacts(state);
  assert.equal(facts.extraWake, null);
  assert.equal(facts.nextWakeAt, '2026-01-01T12:35:00.000Z');
});

test('simulation provenance preserves missing values and marks suggested rate separately', () => {
  const missing = simulationInputEvidence({asOf});
  assert.equal(missing.iobU, null);
  assert.equal(missing.relayStatusIncluded, false);
  const populated = simulationInputEvidence({asOf, deviceStatus: {openaps: {iob: {iob: -0.4}, suggested: {COB: 0, rate: 0}}}});
  assert.equal(populated.iobU, -0.4);
  assert.equal(populated.cobG, 0);
  assert.equal(populated.suggestedRateUph, 0);
});

test('legacy audit adapter retains original audit time without inventing execution time', async () => {
  const client = new AapsRelayClient({baseUrl: 'https://fixture.invalid', deviceId: 'fixture', aiKey: 'fixture', mode: 'write'}, {
    async get() { return {status: 200, data: {status: 'ok', data: {device_id: 'fixture', logs: [{
      command_id: 'cmd_fixture', device_id: 'fixture', action: 'executed',
      timestamp: '2026-01-01T09:28:03Z', detail: 'fixture receipt',
    }]}}}; },
    async post() { throw Error('No commands allowed'); },
  });
  const receipt = await client.invoke({id: 'fixture', name: 'aaps_get_operation_status', arguments: {operationId: 'cmd_fixture'}});
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.data.auditAt, '2026-01-01T09:28:03Z');
  assert.equal(receipt.data.executed_at, undefined);
  assert.equal(projectOperation(receipt).commandEvidence.auditAt, receipt.data.auditAt);
});
