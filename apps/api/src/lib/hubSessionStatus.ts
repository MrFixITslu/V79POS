import { createHash, createHmac } from 'node:crypto';
type Identity = { hubSessionId: string; organizationId: string; scopedUserId: string };
export const validHubLineage = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function createHubSessionStatusChecker({baseUrl,secret,transport=fetch,now=Date.now}: {baseUrl:string;secret:string;transport?:typeof fetch;now?:()=>number}) {
 const url=new URL('/api/platform/session/status',baseUrl);
 if (!['http:','https:'].includes(url.protocol)||url.username||url.password||secret.length<32) throw Error('Invalid POS Hub session service configuration');
 return async ({hubSessionId,organizationId,scopedUserId}:Identity):Promise<boolean> => {
  if (!validHubLineage(hubSessionId)||typeof organizationId!=='string'||organizationId.length<5||organizationId.length>180||typeof scopedUserId!=='string'||scopedUserId.length<5||scopedUserId.length>180) return false;
  const body=JSON.stringify({product:'pos',hubSessionId,organizationId,scopedUserId});
  const timestamp=String(now());
  const signature=createHmac('sha256',secret).update(['POST',url.pathname,timestamp,createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
  try {
   const r=await transport(url,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(3500),headers:{'content-type':'application/json','x-v79-service-id':'v79-pos','x-v79-timestamp':timestamp,'x-v79-signature':signature}});
   return r.ok && (await r.json())?.active===true;
  }catch{return false}
 };
}
