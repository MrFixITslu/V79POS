import {createHash,createHmac} from 'node:crypto';
export const EVENT_PATH='/api/platform/dashboard-events';
// One persistent dirty row per source account. A changed revision is a new event;
// an acknowledgement can never delete a newer revision. No business payload leaves the app.
export function createProducer({product,store,endpoint,secret,fetchImpl=fetch,clock=Date.now,report=()=>{}}) {
 if(!['marketing','tiquet','ffpro','academy','pos','website'].includes(product)) throw Error('Invalid source');
 if(typeof secret!=='string'||secret.length<32) throw Error('Dashboard event signing not configured');
 const url=new URL(endpoint);
 if(url.pathname!==EVENT_PATH||url.search||url.hash||url.username||url.password||
    !['http:','https:'].includes(url.protocol)) throw Error('Invalid dashboard event endpoint');
 // HTTP is restricted to internal Hub or loopback; no public cleartext delivery.
 if(url.protocol==='http:'&&!['v79-hub','127.0.0.1','localhost','::1','[::1]'].includes(url.hostname)) throw Error('Unsafe endpoint');
 let busy=false, timer, stopped=false;
 const retry=new Map();
 async function tick(){
  if(busy||stopped) return;
  busy=true;
  try {
   for(const row of await store.pending(20)){
    if(stopped) break;
    const key=row.account_ref;
    if(!row.organization_ref) continue; // linked workspaces only
    if((retry.get(key)||0)>clock()) continue;
    const body=JSON.stringify({id:row.event_id,type:'dashboard.changed',version:1,
      organizationRef:row.organization_ref,occurredAt:new Date(Number(row.changed_ms)).toISOString()});
    const timestamp=String(clock());
    const signature=createHmac('sha256',secret).update(['POST',EVENT_PATH,timestamp,
      createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
    try {
     const r=await fetchImpl(url,{method:'POST',redirect:'error',headers:{
      'content-type':'application/json','x-v79-service-id':product,
      'x-v79-timestamp':timestamp,'x-v79-signature':signature},body,signal:AbortSignal.timeout(2500)});
     if(r.status===200||r.status===202){await store.ack(key,row.event_id);retry.delete(key);}
     else {retry.set(key,clock()+(r.status===429?1000:10000));report('dashboard delivery deferred',r.status);}
    } catch {retry.set(key,clock()+5000);report('dashboard delivery unavailable');}
   }
  } catch {report('dashboard queue unavailable');}
  finally {
   busy=false;
   for(const [k,v] of retry) if(v<clock()-60000) retry.delete(k);
  }
 }
 return {tick,start(){if(timer||stopped)return;timer=setInterval(()=>void tick(),400);timer.unref?.();void tick();},
  stop(){stopped=true;clearInterval(timer);}};
}
