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
    parameters: {at: {type: 'string', required: true}, reason: {type: 'string', required: true}}},
];
