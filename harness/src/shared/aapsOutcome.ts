import type {AapsProviderResult} from './aapsTools';
import {relayRejectionCode, relayRequestId, type RelayRejectionCode} from './relayRecoveryProtocol';

export interface ActionDiagnostics {
  stage: 'validation' | 'submission' | 'receipt' | 'receipt_storage' | 'query';
  code: 'invalid_action' | 'http_error' | 'transport_error' | 'invalid_response' | 'accepted' | 'storage_error' | 'unresolved_operation'
    | 'audit_incomplete' | 'audit_conflict' | 'identity_mismatch' | 'missing_command_id' | 'missing_identity'
    | 'not_submitted' | 'request_not_found' | 'request_closed';
  httpStatus?: number;
  requestId?: string;
  serverCode?: RelayRejectionCode;
}

export function sanitizeActionDiagnostics(value: unknown): ActionDiagnostics | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as ActionDiagnostics;
  if (!['validation', 'submission', 'receipt', 'receipt_storage', 'query'].includes(item.stage) ||
      !['invalid_action', 'http_error', 'transport_error', 'invalid_response', 'accepted', 'storage_error', 'unresolved_operation',
        'audit_incomplete', 'audit_conflict', 'identity_mismatch', 'missing_command_id', 'missing_identity',
        'not_submitted', 'request_not_found', 'request_closed'].includes(item.code)) return undefined;
  return {stage: item.stage, code: item.code,
    ...(relayRequestId(item.requestId) ? {requestId: relayRequestId(item.requestId)} : {}),
    ...(relayRejectionCode(item.serverCode) ? {serverCode: relayRejectionCode(item.serverCode)} : {}),
    ...(Number.isInteger(item.httpStatus) && item.httpStatus! >= 100 && item.httpStatus! <= 599 ? {httpStatus: item.httpStatus} : {})};
}

export function unknownAction(error?: unknown, stage: ActionDiagnostics['stage'] = 'submission'): AapsProviderResult {
  const status = (error as {response?: {status?: number}} | undefined)?.response?.status;
  return {status: 'failed', errorCode: 'execution_status_unknown',
    summary: '操作结果未知，不会重发。请核对原操作回执；未知不代表未执行或已撤销。',
    diagnostics: sanitizeActionDiagnostics({stage, code: status ? 'http_error' : 'transport_error', httpStatus: status})};
}

export function unresolvedAction(result?: AapsProviderResult): boolean {
  return !result || result.status === 'pending' || result.errorCode === 'execution_status_unknown';
}
