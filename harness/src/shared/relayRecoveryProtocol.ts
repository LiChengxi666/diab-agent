export const RELAY_REJECTION_CODES = [
  'DEVICE_NOT_FOUND', 'BOLUS_EXCEEDS_LIMIT', 'DAILY_BOLUS_EXCEEDS_LIMIT',
  'BG_TOO_LOW', 'IOB_TOO_HIGH', 'EXTENDED_EXCEEDS_LIMIT',
  'COMMAND_COOLDOWN', 'INVALID_COMMAND', 'LOW_CONFIDENCE',
] as const;

export type RelayRejectionCode = typeof RELAY_REJECTION_CODES[number];

/** Correlation only. This UUID is never a credential or an execution permission. */
export function relayRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

export function relayRejectionCode(value: unknown): RelayRejectionCode | undefined {
  return typeof value === 'string' && (RELAY_REJECTION_CODES as readonly string[]).includes(value)
    ? value as RelayRejectionCode : undefined;
}
