import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyPlatformSignature, posPlatformSecret, posInboundPlatformSecret, POS_ORG_NAME_SYNC_PATH } from './platform-signature.js';

describe('Hub service signature', () => {
  it('accepts a bound recent request and rejects a changed tenant or stale timestamp', () => {
    const secret='one-shared-secret-at-least-thirty-two-characters';
    const body=JSON.stringify({organization:{id:'v79org_123'}});
    const timestamp='1700000000000';
    const digest=createHash('sha256').update(body).digest('hex');
    const signature=createHmac('sha256',secret).update(`POST\n/api/platform/provision\n${timestamp}\n${digest}`).digest('hex');
    const input={method:'POST',pathname:'/api/platform/provision',timestamp,body,signature,secret,now:Number(timestamp)};
    expect(verifyPlatformSignature(input)).toBe(true);
    expect(verifyPlatformSignature({...input,body:body.replace('123','456')})).toBe(false);
    expect(verifyPlatformSignature({...input,now:Number(timestamp)+300_001})).toBe(false);
    expect(verifyPlatformSignature({...input,signature:'not-hex'})).toBe(false);
  });
});


describe('Dedicated POS platform signing key', () => {
  it('accepts only the dedicated key when configured, and retains the legacy fallback when absent', () => {
    const shared = 'synthetic-shared-platform-key-0123456789';
    const dedicated = 'synthetic-dedicated-pos-key-9876543210';
    const c = { V79_PLATFORM_SHARED_SECRET: shared, V79_POS_PLATFORM_SHARED_SECRET: dedicated };
    expect(posPlatformSecret(c)).toBe(dedicated);
    expect(posPlatformSecret({...c, V79_POS_PLATFORM_SHARED_SECRET: ''})).toBe(shared);
    const body = JSON.stringify({ organization: { id: 'qa-org-1234' } });
    const timestamp = '1700000000000';
    const pathname = '/api/platform/provision';
    const digest = createHash('sha256').update(body).digest('hex');
    const message = ['POST', pathname, timestamp, digest].join('\n');
    const input = {method:'POST',pathname,timestamp,body,secret:posPlatformSecret(c),now:Number(timestamp)};
    expect(verifyPlatformSignature({...input,signature:createHmac('sha256',dedicated).update(message).digest('hex')})).toBe(true);
    expect(verifyPlatformSignature({...input,signature:createHmac('sha256',shared).update(message).digest('hex')})).toBe(false);
  });
});


describe('Isolated POS organisation-name delivery key', () => {
  const c = {
    V79_PLATFORM_SHARED_SECRET: 'synthetic-platform-credential-0123456789',
    V79_POS_PLATFORM_SHARED_SECRET: 'synthetic-pos-provisioning-key-0123456789',
    V79_ORG_NAME_POS_SECRET: 'synthetic-name-delivery-key-0123456789',
  };
  it('selects a different key for name delivery, retains provisioning behaviour', () => {
    expect(posInboundPlatformSecret(POS_ORG_NAME_SYNC_PATH,c)).toBe(c.V79_ORG_NAME_POS_SECRET);
    expect(posInboundPlatformSecret('/api/platform/provision',c)).toBe(c.V79_POS_PLATFORM_SHARED_SECRET);
    for(const value of ['', 'short',c.V79_PLATFORM_SHARED_SECRET,c.V79_POS_PLATFORM_SHARED_SECRET]) {
      expect(posInboundPlatformSecret(POS_ORG_NAME_SYNC_PATH,{...c,V79_ORG_NAME_POS_SECRET:value})).toBe('');
    }
  });
  it('rejects broader platform keys on the name delivery route', () => {
    const body=JSON.stringify({eventId:'qa-event',organizationId:'qa-org',destination:'pos',name:'Updated',nameRevision:1});
    const timestamp='1700000000000',pathname=POS_ORG_NAME_SYNC_PATH;
    const message=['POST',pathname,timestamp,createHash('sha256').update(body).digest('hex')].join('\n');
    const input={method:'POST',pathname,timestamp,body,secret:posInboundPlatformSecret(pathname,c),now:Number(timestamp)};
    const sign=(key:string)=>createHmac('sha256',key).update(message).digest('hex');
    expect(verifyPlatformSignature({...input,signature:sign(c.V79_ORG_NAME_POS_SECRET)})).toBe(true);
    expect(verifyPlatformSignature({...input,signature:sign(c.V79_PLATFORM_SHARED_SECRET)})).toBe(false);
    expect(verifyPlatformSignature({...input,signature:sign(c.V79_POS_PLATFORM_SHARED_SECRET)})).toBe(false);
    expect(verifyPlatformSignature({...input,secret:'',signature:sign(c.V79_ORG_NAME_POS_SECRET)})).toBe(false);
  });
});
