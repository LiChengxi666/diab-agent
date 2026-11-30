import AsyncStorage from '@react-native-async-storage/async-storage';
import {AapsRelayClient, normalizeAapsRelayBaseUrl, type AapsRelayConfig, type RelayHttp} from './aapsRelayClient';
import {createNativeHarnessActions} from './nativeHarnessActions';
import {goalNative} from './goalNative';
import type {AapsToolProvider, AapsProviderResult} from './aapsTools';

export interface GoalSimulationRecord {
  tool: string;
  parameters: Record<string, unknown>;
  destination: string;
  receipt: AapsProviderResult;
}
export function simulationTransport(runId: string, config: AapsRelayConfig): RelayHttp {
  const baseUrl = normalizeAapsRelayBaseUrl(config.baseUrl);
  async function request<T>(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: Record<string, unknown>, params?: Record<string, unknown>) {
    if (!url.startsWith(`${baseUrl}/api/v1/`)) throw new Error('自动操作仅允许发往本轮配置的后台中转站');
    const query = params ? Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&') : '';
    const response = await goalNative().simulationRequest(runId, method, `${url}${query ? `?${query}` : ''}`,
      JSON.stringify(headers), body ? JSON.stringify(body) : '');
    let data: unknown;
    try {data = JSON.parse(response.body);} catch {data = {unparseable: true};}
    if (response.status < 200 || response.status >= 300) {
      throw Object.assign(new Error(`仿真中转站 HTTP ${response.status}`), {response: {status: response.status, data}});
    }
    return {status: response.status, data: data as T};
  }
  return {get: (url, options) => request('GET', url, options.headers, undefined, options.params),
    post: (url, body, options) => request('POST', url, options.headers, body)};
}

export function createGoalSimulationActions(sessionId: string, runId: string,
  config: AapsRelayConfig, readProvider: () => Promise<AapsToolProvider>, assertActive: () => Promise<void>) {
  const baseUrl = normalizeAapsRelayBaseUrl(config.baseUrl);
  const relay = new AapsRelayClient(config, simulationTransport(runId, config));
  // Reads, preflight, writes and receipts share this goal's dedicated device identity.
  const provider: AapsToolProvider = {
    identity: relay.identity, deviceId: relay.deviceId,
    prepareSubmission: async () => {await assertActive(); return relay.prepareSubmission();},
    recoverSubmission: (id, call) => relay.recoverSubmission(id, call),
    finalizeSubmission: (id, call) => relay.finalizeSubmission(id, call),
    async invoke(call) {
      await assertActive();
      if (call.name.startsWith('aaps_read_')) return (await readProvider()).invoke(call);
      return relay.invoke({...call, arguments: {...call.arguments,
        ...(call.name === 'aaps_get_operation_status' ? {} : {reason: `Agent 持续目标仿真：${String(call.arguments.reason ?? call.name)}`})}});
    },
  };
  const actions = createNativeHarnessActions(sessionId, {provider: async () => provider, journal: AsyncStorage,
    blockBolusOnUnresolvedAction: false});
  let closed = false;
  const executions = new Map<string, {signature: string; result: Promise<GoalSimulationRecord>}>();
  return {
    context: actions.context,
    async invoke(tool: string, parameters: Record<string, unknown>, callId: string): Promise<GoalSimulationRecord> {
      if (tool === 'simulation_get_operation_status') {
        if (typeof parameters.operationId !== 'string' || !parameters.operationId) throw new Error('需要原仿真操作 ID');
        await assertActive();
        return {tool, parameters, destination: baseUrl, receipt: await actions.reconcile(parameters.operationId)};
      }
      if (!/^simulation_(record_carbs|bolus|extended_bolus|cancel_extended_bolus|temp_basal_absolute|temp_basal_percent|cancel_temp_basal|temp_target)$/.test(tool)) throw new Error('未知仿真操作');
      const signature = JSON.stringify({tool, parameters});
      const existing = executions.get(callId);
      if (existing) {
        if (existing.signature !== signature) throw new Error('同一调用 ID 不能用于不同仿真动作');
        return existing.result;
      }
      const result = (async () => {
        await assertActive();
        const prepared = await actions.prepare(tool.replace(/^simulation_/, 'prepare_'), parameters);
        if (!prepared.approval) return {tool, parameters, destination: baseUrl,
          receipt: {status: 'failed' as const, errorCode: 'preflight_failed', summary: prepared.text}};
        await assertActive();
        // The user authorized unattended operations in this hardware-disconnected simulator only.
        let receipt = await actions.confirm(prepared.approval.confirmationId, true, {maySubmit: () => !closed, submitted: () => {}});
        if (receipt.operationId) receipt = await actions.query(prepared.approval.confirmationId);
        return {tool, parameters, destination: baseUrl, receipt};
      })();
      executions.set(callId, {signature, result});
      return result;
    },
    close() {closed = true; actions.close();},
  };
}
