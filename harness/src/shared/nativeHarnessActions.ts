import type {AapsProviderResult, AapsToolCall, AapsToolProvider} from './aapsTools';
import {prepareActionDraft, type ActionDraft} from './actionConversation';
import {actionJournal, type ActionStorage, type ActionRecord} from './nativeActionJournal';
import {unknownAction, unresolvedAction} from './aapsOutcome';
import {manualActionRecordToken, validManualActionReview, type ManualActionReview,
  type ManualActionReviewInput} from './manualActionReview';
import SHA256 from 'crypto-js/sha256';
import {relayCommandForToolCall} from './aapsRelayClient';

export interface NativeHarnessApproval {
  confirmationId: string;
  sessionId: string;
  deviceId: string;
  expiresAt: string;
  description: string;
  call: AapsToolCall;
}

export interface NativeConfirmationGuard {
  maySubmit(): boolean;
  submitted(): void;
}

/** A local read-only projection, never a capability to submit an action. */
export interface NativeActionRecoveryItem {
  key: string;
  action: string;
  createdAt: string;
  lastCheckedAt?: string;
  operationId?: string;
  status: 'pending' | 'unknown' | 'succeeded' | 'failed' | 'reviewed';
  originalStatus: 'pending' | 'unknown' | 'succeeded' | 'failed';
  recordToken: string;
  deviceId: string;
  description: string;
  queryAvailable: boolean;
  clientRequestId?: string;
  canFinalizeRequest?: boolean;
  review?: ManualActionReview;
  reason?: 'missing_command_id' | 'missing_identity';
  summary?: string;
  warning?: string;
  receipt?: AapsProviderResult;
}

function receiptProjection(receipt?: AapsProviderResult): AapsProviderResult | undefined {
  return receipt ? {status: receipt.status, operationId: receipt.operationId, errorCode: receipt.errorCode,
    summary: receipt.summary, warning: receipt.warning, diagnostics: receipt.diagnostics} : undefined;
}

const originalStatus = (record: ActionRecord): NativeActionRecoveryItem['originalStatus'] =>
  !record.receipt || record.receipt.errorCode === 'execution_status_unknown' ? 'unknown' : record.receipt.status;

function reviewConflict(record: ActionRecord, review?: ManualActionReview): string | undefined {
  if (!review || unresolvedAction(record.receipt)) return undefined;
  if (record.receipt?.status === 'succeeded' && review.outcome === 'not_executed') {
    return '后续原命令回执报告已执行，与人工记录的“未执行”不一致；请核对原记录，人工核对记录仍保留。';
  }
  if (record.receipt?.status === 'failed' && review.outcome === 'executed') {
    return '后续原命令回执报告失败，与人工记录的“已执行”不一致；失败不保证未发生部分操作，请核对原记录。';
  }
  return undefined;
}

function actionDescription(record: ActionRecord): string {
  const action = JSON.parse(record.exactAction) as {name: string; arguments?: Record<string, unknown>};
  const args = action.arguments ?? {};
  switch (action.name) {
    case 'aaps_bolus': return `注射 ${String(args.insulinU)} U`;
    case 'aaps_extended_bolus': return `方波大剂量 ${String(args.insulinU)} U，${String(args.durationMinutes)} 分钟`;
    case 'aaps_cancel_extended_bolus': return '取消方波大剂量';
    case 'aaps_record_carbs': return `记录碳水 ${String(args.carbsG)} g`;
    case 'aaps_temp_basal_absolute': return `临时基础率 ${String(args.rateUph)} U/h，${String(args.durationMinutes)} 分钟`;
    case 'aaps_temp_basal_percent': return `临时基础率 ${String(args.percent)}%，${String(args.durationMinutes)} 分钟`;
    case 'aaps_cancel_temp_basal': return '取消临时基础率';
    case 'aaps_temp_target': return `临时目标 ${String(args.preset)}`;
    default: return '设备操作';
  }
}

function draftFor(name: string, args: Record<string, unknown>, now: Date): ActionDraft {
  const value = (key: string): number => {
    if (typeof args[key] !== 'number' || !Number.isFinite(args[key])) throw new Error(`Missing numeric parameter: ${key}`);
    return args[key] as number;
  };
  const updatedAt = now.toISOString();
  switch (name) {
    case 'prepare_record_carbs': return {operation: 'carbs', amount: value('carbsG'), updatedAt};
    case 'prepare_bolus': return {operation: 'bolus', amount: value('insulinU'), updatedAt};
    case 'prepare_extended_bolus': return {operation: 'extended_bolus', amount: value('insulinU'),
      durationMinutes: value('durationMinutes'), updatedAt};
    case 'prepare_cancel_extended_bolus': return {operation: 'cancel_extended_bolus', updatedAt};
    case 'prepare_temp_basal_absolute': return {operation: 'basal', temporary: true, mode: 'absolute',
      amount: value('rateUph'), durationMinutes: value('durationMinutes'), updatedAt};
    case 'prepare_temp_basal_percent': return {operation: 'basal', temporary: true, mode: 'percent', reference: 'profile',
      amount: value('percent'), durationMinutes: value('durationMinutes'), updatedAt};
    case 'prepare_cancel_temp_basal': return {operation: 'cancel_basal', updatedAt};
    case 'prepare_temp_target': return {operation: 'temp_target',
      preset: (typeof args.preset === 'string' ? args.preset.trim().toUpperCase() : undefined) as ActionDraft['preset'], updatedAt};
    default: throw new Error('Unsupported preparation tool');
  }
}

function requestIdFor(confirmationId: string): string {
  const digest = SHA256(`aaps-request-v2:${confirmationId}`).toString();
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function originalCall(id: string, record: ActionRecord): AapsToolCall {
  const action = JSON.parse(record.exactAction) as {name: AapsToolCall['name']; arguments: Record<string, unknown>};
  return {id, name: action.name, arguments: {...action.arguments,
    clientRequestId: record.clientRequestId, recoveryProtocolVersion: record.recoveryProtocolVersion}};
}

/** In-memory approval owner. No method here is registered as a model tool. */
export function createNativeHarnessActions(sessionId: string, input: {
  provider: () => Promise<AapsToolProvider>;
  now?: () => Date;
  journal?: ActionStorage;
  blockBolusOnUnresolvedAction?: boolean;
}) {
  const now = input.now ?? (() => new Date());
  const journal = actionJournal(input.journal);
  const boundProviders = new Map<string, AapsToolProvider>();
  const saveReceipt = async (id: string, record: ActionRecord, receipt: AapsProviderResult) => {
    // Legacy `at` may already be a later query time. Never turn it into a
    // fabricated submission timestamp and accidentally narrow future lookups.
    const updated: ActionRecord = {...record, state: 'receipt', receipt, at: now().toISOString(),
      initialReceipt: record.initialReceipt ?? (record.state === 'sending' ? JSON.parse(JSON.stringify(receipt)) as AapsProviderResult : undefined)};
    try {await journal.write(id, updated);} catch {
      receipt = {...receipt, warning: '已保留本次回执，但本地回执保存失败；不会重发，请保留命令 ID 并核对原回执。',
        diagnostics: {stage: 'receipt_storage', code: 'storage_error', httpStatus: receipt.diagnostics?.httpStatus}};
      journal.remember(id, {...updated, receipt});
    }
    return receipt;
  };
  const query = async (id: string): Promise<AapsProviderResult> => journal.exclusive(async () => {
    if (closed) throw new Error('Action session closed');
    const record = await journal.read(id);
    if (!record) throw new Error('Original action journal unavailable');
    const receipt = record.receipt;
    const supportsRequestRecovery = record.recoveryProtocolVersion === 2 && Boolean(record.clientRequestId && record.identity);
    if (!receipt?.operationId && unresolvedAction(receipt) && !supportsRequestRecovery) return {...unknownAction(undefined, 'query'),
      diagnostics: {stage: 'query', code: 'missing_command_id'},
      summary: '原操作没有命令 ID，需要维护者核对设备及中转站审计；不能认定未执行，也不能重新发送。'};
    const bound = boundProviders.get(id);
    const provider = bound ?? await input.provider();
    if (closed) throw new Error('Action session closed');
    if (!bound && (!record.identity || record.identity !== provider.identity)) throw new Error('Original relay identity unavailable or changed; no query was sent');
    if (receipt && !unresolvedAction(receipt)) return saveReceipt(id, record, receipt);
    if (!receipt?.operationId && !supportsRequestRecovery) throw new Error('Original command ID unavailable');
    try {
      const expected = originalCall(id, record);
      const result = !receipt?.operationId && supportsRequestRecovery
        ? provider.recoverSubmission ? await provider.recoverSubmission(record.clientRequestId!, expected)
          : {...unknownAction(undefined, 'query'), summary: '原中转站请求查询暂不可用，保留原请求编号；没有重发。'}
        : await provider.invoke({id: `receipt-${id}`, name: 'aaps_get_operation_status',
          arguments: {operationId: receipt!.operationId, ...(record.createdAt ? {submittedAt: record.createdAt} : {}),
            ...(record.recoveryProtocolVersion === 2 ? {recoveryProtocolVersion: 2, clientRequestId: record.clientRequestId,
              expectedCommand: relayCommandForToolCall(expected)} : {})}});
      if (closed) throw new Error('Action session closed');
      const checked = {...record, lastCheckedAt: now().toISOString()};
      if (receipt?.operationId && result.operationId !== receipt.operationId) return saveReceipt(id, checked, {...receipt,
        warning: '原回执查询未得到匹配结果，保留原状态和命令 ID。', diagnostics: {stage: 'query', code: 'identity_mismatch'}});
      if (result.errorCode === 'execution_status_unknown') return saveReceipt(id, checked, {...(receipt ?? result),
        data: {...receipt?.data, ...result.data}, operationId: receipt?.operationId ?? result.operationId,
        summary: result.summary, warning: '本次未核实终态，原状态和请求编号已保留，不会重发。', diagnostics: result.diagnostics});
      return saveReceipt(id, checked, result);
    } catch {
      if (closed) throw new Error('Action session closed');
      return saveReceipt(id, {...record, lastCheckedAt: now().toISOString()}, {...(receipt ?? unknownAction(undefined, 'query')),
        warning: '原回执查询失败，保留原状态和请求编号；不会重发。', diagnostics: {stage: 'query', code: 'transport_error'}});
    }
  });
  let sequence = 0;
  const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let closed = false;
  let generation = 0;
  const pending = new Map<string, {approval: NativeHarnessApproval; draft: ActionDraft; provider: AapsToolProvider}>();
  const submitted = new Map<string, Promise<AapsProviderResult>>();
  return {
    async prepare(name: string, args: Record<string, unknown>) {
      if (closed) throw new Error('Action session closed');
      const turn = generation;
      const draft = draftFor(name, args, now());
      const provider = await input.provider();
      const prepared = await prepareActionDraft(draft, provider, now());
      if (closed || turn !== generation) throw new Error('Preparation superseded');
      if (!prepared.call || !prepared.draft.deviceId) return {status: 'needs_information', text: prepared.text};
      if (input.blockBolusOnUnresolvedAction !== false && prepared.call.name === 'aaps_bolus') {
        const blocked = await journal.blockingBolus(prepared.draft.deviceId, undefined, provider.identity);
        if (blocked) return {status: 'blocked', executed: false, errorCode: 'unresolved_operation',
          operationId: blocked.record.receipt?.operationId,
          text: '同一设备有待核对的注射操作，本次没有提交新命令。请打开页面“操作核对”查看原操作；未知不代表未执行，换剂量或新建会话不能绕过。'};
      }
      const confirmationId = `${sessionId}:approval:${instanceId}:${++sequence}`;
      const approval: NativeHarnessApproval = {
        confirmationId, sessionId, deviceId: prepared.draft.deviceId,
        expiresAt: new Date(now().getTime() + 15 * 60000).toISOString(),
        description: prepared.description ?? prepared.text,
        call: {...prepared.call, id: confirmationId},
      };
      pending.set(confirmationId, {approval, draft: prepared.draft, provider});
      return {status: 'requires_user_confirmation', executed: false, approval: JSON.parse(JSON.stringify(approval)) as NativeHarnessApproval};
    },
    // Only the native confirmation UI may call this. A model's text is not consent.
    confirm(confirmationId: string, confirmed: boolean, guard?: NativeConfirmationGuard): Promise<AapsProviderResult> {
      if (!confirmed || closed || (guard && !guard.maySubmit())) return Promise.reject(new Error('Explicit UI confirmation required'));
      const existing = submitted.get(confirmationId);
      if (existing) return existing;
      const item = pending.get(confirmationId);
      if (!item || Date.parse(item.approval.expiresAt) <= now().getTime()) {
        return Promise.reject(new Error('Approval expired or superseded'));
      }
      pending.delete(confirmationId);
      const turn = generation;
      const task = journal.exclusive(async () => {
        const exactAction = JSON.stringify({deviceId: item.approval.deviceId, name: item.approval.call.name,
          arguments: item.approval.call.arguments});
        {
          const existingRecord = await journal.read(confirmationId);
          if (existingRecord) {
            const record = existingRecord;
            if (record.exactAction !== exactAction) throw new Error('Confirmation identity already belongs to a different action');
            if (record.state === 'receipt' && record.receipt) return record.receipt;
            return {status: 'failed' as const, errorCode: 'execution_status_unknown',
              summary: '该确认记录此前已进入发送阶段，结果未知；不会重发，请核对设备或查询原回执。'};
          }
        }
        // Keep the original transport/identity, including for its receipt.
        const provider = item.provider;
        if (input.blockBolusOnUnresolvedAction !== false && item.approval.call.name === 'aaps_bolus' &&
            await journal.blockingBolus(item.approval.deviceId, confirmationId, provider.identity)) {
          return {status: 'failed' as const, errorCode: 'unresolved_operation', summary: '同设备原注射尚未核对，本次新命令未发送。',
            diagnostics: {stage: 'validation' as const, code: 'unresolved_operation' as const}};
        }
        const refreshed = await prepareActionDraft(item.draft, provider, now());
        const expired = () => closed || turn !== generation || Date.parse(item.approval.expiresAt) <= now().getTime() || (guard && !guard.maySubmit());
        if (expired()) throw new Error('Approval superseded during preflight');
        if (!refreshed.call || refreshed.draft.deviceId !== item.approval.deviceId ||
          refreshed.call.name !== item.approval.call.name ||
          JSON.stringify(refreshed.call.arguments) !== JSON.stringify(item.approval.call.arguments)) {
          throw new Error('Device or exact action changed; prepare and confirm again');
        }
        const protocol = await provider.prepareSubmission?.() ?? {protocolVersion: 1 as const};
        if (expired()) throw new Error('Approval superseded during recovery preflight');
        if (protocol.protocolVersion === 2 && !input.journal) throw new Error('Durable journal required before recoverable submission');
        if (protocol.protocolVersion === 2 && (!provider.identity || provider.deviceId !== item.approval.deviceId ||
            !provider.recoverSubmission || !provider.finalizeSubmission)) throw new Error('Recoverable relay binding unavailable; command not sent');
        const clientRequestId = requestIdFor(confirmationId);
        // This write must complete before any device command can leave the App.
        const record: ActionRecord = {state: 'sending', deviceId: item.approval.deviceId,
          identity: provider.identity, exactAction, clientRequestId, recoveryProtocolVersion: protocol.protocolVersion,
          createdAt: now().toISOString(), at: now().toISOString()};
        await journal.write(confirmationId, record);
        if (expired()) {
          await saveReceipt(confirmationId, record, {status: 'failed', errorCode: 'not_submitted', summary: '确认失效，未发送命令。'});
          throw new Error('Approval superseded before send');
        }
        // Deliberately single-shot. Even an ambiguous transport failure is not retried.
        guard?.submitted();
        boundProviders.set(confirmationId, provider);
        let receipt: AapsProviderResult;
        try {receipt = await provider.invoke({...item.approval.call, arguments: {...item.approval.call.arguments,
          clientRequestId, recoveryProtocolVersion: protocol.protocolVersion}});} catch (error) {receipt = unknownAction(error);}
        return saveReceipt(confirmationId, record, receipt);
      });
      submitted.set(confirmationId, task);
      return task;
    },
    query,
    /** Explicit native UI only: atomically fence a request that never reached the queue. */
    async finalizeRequest(key: string, expectedRecordToken: string, assertCurrent?: () => void): Promise<AapsProviderResult> {
      if (!input.journal) throw new Error('Durable journal required');
      return journal.exclusive(async () => {
        assertCurrent?.();
        if (closed) throw new Error('Action session closed');
        const record = await journal.read(key);
        const provider = await input.provider();
        if (!record || record.recoveryProtocolVersion !== 2 || !record.clientRequestId ||
            !record.identity || record.identity !== provider.identity || record.deviceId !== provider.deviceId ||
            manualActionRecordToken(record) !== expectedRecordToken || record.receipt?.operationId ||
            !unresolvedAction(record.receipt) || record.receipt?.data?.canFinalizeRequest !== true ||
            validManualActionReview(record, provider.identity, provider.deviceId, key) || !provider.finalizeSubmission) {
          throw new Error('原请求状态已变化或不支持安全关闭，请重新查询。');
        }
        assertCurrent?.();
        if (closed) throw new Error('Action session closed');
        const receipt = await provider.finalizeSubmission(record.clientRequestId, originalCall(key, record));
        if (closed) throw new Error('Action session closed');
        return saveReceipt(key, {...record, lastCheckedAt: now().toISOString()}, receipt);
      });
    },
    /** Native review UI only; records a person's verification without inventing a receipt. */
    async review(key: string, reviewInput: ManualActionReviewInput, assertCurrent?: () => void): Promise<ManualActionReview> {
      if (!input.journal) throw new Error('Durable action journal required for manual review');
      return journal.exclusive(async () => {
        assertCurrent?.();
        if (closed) throw new Error('Action session closed');
        const provider = await input.provider();
        const record = await journal.read(key);
        if (!record) throw new Error('Original action journal unavailable');
        if (!provider.identity || !provider.deviceId || !record.deviceId ||
            record.deviceId !== provider.deviceId || typeof reviewInput.deviceId !== 'string' ||
            reviewInput.deviceId.trim() !== record.deviceId || (record.identity && record.identity !== provider.identity)) {
          throw new Error('Original relay or device identity mismatch');
        }
        const action = JSON.parse(record.exactAction) as {name?: string; deviceId?: string};
        if (typeof action.name !== 'string' || (action.deviceId !== undefined && action.deviceId !== record.deviceId)) {
          throw new Error('Original action identity mismatch');
        }
        if (typeof reviewInput.expectedRecordToken !== 'string' ||
            reviewInput.expectedRecordToken !== manualActionRecordToken(record)) throw new Error('Action record changed; reload before reviewing');
        if (!unresolvedAction(record.receipt) || validManualActionReview(record, provider.identity, provider.deviceId, key)) {
          throw new Error('Action is already resolved or reviewed');
        }
        if (reviewInput.noLongerPending !== true || !['executed', 'not_executed'].includes(reviewInput.outcome) ||
            !['aaps_history', 'relay_audit'].includes(reviewInput.source) || typeof reviewInput.evidence !== 'string' ||
            reviewInput.evidence.trim().length < 10 || reviewInput.evidence.trim().length > 1000) {
          throw new Error('Complete manual verification and evidence are required');
        }
        const review: ManualActionReview = {version: 1, confirmationId: key, finalityConfirmed: true,
          outcome: reviewInput.outcome, source: reviewInput.source,
          evidence: reviewInput.evidence.trim(), deviceId: record.deviceId, relayIdentity: provider.identity,
          reviewedAt: now().toISOString(), originalAction: record.exactAction};
        assertCurrent?.();
        if (closed) throw new Error('Action session closed');
        // Never use the receipt-storage fallback: a failed write must keep the blocker.
        const reviewBasis = record.reviewBasis ?? {state: record.state,
          ...(record.receipt ? {receipt: JSON.parse(JSON.stringify(record.receipt)) as AapsProviderResult} : {})};
        await journal.write(key, {...record, review, reviewBasis});
        return {...review};
      });
    },
    async list(): Promise<NativeActionRecoveryItem[]> {
      const provider = await input.provider();
      if (!provider.identity || !provider.deviceId) throw new Error('当前中转站设备身份不可用，请核对配置。');
      return (await journal.records())
        .filter(({record}) => Boolean(record.identity && record.identity === provider.identity) || Boolean(!record.identity && provider.deviceId && record.deviceId === provider.deviceId))
        .filter(({record}) => unresolvedAction(record.receipt) || now().getTime() - Date.parse(record.at) < 24 * 3600000)
        .map(({id, record}) => {
          const review = validManualActionReview(record, provider.identity, provider.deviceId, id);
          const unresolved = unresolvedAction(record.receipt);
          return {key: id, action: JSON.parse(record.exactAction).name,
            createdAt: record.createdAt ?? record.at, lastCheckedAt: record.lastCheckedAt,
            operationId: record.receipt?.operationId,
            status: review && unresolved ? 'reviewed' : originalStatus(record),
            originalStatus: originalStatus(record), recordToken: manualActionRecordToken(record), deviceId: record.deviceId,
            description: actionDescription(record), review,
            clientRequestId: record.clientRequestId,
            queryAvailable: Boolean(record.identity === provider.identity && (record.receipt?.operationId ||
              (record.recoveryProtocolVersion === 2 && record.clientRequestId))),
            canFinalizeRequest: Boolean(!review && unresolved && record.recoveryProtocolVersion === 2 &&
              record.clientRequestId && record.identity === provider.identity && !record.receipt?.operationId && record.receipt?.data?.canFinalizeRequest === true),
            reason: !review && unresolved ? !record.receipt?.operationId && !(record.recoveryProtocolVersion === 2 && record.clientRequestId && record.identity) ? 'missing_command_id'
              : !record.identity ? 'missing_identity' : undefined : undefined,
            summary: record.receipt?.summary,
            receipt: record.identity === provider.identity ? receiptProjection(record.receipt) : undefined,
            warning: [record.receipt?.warning, reviewConflict(record, review)].filter(Boolean).join('\n') || undefined};
        });
    },
    async receiptUpdates() {
      const provider = await input.provider();
      if (!provider.identity || !provider.deviceId) return [];
      return (await journal.records()).filter(({record}) => record.identity === provider.identity && record.deviceId === provider.deviceId)
        .flatMap(({id, record}) => {
          const receipt = receiptProjection(record.receipt);
          return receipt ? [{confirmationId: id, receipt}] : [];
        });
    },
    async reconcile(operationId: string) {
      const matches = (await journal.records()).filter(({record}) => record.receipt?.operationId === operationId);
      if (matches.length !== 1) throw new Error('Original operation is not uniquely bound to this journal');
      return query(matches[0].id);
    },
    async context() {
      const provider = await input.provider();
      // Refresh a bounded number of recoverable originals before a new user
      // turn. These are GETs only: no command retry and no automatic closure.
      const recoverable = (await journal.records()).filter(({id, record}) => record.recoveryProtocolVersion === 2 &&
        record.clientRequestId && record.identity === provider.identity && record.deviceId === provider.deviceId &&
        unresolvedAction(record.receipt) && !validManualActionReview(record, provider.identity, provider.deviceId, id));
      for (const {id} of recoverable.slice(-3)) {
        try {await query(id);} catch { /* The original unknown remains protected. */ }
      }
      if (closed) throw new Error('Action session closed');
      return (await journal.records()).filter(({record}) => Boolean(record.identity && record.identity === provider.identity) || Boolean(!record.identity && provider.deviceId && record.deviceId === provider.deviceId))
        .filter(({record}) => unresolvedAction(record.receipt) || now().getTime() - Date.parse(record.at) < 24 * 3600000)
        .map(({id, record}) => {
          const review = validManualActionReview(record, provider.identity, provider.deviceId, id);
          const action = JSON.parse(record.exactAction).name as string;
          return {confirmationId: id, operationId: record.receipt?.operationId,
            createdAt: record.createdAt ?? null, lastCheckedAt: record.lastCheckedAt ?? null,
            requestedParameters: JSON.parse(record.exactAction).arguments,
            receiptData: record.receipt?.data,
            clientRequestId: record.clientRequestId, errorCode: record.receipt?.errorCode, summary: record.receipt?.summary,
            action, description: actionDescription(record), deviceId: record.deviceId,
            blocksBolus: input.blockBolusOnUnresolvedAction !== false && action === 'aaps_bolus' &&
              unresolvedAction(record.receipt) && !review,
            status: review && unresolvedAction(record.receipt) ? 'reviewed' : originalStatus(record), originalReceiptStatus: originalStatus(record),
            manualReview: review ? {source: review.source, outcome: review.outcome, reviewedAt: review.reviewedAt,
              conflict: reviewConflict(record, review)} : undefined};
        });
    },
    invalidate() {generation++; pending.clear();},
    close() {closed = true; generation++; pending.clear();},
  };
}
