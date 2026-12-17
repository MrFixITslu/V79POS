import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

type CatalogueScope = { tenantId: string; deviceId: string; locationId: string; registerId: string; revision: number };
const key = createHmac('sha256', config.ENCRYPTION_KEY).update('v79-pos/offline-catalog/v1').digest();
export function issueOfflineCatalogueProof(s: CatalogueScope) {
  return createHmac('sha256', key).update(JSON.stringify([s.tenantId, s.deviceId, s.locationId, s.registerId, s.revision])).digest('hex');
}
export function verifyOfflineCatalogueProof(proof: unknown, s: CatalogueScope) {
  return typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(issueOfflineCatalogueProof(s), 'hex'));
}
