import AsyncStorage from '@react-native-async-storage/async-storage';
import type {NativeHarnessApproval} from './nativeHarnessActions';
import type {GoalSimulationRecord} from './goalSimulation';

export const GOAL_INTERVAL_MS = 60 * 60 * 1000;
export function validateGoalInterval(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) {
    throw new Error('决策间隔须为 5–240 分钟的整数');
  }
  return minutes;
}
export const goalIntervalMinutes = (goal: {intervalMinutes?: number}) => validateGoalInterval(goal.intervalMinutes ?? 60);
export const GOAL_MIN_RECHECK_MS = 15 * 60 * 1000;
export interface GoalWake {at: number; reason: string}
export interface GoalRun {
  id: string;
  startedAt: number;
  finishedAt?: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  reason: string;
  text: string;
  sessionId?: string;
  tools: Array<{name: string; status: 'succeeded' | 'failed'}>;
  proposals: NativeHarnessApproval[];
  simulationActions?: GoalSimulationRecord[];
  failureStage?: string;
}
export interface AgentGoal {
  version: 1;
  id: string;
  binding: string;
  owner: string;
  objective: string;
  enabled: boolean;
  intervalMinutes?: number;
  nextPeriodicAt: number;
  extraWake?: GoalWake;
  runs: GoalRun[];
}
type Storage = Pick<typeof AsyncStorage, 'getItem' | 'setItem'>;
const KEY = 'sweet_agent_goal_v1';

/** Single writer within the RN process; Android separately owns the run lease. */
export class GoalStore {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private storage: Storage = AsyncStorage) {}
  async load(): Promise<AgentGoal | null> {
    await this.tail;
    return this.read();
  }
  private async read(): Promise<AgentGoal | null> {
    const raw = await this.storage.getItem(KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as AgentGoal;
    if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.id) ||
        !/^[a-f0-9]{64}$/.test(value.binding) || !/^[a-f0-9]{64}$/.test(value.owner) ||
        typeof value.objective !== 'string' || typeof value.enabled !== 'boolean' ||
        !Number.isFinite(value.nextPeriodicAt) || !Array.isArray(value.runs) ||
        (value.extraWake && (!Number.isFinite(value.extraWake.at) || typeof value.extraWake.reason !== 'string'))) {
      throw new Error('目标存档损坏，未覆盖原记录');
    }
    goalIntervalMinutes(value);
    return value;
  }
  update(change: (goal: AgentGoal | null) => AgentGoal): Promise<AgentGoal> {
    const task = this.tail.then(async () => {
      const next = change(await this.read());
      await this.storage.setItem(KEY, JSON.stringify(next));
      return next;
    });
    this.tail = task.catch(() => {});
    return task;
  }
}
export const goalStore = new GoalStore();

export function nextGoalWake(goal: AgentGoal): number {
  return Math.min(goal.nextPeriodicAt, goal.extraWake?.at ?? Infinity);
}
export function validateGoalRecheck(at: unknown, reason: unknown, now: number): GoalWake {
  const timestamp = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(timestamp) || timestamp < now + GOAL_MIN_RECHECK_MS || timestamp > now + 7 * 86400000) {
    throw new Error('额外唤醒必须在 15 分钟至 7 天内，使用含时区的 ISO 时间');
  }
  if (typeof at !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(at) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('请提供复查原因和含时区的时间');
  return {at: timestamp, reason: reason.trim()};
}
