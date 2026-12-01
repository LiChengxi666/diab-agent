import axios from 'axios';
import {unknownAction, type ActionDiagnostics} from './aapsOutcome';
import {relayRejectionCode, relayRequestId} from './relayRecoveryProtocol';
import type {
  AapsProviderResult,
  AapsToolCall,
  AapsToolProvider,
} from './aapsTools';

export interface AapsRelayConfig {
  baseUrl: string;
  deviceId: string;
  aiKey: string;
}
export interface RelayHttp {
  get<T>(url: string, options: {headers: Record<string, string>; timeout: number; params?: Record<string, unknown>}): Promise<{status: number; data: T}>;
  post<T>(url: string, body: Record<string, unknown>, options: {headers: Record<string, string>; timeout: number}): Promise<{status: number; data: T}>;
}

interface RelayEnvelope<T> {
  status?: string;
  data?: T;
}

interface RelayCommand {
  command_id?: string;
  device_id?: string;
  client_request_id?: string;
  cmd?: string;
  status?: string;
  expires_at?: string;
}

interface RelayAuditLog {
  command_id?: string | null;
  device_id?: string;
  action?: string;
  detail?: unknown;
  timestamp?: string;
}

export function normalizeAapsRelayBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '');
  // React Native's URL parser is partial; validate the base without relying on it.
  const parts = normalized.match(/^https:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s?#\\]*)?$/i);
  const host = parts?.[1];
  const port = parts?.[2];
  if (!parts || !host || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))
    || (!host.startsWith('[') && !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)))) {
    throw new Error('AAPS 中转站地址必须是有效的 HTTPS 服务根地址，不能包含账号、密码、查询参数或片段');
  }
  return `https://${host.toLowerCase()}${port ? `:${port}` : ''}${parts[3] ?? ''}`;
}

export function validateAapsRelayConfig(config: AapsRelayConfig): void {
  normalizeAapsRelayBaseUrl(config.baseUrl);
  if (!config.deviceId.trim()) throw new Error('AAPS 中转站设备 ID 不能为空');
  if (!config.aiKey.trim()) throw new Error('AAPS 中转站 AI Key 不能为空');
}

export class AapsRelayClient implements AapsToolProvider {
  readonly identity: string;
  private readonly baseUrl: string;
  readonly deviceId: string;
  private readonly aiKey: string;
  private submissionProtocol?: Promise<{protocolVersion: 1 | 2}>;

  constructor(config: AapsRelayConfig, private readonly http: RelayHttp = axios) {
    validateAapsRelayConfig(config);
    this.baseUrl = normalizeAapsRelayBaseUrl(config.baseUrl);
    this.deviceId = config.deviceId.trim();
    this.aiKey = config.aiKey.trim();
    this.identity = JSON.stringify([this.baseUrl, this.deviceId]);
  }

  async testConnection(): Promise<Record<string, unknown>> {
    const response = await this.http.get<RelayEnvelope<Record<string, unknown>>>(
      `${this.deviceUrl}/status`,
      { headers: this.headers, timeout: 15000 },
    );
    if (response.data.status !== 'ok' || !isRecord(response.data.data)) {
      throw new Error('AAPS 中转站返回了无效设备状态');
    }
    return response.data.data;
  }

  /** Negotiation is read-only and precedes the durable sending marker. */
  prepareSubmission(): Promise<{protocolVersion: 1 | 2}> {
    if (this.submissionProtocol) return this.submissionProtocol;
    const task = (async (): Promise<{protocolVersion: 1 | 2}> => {
      let response;
      try {
        response = await this.http.get<RelayEnvelope<Record<string, unknown>>>(`${this.deviceUrl}/capabilities`,
          {headers: this.headers, timeout: 15000});
      } catch (error) {
        const failure = errorResponse(error);
        // Only a missing endpoint is legacy support, not a failed authentication
        // or a capability response belonging to another device.
        if ([404, 405].includes(failure.status ?? 0) &&
            (!isRecord(failure.data) || !isRecord(failure.data.detail))) return {protocolVersion: 1};
        throw new Error('中转站恢复协议暂时无法核验，本次未发送设备命令。');
      }
      const capabilities = response.data?.data;
      if (response.data?.status !== 'ok' || !isRecord(capabilities) || capabilities.device_id !== this.deviceId ||
          capabilities.protocol_version !== 2 || capabilities.request_idempotency !== true ||
          capabilities.request_lookup !== true || capabilities.command_lookup !== true ||
          capabilities.request_finalization !== true || capabilities.delivery !== 'single_claim') {
        throw new Error('中转站恢复协议或设备身份不匹配，本次未发送设备命令。');
      }
      return {protocolVersion: 2};
    })();
    this.submissionProtocol = task;
    task.catch(() => {if (this.submissionProtocol === task) this.submissionProtocol = undefined;});
    return task;
  }

  async recoverSubmission(clientRequestId: string, expectedCall: AapsToolCall): Promise<AapsProviderResult> {
    const requestId = relayRequestId(clientRequestId);
    const expectedCommand = this.expectedCommand(expectedCall);
    if (!requestId || !expectedCommand) return this.unverified('identity_mismatch', '原请求编号或操作绑定无效，未查询或重发命令。');
    try {
      const response = await this.http.get<RelayEnvelope<Record<string, unknown>>>(`${this.deviceUrl}/requests/${requestId}`,
        {headers: this.headers, timeout: 15000});
      return this.requestResult(response.data, requestId, expectedCommand);
    } catch (error) {
      const failure = errorResponse(error);
      const detail = isRecord(failure.data) && isRecord(failure.data.detail) ? failure.data.detail : undefined;
      if (failure.status === 404 && detail?.code === 'REQUEST_NOT_FOUND' &&
          detail.device_id === this.deviceId && detail.client_request_id === requestId) {
        return {...this.unverified('request_not_found', '服务器尚未找到原请求；延迟请求仍可能到达，不能据此认定未提交。'),
          diagnostics: {stage: 'query', code: 'request_not_found', httpStatus: 404, requestId},
          data: {requestNotFound: true, canFinalizeRequest: true, clientRequestId: requestId}};
      }
      return {...unknownAction(error, 'query'), summary: '原请求查询未完成，原状态保留，不会重发设备命令。'};
    }
  }

  /** Called only by the explicit native closure UI, never a model tool. */
  async finalizeSubmission(clientRequestId: string, expectedCall: AapsToolCall): Promise<AapsProviderResult> {
    const requestId = relayRequestId(clientRequestId);
    const expectedCommand = this.expectedCommand(expectedCall);
    if (!requestId || !expectedCommand) return this.unverified('identity_mismatch', '原请求编号或操作绑定无效，未关闭请求。');
    try {
      const response = await this.http.post<RelayEnvelope<Record<string, unknown>>>(`${this.deviceUrl}/requests/${requestId}/finalize`, {},
        {headers: {...this.headers, 'Content-Type': 'application/json', 'X-Request-ID': requestId}, timeout: 15000});
      return this.requestResult(response.data, requestId, expectedCommand);
    } catch (error) {
      const failure = errorResponse(error);
      const detail = isRecord(failure.data) && isRecord(failure.data.detail) ? failure.data.detail : undefined;
      if (failure.status === 409 && detail?.code === 'REQUEST_ALREADY_ACCEPTED' &&
          detail.device_id === this.deviceId && detail.client_request_id === requestId) {
        return this.recoverSubmission(requestId, expectedCall);
      }
      return {...unknownAction(error, 'query'), summary: '尚未确认原请求关闭，原状态保留；没有重发或撤销设备命令。'};
    }
  }

  async invoke(call: AapsToolCall): Promise<AapsProviderResult> {
    if(call.name==='aaps_read_pump_status'){
      const data=await this.testConnection();
      if(data.device_id!==this.deviceId)throw new Error('中转站状态的设备 ID 不匹配');
      return {status:'succeeded',summary:'已读取目标设备中转站状态，字段缺失不等于零或正常。',data:{...data,source:'aaps_relay'}};
    }
    if (call.name === 'aaps_read_history') return this.readTreatments(call);
    if (call.name === 'aaps_get_operation_status') {
      if (call.arguments.recoveryProtocolVersion === 2) return this.readCanonicalStatus(call);
      return this.readOperationStatus(call.arguments.operationId, call.arguments.submittedAt);
    }
    let cmd: string;
    try {
      cmd = relayCommandForToolCall(call);
      if (call.arguments.expectedDeviceId !== undefined && call.arguments.expectedDeviceId !== this.deviceId) throw new Error('Device changed');
      if (call.arguments.clientRequestId !== undefined && !relayRequestId(call.arguments.clientRequestId)) throw new Error('Invalid request ID');
      if (call.arguments.recoveryProtocolVersion === 2 && !relayRequestId(call.arguments.clientRequestId)) throw new Error('Missing request ID');
    } catch {
      return {status: 'failed', errorCode: 'invalid_action', summary: '参数或目标设备无效，未发送命令。',
        diagnostics: {stage: 'validation', code: 'invalid_action'}};
    }
    const confidence = numberArgument(call.arguments.confidence, 1);
    const reason = stringArgument(call.arguments.reason)
      || `用户在守糖卫士中确认执行 ${cmd}`;
    const requestId = relayRequestId(call.arguments.clientRequestId);
    let response;
    try { response = await this.http.post<RelayEnvelope<RelayCommand>>(
      `${this.deviceUrl}/commands`,
      { cmd, reason, confidence, skip_safety: false, ...(requestId ? {client_request_id: requestId} : {}) },
      { headers: { ...this.headers, 'Content-Type': 'application/json', ...(requestId ? {'X-Request-ID': requestId} : {}) }, timeout: 15000 },
    ); } catch (error) { return this.rejectedBeforeSubmission(error, call, requestId) ?? unknownAction(error); }
    const command = response.data?.data;
    // A correlated acknowledgement proves acceptance, never pump execution.
    if (response.status < 200 || response.status >= 300 || response.data?.status !== 'ok' ||
        typeof command?.command_id !== 'string' || !command.command_id.trim() ||
        (call.arguments.recoveryProtocolVersion === 2 && (!requestId || command.device_id !== this.deviceId ||
          command.client_request_id !== requestId || command.cmd !== cmd))) {
      return {...unknownAction(), diagnostics: {stage: 'submission', code: 'invalid_response', httpStatus: response.status}};
    }
    return {
      status: 'pending',
      operationId: command.command_id,
      diagnostics: {stage: 'receipt', code: 'accepted', httpStatus: response.status},
      summary: `中转站已接收 ${command.cmd ?? cmd}，等待设备拉取执行回执。`,
      data: {
        commandId: command.command_id,
        relayStatus: command.status ?? 'approved',
        ...(typeof command.expires_at === 'string' ? {expiresAt: command.expires_at} : {}),
        ...(requestId ? {clientRequestId: requestId} : {}),
      },
    };
  }

  private expectedCommand(call: AapsToolCall): string | undefined {
    if (call.arguments.expectedDeviceId !== undefined && call.arguments.expectedDeviceId !== this.deviceId) return undefined;
    try {return relayCommandForToolCall(call);} catch {return undefined;}
  }

  private unverified(code: ActionDiagnostics['code'], summary: string, operationId?: string): AapsProviderResult {
    return {...unknownAction(undefined, 'query'), ...(operationId ? {operationId} : {}), summary,
      diagnostics: {stage: 'query', code}};
  }

  private rejectedBeforeSubmission(error: unknown, call: AapsToolCall, requestId?: string): AapsProviderResult | undefined {
    const failure = errorResponse(error);
    const detail = isRecord(failure.data) && isRecord(failure.data.detail) ? failure.data.detail : undefined;
    const code = relayRejectionCode(detail?.code);
    if (failure.status !== 400 || !code || typeof detail?.message !== 'string' || !detail.message.trim()) return undefined;
    if (call.arguments.recoveryProtocolVersion === 2) {
      if (headerValue(failure.headers, 'x-aaps-protocol') !== '2' || !requestId ||
          detail.submission_state !== 'not_submitted' || detail.device_id !== this.deviceId ||
          detail.client_request_id !== requestId) return undefined;
    } else if (typeof detail.detail !== 'string') return undefined;
    return {status: 'failed', errorCode: 'not_submitted',
      summary: '中转站在创建命令前明确拒绝了本次请求；未提交设备操作，没有自动重发。请检查原请求及拒绝原因。',
      diagnostics: {stage: 'submission', code: 'not_submitted', httpStatus: 400, serverCode: code,
        ...(requestId ? {requestId} : {})},
      data: {submissionState: 'not_submitted', rejectionCode: code, ...(requestId ? {clientRequestId: requestId} : {})}};
  }

  private requestResult(envelope: unknown, requestId: string, expectedCommand: string): AapsProviderResult {
    const data = isRecord(envelope) && envelope.status === 'ok' && isRecord(envelope.data) ? envelope.data : undefined;
    if (!data || data.device_id !== this.deviceId || data.client_request_id !== requestId) {
      return this.unverified('identity_mismatch', '原请求查询的设备或请求编号不匹配，原状态保留。');
    }
    if (data.submission_state === 'not_submitted' && ['closed', 'rejected'].includes(String(data.disposition)) && data.command === null) {
      const code = relayRejectionCode(data.rejection_code);
      return {status: 'failed', errorCode: 'not_submitted',
        summary: data.disposition === 'closed' ? '服务器已持久关闭这次未入队请求，延迟提交也不能创建该请求的命令；没有重发设备操作。'
          : '服务器已核实原请求在创建命令前被拒绝，原操作没有入队；没有重发设备操作。',
        diagnostics: {stage: 'query', code: data.disposition === 'closed' ? 'request_closed' : 'not_submitted', requestId,
          ...(code ? {serverCode: code} : {})},
        data: {submissionState: 'not_submitted', disposition: data.disposition, clientRequestId: requestId}};
    }
    if (data.submission_state !== 'accepted' || data.disposition !== 'accepted') {
      return this.unverified('invalid_response', '原请求查询没有可核验的受理或关闭状态，原状态保留。');
    }
    return this.canonicalResult(data.command, {requestId, expectedCommand});
  }

  private canonicalResult(value: unknown, expected: {requestId: string; expectedCommand: string; operationId?: string}): AapsProviderResult {
    if (!isRecord(value) || typeof value.command_id !== 'string' || !value.command_id.trim() ||
        value.device_id !== this.deviceId || value.client_request_id !== expected.requestId ||
        value.cmd !== expected.expectedCommand || (expected.operationId && value.command_id !== expected.operationId)) {
      return this.unverified('identity_mismatch', '原命令回执与设备、请求编号或操作内容不匹配，原状态保留。', expected.operationId);
    }
    if (!['approved', 'executing', 'success', 'error', 'expired'].includes(String(value.status)) ||
        (['success', 'error'].includes(String(value.status)) &&
          (typeof value.result !== 'string' || typeof value.executed_at !== 'string' || !Number.isFinite(Date.parse(value.executed_at))))) {
      return this.unverified('invalid_response', '原命令状态或终态字段尚未核实，原状态保留。', value.command_id);
    }
    const pending = ['approved', 'executing'].includes(String(value.status));
    const expired = value.status === 'expired';
    const failed = value.status === 'error' || expired;
    return {status: pending ? 'pending' : failed ? 'failed' : 'succeeded', operationId: value.command_id,
      ...(expired ? {errorCode: 'expired'} : failed ? {errorCode: 'error'} : {}),
      summary: pending ? '已找到原请求对应的命令，执行结果尚未核实；不会重新提交。'
        : expired ? '原命令超时未被设备拉取，已由中转站自动过期作废（未执行、无部分输注风险；不代表参数非法或泵故障）。'
        : failed ? '原命令回执报告执行失败；失败不保证未发生部分操作，没有重发。' : '已按原请求编号核实匹配的命令执行回执。',
      diagnostics: {stage: 'query', code: 'accepted', requestId: expected.requestId},
      data: {...value, ...(expired ? {expired: true} : {}), source: 'relay_command_receipt', valueMeaning: 'requested_command_not_measured_delivery'}};
  }

  private async readCanonicalStatus(call: AapsToolCall): Promise<AapsProviderResult> {
    const operationId = typeof call.arguments.operationId === 'string' ? call.arguments.operationId : undefined;
    const requestId = relayRequestId(call.arguments.clientRequestId);
    const expectedCommand = typeof call.arguments.expectedCommand === 'string' ? call.arguments.expectedCommand : undefined;
    if (!operationId?.trim() || !requestId || !expectedCommand?.trim()) {
      return this.unverified('identity_mismatch', '缺少原命令的可靠请求与操作绑定，未采用其他查询替代。', operationId);
    }
    try {
      const response = await this.http.get<RelayEnvelope<Record<string, unknown>>>(
        `${this.baseUrl}/api/v1/commands/${encodeURIComponent(operationId)}`, {headers: this.headers, timeout: 15000});
      if (response.data?.status !== 'ok') return this.unverified('invalid_response', '原命令直查响应尚未核实。', operationId);
      return this.canonicalResult(response.data.data, {operationId, requestId, expectedCommand});
    } catch (error) {
      return {...unknownAction(error, 'query'), operationId, summary: '原命令直查未完成，原状态保留；未改用有限审计或重发。'};
    }
  }

  private async readOperationStatus(operationId: unknown, submittedAt?: unknown): Promise<AapsProviderResult> {
    if (typeof operationId !== 'string' || !operationId.trim()) {
      throw new Error('缺少中转站命令 ID');
    }
    // The public audit API supports hours/limit, but no cursor or command-ID
    // filter. Do not invent pagination or use the device API Key as an AI Key.
    const originalTime = typeof submittedAt === 'string' ? Date.parse(submittedAt) : NaN;
    const hours = Number.isFinite(originalTime) && originalTime <= Date.now()
      ? Math.min(720, Math.max(24, Math.ceil((Date.now() - originalTime) / 3600000) + 1)) : 720;
    const unverified = (code: 'audit_incomplete' | 'audit_conflict' | 'identity_mismatch' | 'invalid_response', summary: string): AapsProviderResult => ({
      ...unknownAction(undefined, 'query'), operationId, summary, diagnostics: {stage: 'query', code},
    });
    let response;
    try {
      response = await this.http.get<RelayEnvelope<{device_id?: string; logs?: RelayAuditLog[]}>>(
        `${this.deviceUrl}/audit`, {headers: this.headers, params: {hours, limit: 1000}, timeout: 15000},
      );
    } catch (error) {
      return {...unknownAction(error, 'query'), operationId, summary: '原回执查询失败，不能认定仍在排队或未执行；请保留原命令 ID。'};
    }
    const audit = response.data?.data;
    if (response.data?.status !== 'ok' || !audit || !Array.isArray(audit.logs) || !audit.logs.every((log): boolean => isRecord(log) &&
        (log.command_id === null || log.command_id === undefined || typeof log.command_id === 'string') &&
        ['action', 'device_id', 'timestamp'].every(key => log[key] === undefined || typeof log[key] === 'string'))) {
      return unverified('invalid_response', '原回执查询响应无效，不能认定已执行或未执行。');
    }
    if (audit.device_id !== this.deviceId) return unverified('identity_mismatch', '审计所属设备不匹配，原操作仍待核对。');
    const logs = audit.logs.filter(log => log.command_id === operationId);
    if (logs.some(log => log.device_id !== undefined && log.device_id !== this.deviceId)) {
      return unverified('identity_mismatch', '原命令审计的设备不匹配，未采用该回执。');
    }
    const successes = logs.filter(log => ['executed', 'success'].includes(log.action ?? ''));
    const failures = logs.filter(log => ['failed', 'error', 'rejected', 'expired'].includes(log.action ?? ''));
    if (successes.length && failures.length) return unverified('audit_conflict', '原命令终态回执冲突，请由维护者核对；不会自动解除保护。');
    const terminal = successes[0] ?? failures[0];
    if (!terminal) return unverified('audit_incomplete',
      `本次审计范围内未核实原命令终态（最近 ${hours} 小时，最多 1000 条${audit.logs.length >= 1000 ? '，结果可能截断' : ''}）。不能认定仍在排队或未执行，请联系维护者核对原命令。`);
    const failed = failures.length > 0;
    const expired = failed && (
      terminal.action === 'expired' ||
      (typeof terminal.detail === 'string' && /^\s*expired\s*:/i.test(terminal.detail))
    );
    const data = parseAuditDetail(terminal.detail);
    return {
      status: failed ? 'failed' : 'succeeded',
      operationId,
      summary: expired
        ? '原命令超时未被设备拉取，已由中转站自动过期作废（未执行、无部分输注风险；不代表参数非法或泵故障）。'
        : failed ? '设备报告命令执行失败。' : '设备已执行命令并返回结果。',
      data: {...data, ...(expired ? {expired: true} : {}), source: 'relay_audit_receipt', auditAt: terminal.timestamp ?? null,
        valueMeaning: 'requested_command_not_measured_delivery'},
      ...(expired ? { errorCode: 'expired' } : failed ? { errorCode: terminal.action } : {}),
    };
  }

  private async readTreatments(call: AapsToolCall): Promise<AapsProviderResult> {
    const minutes = call.arguments.historyMinutes ?? 1440;
    const limit = call.arguments.limit ?? 500;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 1
      || minutes > 43200 || typeof limit !== 'number' || !Number.isInteger(limit)
      || limit < 1 || limit > 1000) {
      throw new Error('治疗历史参数无效：时间范围为 1–43200 分钟，条数为 1–1000');
    }
    const response = await this.http.get<RelayEnvelope<Record<string, unknown>>>(
      `${this.deviceUrl}/treatments`,
      { headers: this.headers, params: { hours: Math.ceil(minutes / 60), limit }, timeout: 15000 },
    );
    const data = response.data.data;
    if (response.data.status !== 'ok' || !isRecord(data) || !Array.isArray(data.treatments)
      || data.device_id !== this.deviceId || !data.treatments.every(isRecord)) {
      throw new Error('中转站治疗历史响应格式或设备 ID 不匹配');
    }
    const confirmedHistory = data.coverage === 'relay_confirmed_commands_only' && data.source === 'relay_command_receipts';
    return {
      status: 'succeeded',
      summary: confirmedHistory
        ? `已从 AAPS 中转站读取 ${data.treatments.length} 条命令回执派生记录；数值是请求量，不保证实际输注量，也不代表 AAPS 全部治疗历史。`
        : `已从 AAPS 中转站读取 ${data.treatments.length} 条命令派生记录；旧服务端可能混入尚未执行的命令，不能作为原操作已执行的证明。`,
      data: {
        ...data, source: 'aaps_relay', fetchedAt: new Date().toISOString(),
        requestedHistoryMinutes: minutes, queriedHours: Math.ceil(minutes / 60),
        possiblyTruncated: data.treatments.length >= limit,
        coverage: confirmedHistory ? 'relay_confirmed_commands_only' : 'relay_command_derived_history_only',
        executionEvidence: confirmedHistory ? 'relay_receipt_only' : 'not_verified',
        valueMeaning: 'requested_command_not_measured_delivery',
      },
    };
  }

  private get deviceUrl(): string {
    return `${this.baseUrl}/api/v1/device/${encodeURIComponent(this.deviceId)}`;
  }

  private get headers(): { 'X-AI-Key': string } {
    return { 'X-AI-Key': this.aiKey };
  }
}

export function relayCommandForToolCall(call: AapsToolCall): string {
  switch (call.name) {
    case 'aaps_record_carbs':
      return `CARBS ${positiveNumber(call.arguments.carbsG, '碳水克数')}`;
    case 'aaps_bolus':
      return `BOLUS ${positiveNumber(call.arguments.insulinU, '大剂量')}`;
    case 'aaps_extended_bolus':
      return `EXTENDED ${positiveNumber(call.arguments.insulinU, '方波大剂量')} ${positiveInteger(call.arguments.durationMinutes, '持续时间')}`;
    case 'aaps_cancel_extended_bolus':
      return 'EXTENDED CANCEL';
    case 'aaps_temp_basal_absolute':
      return `BASAL ${nonNegativeNumber(call.arguments.rateUph, '基础率')} ${positiveInteger(call.arguments.durationMinutes, '持续时间')}`;
    case 'aaps_temp_basal_percent':
      return `BASAL ${nonNegativeNumber(call.arguments.percent, '基础率百分比')} ${positiveInteger(call.arguments.durationMinutes, '持续时间')}`;
    case 'aaps_cancel_temp_basal':
      return 'BASAL STOP';
    case 'aaps_temp_target': {
      const preset = stringArgument(call.arguments.preset).toUpperCase();
      if (!['MEAL', 'ACTIVITY', 'HYPO', 'CANCEL'].includes(preset)) {
        throw new Error('临时目标预设必须为 MEAL、ACTIVITY、HYPO 或 CANCEL');
      }
      return `TEMPTARGET ${preset}`;
    }
    default:
      throw new Error(`工具 ${call.name} 不是中转站写入操作`);
  }
}

function positiveNumber(value: unknown, label: string): number {
  const parsed = numberArgument(value, Number.NaN);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${label}必须大于 0`);
  return parsed;
}

function nonNegativeNumber(value: unknown, label: string): number {
  const parsed = numberArgument(value, Number.NaN);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${label}不能小于 0`);
  return parsed;
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = positiveNumber(value, label);
  if (!Number.isInteger(parsed)) throw new Error(`${label}必须是整数分钟`);
  return parsed;
}

function numberArgument(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback;
}

function stringArgument(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseAuditDetail(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return { detail: value };
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : { detail: value };
  } catch {
    return { detail: value };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errorResponse(error: unknown): {status?: number; data?: unknown; headers?: unknown} {
  if (!isRecord(error) || !isRecord(error.response)) return {};
  return {status: typeof error.response.status === 'number' ? error.response.status : undefined,
    data: error.response.data, headers: error.response.headers};
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) return undefined;
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return typeof value === 'string' ? value : undefined;
}
