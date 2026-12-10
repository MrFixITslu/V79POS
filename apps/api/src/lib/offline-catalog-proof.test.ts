import { describe, expect, it, vi } from 'vitest';
import { issueOfflineCatalogueProof, verifyOfflineCatalogueProof } from './offline-catalog-proof.js';
vi.mock('./config.js', () => ({ config: { ENCRYPTION_KEY: 'synthetic-offline-catalogue-test-key-only' } }));
const scope = { tenantId: 'tenant-a', deviceId: 'device-a', locationId: 'loc-a', registerId: 'register-a', revision: 3 };
describe('offline catalogue device scope', () => {
  it('accepts only an exact issued scope', () => {
    const proof = issueOfflineCatalogueProof(scope);
    expect(verifyOfflineCatalogueProof(proof, scope)).toBe(true);
    for (const delta of [{ tenantId: 'tenant-b' }, { deviceId: 'device-b' }, { locationId: 'loc-b' }, { registerId: 'register-b' }, { revision: 4 }])
      expect(verifyOfflineCatalogueProof(proof, { ...scope, ...delta })).toBe(false);
  });
  it('rejects missing or altered proof', () => {
    const proof = issueOfflineCatalogueProof(scope);
    for (const bad of [undefined, null, '', 'a', (proof[0] === 'a' ? 'b' : 'a') + proof.slice(1)])
      expect(verifyOfflineCatalogueProof(bad, scope)).toBe(false);
  });
});
