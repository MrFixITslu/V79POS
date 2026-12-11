import { describe, expect, it } from 'vitest';
import { offlineCashFingerprint, storedOfflineCashFingerprint } from './offlineCashReplay.js';

const body = {
  locationId: 'location-a', registerId: 'register-a', registerSessionId: 'session-a',
  deviceId: 'device-a', clientReference: 'reference-a', catalogRevision: 3,
  occurredAt: new Date('2026-12-10T12:00:00Z'),
  lines: [{ productVariantId: 'variant-a', quantity: 2 }, { productVariantId: 'variant-b', quantity: 1 }],
  payments: [{ amount: 35.25 }]
};

describe('offline cash replay identity', () => {
  const fingerprint = offlineCashFingerprint('tenant-a', 'cashier-a', body);
  it('is deterministic and permits only equivalent line ordering', () => {
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(offlineCashFingerprint('tenant-a', 'cashier-a', { ...body, lines: [...body.lines].reverse() })).toBe(fingerprint);
  });
  it('binds tenant, actor, register, device, session, catalogue, amount and time', () => {
    expect(offlineCashFingerprint('tenant-b', 'cashier-a', body)).not.toBe(fingerprint);
    expect(offlineCashFingerprint('tenant-a', 'cashier-b', body)).not.toBe(fingerprint);
    for (const delta of [
      { locationId: 'location-b' }, { registerId: 'register-b' }, { registerSessionId: 'session-b' },
      { deviceId: 'device-b' }, { clientReference: 'reference-b' }, { catalogRevision: 4 },
      { occurredAt: new Date('2026-12-10T12:01:00Z') },
      { lines: [{ productVariantId: 'variant-a', quantity: 3 }] }, { payments: [{ amount: 36 }] }
    ]) expect(offlineCashFingerprint('tenant-a', 'cashier-a', { ...body, ...delta })).not.toBe(fingerprint);
  });
  it('rejects legacy, malformed and missing fingerprints without inventing evidence', () => {
    for (const invalid of [null, undefined, {}, [], 'legacy', { offlineCashFingerprintV1: 'invalid' }])
      expect(storedOfflineCashFingerprint(invalid)).toBeNull();
    expect(storedOfflineCashFingerprint({ offlineCashFingerprintV1: fingerprint })).toBe(fingerprint);
  });
});
