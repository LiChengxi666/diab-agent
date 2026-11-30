export type AapsToolName =
  | 'aaps_record_carbs'
  | 'aaps_read_state'
  | 'aaps_read_history'
  | 'aaps_read_profile'
  | 'aaps_read_pump_status'
  | 'aaps_bolus'
  | 'aaps_extended_bolus'
  | 'aaps_cancel_extended_bolus'
  | 'aaps_temp_basal_absolute'
  | 'aaps_temp_basal_percent'
  | 'aaps_cancel_temp_basal'
  | 'aaps_temp_target'
  | 'aaps_get_operation_status';

export interface AapsToolCall {
  id: string;
  name: AapsToolName;
  arguments: Record<string, unknown>;
}

export interface AapsProviderResult {
  diagnostics?: import('./aapsOutcome').ActionDiagnostics;
  warning?: string;
  status: 'pending' | 'succeeded' | 'failed';
  summary?: string;
  data?: Record<string, unknown>;
  errorCode?: string;
  operationId?: string;
}

export interface AapsToolProvider {
  readonly identity?: string;
  readonly deviceId?: string;
  prepareSubmission?(): Promise<{protocolVersion: 1 | 2}>;
  recoverSubmission?(clientRequestId: string, expectedCall: AapsToolCall): Promise<AapsProviderResult>;
  finalizeSubmission?(clientRequestId: string, expectedCall: AapsToolCall): Promise<AapsProviderResult>;
  invoke(call: AapsToolCall): Promise<AapsProviderResult>;
}
