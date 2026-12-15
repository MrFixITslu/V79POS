import { createHash } from 'node:crypto';

type OfflineCashInput = {
  locationId: string;
  registerId?: string;
  registerSessionId?: string;
  deviceId?: string;
  clientReference?: string;
  catalogRevision?: number;
  occurredAt?: Date;
  lines: { productVariantId: string; quantity: number }[];
  payments: { amount: number }[];
};

// The caller first validates the narrow cash-only contract. The hash contains
// no secret and covers all variable fields of that contract.
export function offlineCashFingerprint(tenantId: string, userId: string, body: OfflineCashInput) {
  const lines = body.lines.map(l => [l.productVariantId, l.quantity] as const)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([
    'offline-cash-v1', tenantId, userId, body.locationId, body.registerId,
    body.registerSessionId, body.deviceId, body.clientReference, body.catalogRevision,
    body.occurredAt?.toISOString(), lines, body.payments.map(p => p.amount)
  ])).digest('hex');
}

export function storedOfflineCashFingerprint(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fingerprint = (value as Record<string, unknown>).offlineCashFingerprintV1;
  return typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : null;
}
