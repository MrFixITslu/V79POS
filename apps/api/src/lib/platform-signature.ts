import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Use the same dedicated POS service key for both directions of Hub integration.
// The shared platform key remains the fallback only when no POS key is configured.
export function posPlatformSecret(config: { V79_POS_PLATFORM_SHARED_SECRET?: string; V79_PLATFORM_SHARED_SECRET: string }) {
  return config.V79_POS_PLATFORM_SHARED_SECRET || config.V79_PLATFORM_SHARED_SECRET;
}

export const POS_ORG_NAME_SYNC_PATH = '/api/platform/organization/name/sync';

export function posInboundPlatformSecret(pathname: string, config: Parameters<typeof posPlatformSecret>[0] & { V79_ORG_NAME_POS_SECRET?: string }) {
  if (pathname !== POS_ORG_NAME_SYNC_PATH) return posPlatformSecret(config);
  const key = config.V79_ORG_NAME_POS_SECRET || '';
  // A missing, short or reused name-delivery key disables this route.
  if (key.length < 32 || key === config.V79_PLATFORM_SHARED_SECRET || key === config.V79_POS_PLATFORM_SHARED_SECRET) return '';
  return key;
}

export function verifyPlatformSignature(input: { method: string; pathname: string; timestamp?: string; body?: string; signature?: string; secret: string; now?: number }) {
  const { method, pathname, timestamp = '', body = '', signature = '', secret, now = Date.now() } = input;
  const time = Number(timestamp);
  if (secret.length < 32 || !timestamp || !Number.isFinite(time) || Math.abs(now - time) > 300_000 || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const digest = createHash('sha256').update(body).digest('hex');
  const expected = createHmac('sha256', secret).update(`${method.toUpperCase()}\n${pathname}\n${timestamp}\n${digest}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
