import {describe,it,expect,vi} from 'vitest';
import {createHash,createHmac} from 'node:crypto';
import {createHubSessionStatusChecker} from './hubSessionStatus.js';
const secret='isolated-pos-session-test-secret-123456';
const identity={hubSessionId:'a'.repeat(64),organizationId:'qa-org-a',scopedUserId:'qa-user-a'};
describe('POS signed Hub lineage contract',()=>{
 it('signs exact payload, does not cache, and rejects revocation',async()=>{
  let active=true;
  const transport=vi.fn(async(url:any,opts:any)=>{
   expect(url.pathname).toBe('/api/platform/session/status');
   expect(opts.redirect).toBe('error');
   expect(JSON.parse(opts.body)).toEqual({product:'pos',...identity});
   expect(opts.headers['x-v79-service-id']).toBe('v79-pos');
   const expected=createHmac('sha256',secret).update(['POST',url.pathname,opts.headers['x-v79-timestamp'],createHash('sha256').update(opts.body).digest('hex')].join('\n')).digest('hex');
   expect(opts.headers['x-v79-signature']).toBe(expected);
   return {ok:true,json:async()=>({active})} as Response;
  });
  const check=createHubSessionStatusChecker({baseUrl:'http://hub.internal:3040',secret,transport:transport as any});
  expect(await check(identity)).toBe(true);active=false;
  expect(await check(identity)).toBe(false);expect(transport).toHaveBeenCalledTimes(2);
 });
 it('denies malformed lineage without a service request',async()=>{
  const transport=vi.fn();const check=createHubSessionStatusChecker({baseUrl:'http://hub.internal:3040',secret,transport:transport as any});
  expect(await check({...identity,hubSessionId:'bad'})).toBe(false);expect(transport).not.toHaveBeenCalled();
 });
 it('denies invalid responses, HTTP errors, and transport failures',async()=>{
  const transport=vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({active:'true'})}).mockResolvedValueOnce({ok:false}).mockRejectedValueOnce(new Error('offline'));
  const check=createHubSessionStatusChecker({baseUrl:'http://hub.internal:3040',secret,transport:transport as any});
  for(let i=0;i<3;i++)expect(await check(identity)).toBe(false);
 });
});
