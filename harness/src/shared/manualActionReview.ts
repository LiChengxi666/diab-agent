import SHA256 from 'crypto-js/sha256';

export interface ManualActionReviewInput {
  outcome: 'executed' | 'not_executed';
  source: 'aaps_history' | 'relay_audit';
  evidence: string;
  deviceId: string;
  noLongerPending: boolean;
  expectedRecordToken: string;
}

/** A person's recorded verification, never a device receipt or cancellation. */
export interface ManualActionReview {
  version: 1;
  confirmationId: string;
  finalityConfirmed: true;
  outcome: ManualActionReviewInput['outcome'];
  source: ManualActionReviewInput['source'];
  evidence: string;
  deviceId: string;
  relayIdentity: string;
  reviewedAt: string;
  originalAction: string;
}

export function sanitizeManualActionReview(value: unknown): ManualActionReview | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as ManualActionReview;
  if (item.version !== 1 || item.finalityConfirmed !== true ||
      typeof item.confirmationId !== 'string' || !item.confirmationId.trim() ||
      !['executed', 'not_executed'].includes(item.outcome) ||
      !['aaps_history', 'relay_audit'].includes(item.source) ||
      typeof item.evidence !== 'string' || item.evidence.trim().length < 10 || item.evidence.trim().length > 1000 ||
      typeof item.deviceId !== 'string' || !item.deviceId.trim() ||
      typeof item.relayIdentity !== 'string' || !item.relayIdentity.trim() ||
      typeof item.originalAction !== 'string' || !item.originalAction.trim() ||
      typeof item.reviewedAt !== 'string' || !Number.isFinite(Date.parse(item.reviewedAt))) return undefined;
  return {version: 1, confirmationId: item.confirmationId, finalityConfirmed: true,
    outcome: item.outcome, source: item.source, evidence: item.evidence.trim(),
    deviceId: item.deviceId, relayIdentity: item.relayIdentity,
    reviewedAt: item.reviewedAt, originalAction: item.originalAction};
}

export function validManualActionReview(record: {
  review?: unknown; exactAction: string; deviceId: string; identity?: string;
}, relayIdentity?: string, deviceId = record.deviceId, confirmationId?: string): ManualActionReview | undefined {
  const review = sanitizeManualActionReview(record.review);
  if (!review || !confirmationId || review.confirmationId !== confirmationId ||
      review.originalAction !== record.exactAction || review.deviceId !== record.deviceId ||
      review.deviceId !== deviceId || (record.identity && review.relayIdentity !== record.identity) ||
      (relayIdentity !== undefined && review.relayIdentity !== relayIdentity)) return undefined;
  return review;
}

/** Changes to a queried receipt or its review invalidate an open review form. */
export const manualActionRecordToken = (record: unknown): string => SHA256(JSON.stringify(record)).toString();
