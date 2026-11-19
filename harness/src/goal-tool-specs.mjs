import {createRuntimeTools} from './runtime-tools.mjs';

const runtimeSpecs = createRuntimeTools({}, 'schema-only');
const actionNames = ['record_carbs', 'bolus', 'temp_basal_absolute', 'temp_basal_percent', 'cancel_temp_basal', 'get_operation_status'];
const actions = new Set(actionNames.map(name => 'aaps_' + name));
export const isGoalAction = name => actions.has(name);
const exactParameters = {
  carbsG: 'Exact grams supported by the current record or patient protocol.',
  insulinU: 'Exact units supported by a current validated calculation or patient protocol.',
};
export const goalToolSpecs = [
  ...runtimeSpecs.filter(spec => !spec.name.startsWith('prepare_') && spec.name !== 'aaps_get_operation_status'),
  ...runtimeSpecs.filter(spec => spec.name.startsWith('prepare_')).map(spec => ({
    name: spec.name.replace(/^prepare_/, 'aaps_'),
    description: 'Submit this exact operation to the configured AAPS device through its server. Only use supported values backed by current evidence. A server receipt does not prove execution. Do not repeat a submission with uncertain outcome.',
    parameters: Object.fromEntries(Object.entries(spec.parameters).map(([key, param]) =>
      [key, exactParameters[key] ? {...param, description: exactParameters[key]} : param])),
  })),
  {name: 'aaps_get_operation_status', description: 'Read the original operation receipt from the device server. Never resend a command.',
    parameters: {operationId: {type: 'string', required: true}}},
  {name: 'schedule_goal_wake', description: 'Schedule an additional check 15 minutes to 7 days ahead, independent of regular scheduling.',
    parameters: {afterMinutes: {type: 'number', description: 'Preferred: relative delay, 15 to 10080 minutes.'},
      at: {type: 'string', description: 'Alternative ISO time with timezone; supply exactly one of at or afterMinutes.'}, reason: {type: 'string', required: true}}},
  {name: 'check_goal_conditions', description: 'Optionally check conditional follow-up plans for conflicting ranges and expiry. Read-only, no memory storage and no device command. Lower priority number wins when ranges overlap. Glucose is mg/dL; rate is mg/dL/min.',
    parameters: {
      expiresAt: {type: 'string', required: true}, changeReason: {type: 'string', required: true},
      conditions: {type: 'array', required: true, items: {type: 'object', additionalProperties: false, properties: {
        glucoseMin: {type: 'number'}, glucoseMax: {type: 'number'}, rateMin: {type: 'number'}, rateMax: {type: 'number'},
        priority: {type: 'integer', required: true}, response: {type: 'string', required: true},
      }}},
    }},
];
