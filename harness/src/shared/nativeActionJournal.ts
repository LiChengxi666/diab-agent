import type {AapsProviderResult} from './aapsTools';
import {unresolvedAction} from './aapsOutcome';
import {validManualActionReview, type ManualActionReview} from './manualActionReview';

export interface ActionStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  getAllKeys?(): Promise<readonly string[]>;
}
export interface ActionRecord {
  state: 'sending' | 'receipt';
  deviceId: string;
  identity?: string;
  exactAction: string;
  at: string;
  createdAt?: string;
  lastCheckedAt?: string;
  clientRequestId?: string;
  recoveryProtocolVersion?: 1 | 2;
  receipt?: AapsProviderResult;
  initialReceipt?: AapsProviderResult;
  review?: ManualActionReview;
  reviewBasis?: {state: ActionRecord['state']; receipt?: AapsProviderResult};
}
const prefix = 'sweet_harness_action_v1:';
const stores = new WeakMap<ActionStorage, {tail: Promise<unknown>; records: Map<string, ActionRecord>}>();

/** Shared across workers; the durable sending record survives process restarts. */
export function actionJournal(storage?: ActionStorage) {
  const owner = storage ?? {getItem: async () => null, setItem: async () => {}};
  let state = stores.get(owner);
  if (!state) {state = {tail: Promise.resolve(), records: new Map()}; stores.set(owner, state);}
  const shared = state;
  const key = (id: string) => `${prefix}${encodeURIComponent(id)}`;
  const read = async (id: string): Promise<ActionRecord | undefined> => {
    const cached = shared.records.get(id);
    if (cached) return cached;
    const raw = await owner.getItem(key(id));
    if (!raw) return undefined;
    const record = JSON.parse(raw) as ActionRecord;
    if (!record.deviceId || !record.exactAction || !['sending', 'receipt'].includes(record.state)) throw new Error('Invalid action journal; reconcile before submitting');
    return record;
  };
  const records = async () => {
    const ids = new Set(shared.records.keys());
    for (const name of await owner.getAllKeys?.() ?? []) {
      if (name.startsWith(prefix)) ids.add(decodeURIComponent(name.slice(prefix.length)));
    }
    const result: Array<{id: string; record: ActionRecord}> = [];
    for (const id of ids) {const record = await read(id); if (record) result.push({id, record});}
    return result;
  };
  return {
    read, records,
    exclusive<T>(task: () => Promise<T>): Promise<T> {
      const result = shared.tail.then(task, task);
      shared.tail = result.catch(() => {});
      return result;
    },
    async write(id: string, record: ActionRecord) {
      await owner.setItem(key(id), JSON.stringify(record));
      shared.records.set(id, record);
    },
    remember(id: string, record: ActionRecord) {shared.records.set(id, record);},
    async blockingBolus(deviceId: string, except?: string, identity?: string) {
      return (await records()).find(({id, record}) => id !== except && record.deviceId === deviceId &&
        (!identity || !record.identity || record.identity === identity) &&
        JSON.parse(record.exactAction).name === 'aaps_bolus' && unresolvedAction(record.receipt) &&
        !(identity && validManualActionReview(record, identity, deviceId, id)));
    },
  };
}
