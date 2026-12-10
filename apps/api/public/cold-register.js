const $=id=>document.getElementById(id),status=$('status'),controls=$('controls'),view=$('register');
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true});
const b64=b=>btoa(Array.from(new Uint8Array(b),x=>String.fromCharCode(x)).join('')).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
const un64=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4)),c=>c.charCodeAt(0));
const hash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(v))),n=>n.toString(16).padStart(2,'0')).join('');
const money=n=>Math.round((n+Number.EPSILON)*100)/100;
const units=n=>{const q=Number(n),u=Math.round(q*10000);if(!Number.isFinite(q)||q<0||!Number.isSafeInteger(u)||Math.abs(q-u/10000)>1e-8)throw Error('Invalid stock quantity');return u;};
const aad=enc.encode('v79-pos-cold-vault-v1');
let record=null,secret=null,data=null,busy=false,releaseLock=null,lockTask=null,onlineMe=null;
function msg(t,error=false){status.textContent=t;status.className=error?'error':'';}
function el(tag,text){const x=document.createElement(tag);if(text!==undefined)x.textContent=text;return x;}
function button(parent,text,fn){const b=el('button',text);b.type='button';b.disabled=busy;b.addEventListener('click',()=>run(fn));parent.append(b);return b;}
function input(parent,label,type='text'){const l=el('label',label+' '),i=el('input');i.type=type;l.append(i);parent.append(l);return i;}
function select(parent,label,items){const l=el('label',label+' '),s=el('select');for(const [id,name] of items){const o=el('option',name);o.value=id;s.append(o);}l.append(s);parent.append(l);return s;}
function db(){return new Promise((resolve,reject)=>{const r=indexedDB.open('v79-pos-cold-vault-v1',1);r.onupgradeneeded=()=>r.result.createObjectStore('vault');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
async function read(){const d=await db();try{return await new Promise((ok,fail)=>{const t=d.transaction('vault'),r=t.objectStore('vault').get('current');t.oncomplete=()=>ok(r.result||null);t.onerror=()=>fail(t.error);});}finally{d.close();}}
async function cas(expected,next){const d=await db();try{return await new Promise((ok,fail)=>{const t=d.transaction('vault','readwrite'),s=t.objectStore('vault'),r=s.get('current');let err;
 r.onsuccess=()=>{if((r.result?.rev??null)!==expected){err=Error('Vault changed in another tab. Lock and unlock again; no new cash receipt saved.');t.abort();return;}s.put(next,'current');};
 t.oncomplete=()=>ok();t.onerror=()=>fail(t.error);t.onabort=()=>fail(err||t.error);});}finally{d.close();}}
async function archiveReconciled(){
 if(!data?.reconciled||data.queue.length||!record||!releaseLock)throw Error('Confirmed empty and reconciled vault required');
 await checkOnline();
 if(!confirm('Archive this reconciled encrypted vault and permit a new enrollment?'))return;
 const d=await db();
 try{await new Promise((ok,fail)=>{const t=d.transaction('vault','readwrite'),s=t.objectStore('vault'),r=s.get('current');
  r.onsuccess=()=>{if(r.result?.rev!==record.rev){t.abort();return;}s.add(record,'archive:'+crypto.randomUUID());s.delete('current');};
  t.oncomplete=ok;t.onerror=()=>fail(t.error);t.onabort=()=>fail(t.error||Error('Vault changed'));
 });}finally{d.close();}
 lock();msg('Reconciled vault archived. Prepare a new grant while online.');
}
async function derive(pass,salt){if(typeof pass!=='string'||pass.length<16||pass.length>256)throw Error('Use a unique offline passphrase of 16–256 characters.');
 const base=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']);
 return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
async function box(key,bytes){const iv=crypto.getRandomValues(new Uint8Array(12));return {iv:b64(iv),cipher:b64(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,bytes))};}
async function unbox(key,value){return crypto.subtle.decrypt({name:'AES-GCM',iv:un64(value.iv),additionalData:aad},key,un64(value.cipher));}
async function persist(next){
 if(!record||!secret||!releaseLock)throw Error('Vault locked');
 const inner=await box(secret,enc.encode(JSON.stringify(next))),outer=await box(record.deviceCipher,enc.encode(JSON.stringify(inner)));
 const candidate={...record,rev:record.rev+1,outer};
 await cas(record.rev,candidate);record=candidate;data=next;
}
async function hold(){
 if(!navigator.locks?.request)throw Error('This browser lacks exclusive device-lock support. Use normal online POS.');
 if(releaseLock)return;
 await new Promise((ok,fail)=>{
  lockTask=navigator.locks.request('v79-pos-cold-exclusive',{ifAvailable:true},async lock=>{
   if(!lock){fail(Error('Another tab has this register unlocked.'));return;}
   await new Promise(resolve=>{releaseLock=resolve;ok();});
  }).catch(fail);
 });
}
function lock(){data=null;secret=null;record=null;onlineMe=null;view.replaceChildren();releaseLock?.();releaseLock=null;void showLocked();}
async function run(fn){if(busy)return;busy=true;controls.querySelectorAll('button').forEach(b=>b.disabled=true);view.querySelectorAll('button').forEach(b=>b.disabled=true);
 try{await fn();}catch(e){msg(e instanceof Error?e.message:'Operation unavailable',true);}finally{busy=false;if(document.visibilityState==='hidden'&&data){lock();return;}controls.querySelectorAll('button').forEach(b=>b.disabled=false);view.querySelectorAll('button').forEach(b=>b.disabled=false);}}
async function api(path,body){const expected=data||onlineMe,headers=expected?{'x-v79-tenant-id':expected.tenantId,'x-v79-expected-user':expected.userId}:{};const r=await fetch(path,{credentials:'same-origin',cache:'no-store',redirect:'error',headers:{...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
 const result=await r.json().catch(()=>({}));if(!r.ok)throw Error(result.message||result.error||'Online verification required');return result;}
async function checkOnline(){const me=await api('/v1/me');if(data&&(me.tenantId!==data.tenantId||me.userId!==data.userId))throw Error('Original enrolled cashier and workspace required');return me;}
async function verifyGrant(token,digest,key){
 if(typeof token!=='string'||token.length>500000||await hash(token)!==digest)throw Error('Grant integrity mismatch');
 const [payload,sig,...extra]=token.split('.');if(extra.length||!payload||!sig)throw Error('Invalid grant');
 const pk=await crypto.subtle.importKey('spki',un64(key),{name:'Ed25519'},false,['verify']);
 if(!await crypto.subtle.verify('Ed25519',pk,un64(sig),enc.encode(payload)))throw Error('Grant signature invalid');
 const g=JSON.parse(dec.decode(un64(payload)));
 if(g.version!==1||g.devicePublicKey!==record.publicKey||g.tenantId!==data.tenantId||g.userId!==data.userId||g.registerId!==data.registerId||g.locationId!==data.locationId||
  !Number.isFinite(Date.parse(g.issuedAt))||!Number.isFinite(Date.parse(g.expiresAt))||Date.parse(g.expiresAt)<=Date.parse(g.issuedAt)||Date.parse(g.expiresAt)-Date.parse(g.issuedAt)>14400000||!Array.isArray(g.allocations)||!Array.isArray(g.products))throw Error('Grant scope mismatch');
 return g;
}
async function sign(domain,digest,value){return b64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},record.signingKey,enc.encode(JSON.stringify([domain,digest,value]))));}
async function enrol(){
 await checkOnline();
 const d=data;
 const device=await api('/v1/devices',{name:'Cold offline register',deviceKey:d.deviceKey,locationId:d.locationId,registerId:d.registerId});
 if(device.tenantId!==d.tenantId||device.locationId!==d.locationId||device.registerId!==d.registerId)throw Error('Device scope mismatch');
 const response=await api('/v1/sync/bootstrap',{deviceKey:d.deviceKey,allocations:d.requested,coldPublicKey:record.publicKey});
 const g=await verifyGrant(response.coldGrant,response.coldGrantDigest,response.serverPublicKey);
 if(g.deviceId!==device.id||g.registerSessionId!==d.registerSessionId)throw Error('Device session mismatch');
 // The pending enrollment is persisted before sending the request. A lost
 // response can recover the same grant; never reset an existing spent vault.
 await persist({...d,grant:g,token:response.coldGrant,digest:response.coldGrantDigest,serverPublicKey:response.serverPublicKey,
  remaining:Object.fromEntries(g.allocations.map(r=>[r.productVariantId,units(r.quantity)])),queue:[],lastClock:Date.now(),frozen:false});
 msg('Offline grant enrolled. Verify offline reload before accepting cash.');render();
}
async function setup(me,register,requested,pass){
 await hold();if(await read())throw Error('Existing vault must be reconciled before enrolling another.');
 const live=await checkOnline();if(live.userId!==me.userId||live.tenantId!==me.tenantId)throw Error('Workspace changed');
 const kp=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
 const deviceCipher=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const salt=crypto.getRandomValues(new Uint8Array(16));secret=await derive(pass,salt);
 const initial={tenantId:me.tenantId,userId:me.userId,registerId:register.id,locationId:register.locationId,registerSessionId:register.sessions[0].id,
  deviceKey:crypto.randomUUID()+crypto.randomUUID(),requested,grant:null,queue:[],frozen:false,lastClock:Date.now()};
 const inner=await box(secret,enc.encode(JSON.stringify(initial))),outer=await box(deviceCipher,enc.encode(JSON.stringify(inner)));
 const next={rev:1,salt:b64(salt),signingKey:kp.privateKey,publicKey:b64(await crypto.subtle.exportKey('spki',kp.publicKey)),deviceCipher,outer};
 await cas(null,next);record=next;data=initial;renewIdle();render();await enrol();
}
async function unlock(pass){
 await hold();
 try{record=await read();if(!record)throw Error('No enrolled vault');secret=await derive(pass,un64(record.salt));
  data=JSON.parse(dec.decode(await unbox(secret,JSON.parse(dec.decode(await unbox(record.deviceCipher,record.outer))))));
  if(data.grant){const verified=await verifyGrant(data.token,data.digest,data.serverPublicKey);if(JSON.stringify(verified)!==JSON.stringify(data.grant))throw Error('Stored grant changed');}
  renewIdle();render();msg('Vault unlocked. Offline capture is limited to the signed grant.');
 }catch{lock();throw Error('Unable to unlock this device vault. Check passphrase and browser support.');}
}
function canCapture(){
 if(!data?.grant||data.frozen||data.reconciled)return false;
 const now=Date.now(),g=data.grant;
 return now>=data.lastClock&&now>=Date.parse(g.issuedAt)&&now<Date.parse(g.expiresAt)&&data.queue.length<500;
}
async function capture(lines,paid,estimated){
 if(!canCapture())throw Error('Grant expired, frozen, clock moved backwards or queue full. Reconnect.');
 const g=data.grant,remaining={...data.remaining},occurredAt=new Date().toISOString();
 if(!lines.length||!Number.isFinite(paid)||paid<=0||money(paid)!==paid||!Number.isSafeInteger(Math.round(paid*100))||
   !Number.isFinite(estimated)||estimated<0||!Number.isSafeInteger(Math.round(estimated*100))||paid<estimated)throw Error('Verify exact cash amount and total.');
 for(const l of lines){const u=units(l.quantity);if(!u||u>(remaining[l.productVariantId]||0))throw Error('Insufficient reserved stock');remaining[l.productVariantId]-=u;}
 const body={locationId:g.locationId,registerId:g.registerId,registerSessionId:g.registerSessionId,deviceId:g.deviceId,clientReference:crypto.randomUUID(),
  offline:true,catalogRevision:g.revision,catalogueProof:g.catalogueProof,occurredAt,lines,payments:[{method:'CASH',amount:paid}]};
 const fp=await hash(JSON.stringify(['offline-cash-v1',g.tenantId,g.userId,g.locationId,g.registerId,g.registerSessionId,g.deviceId,body.clientReference,g.revision,
  occurredAt,lines.map(l=>[l.productVariantId,l.quantity]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0),[paid]]));
 body.coldSignature=await sign('v79-pos-cold-receipt-v1',data.digest,fp);
 if(!canCapture())throw Error('Grant expired during capture; do not issue receipt.');
 await persist({...data,remaining,queue:[...data.queue,body],lastClock:Date.now()});
 msg('Pending cash receipt saved durably: '+body.clientReference+' · total '+g.currency+' '+estimated.toFixed(2)+' · change '+(paid-estimated).toFixed(2)+'. Not yet posted.');render();
}
async function sync(){
 await checkOnline();
 while(data.queue.length){
  const b=data.queue[0];await checkOnline();
  const receipt=await api('/v1/sales',b);
  if(!receipt?.id||receipt.tenantId!==data.tenantId||receipt.createdBy!==data.userId||receipt.clientReference!==b.clientReference||
    receipt.registerId!==b.registerId||receipt.registerSessionId!==b.registerSessionId||receipt.deviceId!==b.deviceId||receipt.offline!==true)
   throw Error('Receipt mismatch; queue retained for manual reconciliation.');
  await persist({...data,queue:data.queue.slice(1),lastClock:Math.max(data.lastClock,Date.now())});
 }
 msg('All queued receipts accepted by server. Reconcile before closing.');render();
}
async function reconcile(){
 if(!data.grant||data.queue.length)throw Error('Sync all pending receipts first');
 await checkOnline();
 if(!data.frozen)await persist({...data,frozen:true,lastClock:Math.max(data.lastClock,Date.now())});
 const g=data.grant,coldSignature=await sign('v79-pos-cold-close-v1',data.digest,g.registerSessionId);
 const r=await api('/v1/sync/reconcile-register',{deviceKey:data.deviceKey,catalogRevision:g.revision,registerSessionId:g.registerSessionId,catalogueProof:g.catalogueProof,queueFrozenAndEmpty:true,coldSignature});
 if(r.ok!==true||r.state!=='reconciled'||r.deviceId!==g.deviceId||r.registerSessionId!==g.registerSessionId||r.catalogRevision!==g.revision)throw Error('Reconciliation receipt mismatch. Vault stays frozen.');
 await persist({...data,reconciled:true});msg('Device obligation reconciled. Register closure remains an online action.');render();
}
async function backup(){
 if(!data?.grant||!data.queue.length)throw Error('No pending receipts');
 // Portable encrypted copy excludes nonextractable device keys. The same
 // authenticated cashier may replay the exact already-signed receipts online.
 const payload={format:'v79-pos-cold-signed-recovery-v1',tenantId:data.tenantId,userId:data.userId,rows:data.queue};
 const encrypted=await box(secret,enc.encode(JSON.stringify(payload)));
 const file=JSON.stringify({format:payload.format,salt:record.salt,...encrypted});
 const u=URL.createObjectURL(new Blob([file],{type:'application/json'}));const a=el('a');a.href=u;a.download='v79-cold-cash-recovery.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);msg('Encrypted signed receipt copy exported. Keep passphrase separately.');
}
async function restorePortable(file,pass){
 if(!file||file.size>3000000)throw Error('Select a bounded encrypted recovery file');
 const envelope=JSON.parse(await file.text());if(envelope.format!=='v79-pos-cold-signed-recovery-v1')throw Error('Wrong recovery format');
 const k=await derive(pass,un64(envelope.salt));const p=JSON.parse(dec.decode(await unbox(k,envelope)));
 const me=await api('/v1/me');if(p.format!==envelope.format||p.tenantId!==me.tenantId||p.userId!==me.userId||!Array.isArray(p.rows)||p.rows.length>500)throw Error('Recovery identity mismatch');
 onlineMe=me;let accepted=0;
 for(const b of p.rows){
  const current=await api('/v1/me');if(current.tenantId!==p.tenantId||current.userId!==p.userId)throw Error('Workspace changed; retain original file');
  if(b.offline!==true||typeof b.coldSignature!=='string'||!Array.isArray(b.payments)||b.payments.length!==1||b.payments[0].method!=='CASH')throw Error('Invalid recovery receipt');
  const r=await api('/v1/sales',b);
  if(!r?.id||r.createdBy!==p.userId||r.tenantId!==p.tenantId||r.clientReference!==b.clientReference||r.deviceId!==b.deviceId||r.registerSessionId!==b.registerSessionId)throw Error('Receipt mismatch; keep file');
  accepted++;
 }
 msg(accepted+' exact signed receipts accepted. Keep original recovery file until register/device reconciliation. No device re-enrolment performed.');
}
function render(){
 controls.replaceChildren();view.replaceChildren();
 button(controls,'Lock',async()=>lock());
 if(!data.grant){button(controls,'Retry exact enrollment online',enrol);return;}
 const g=data.grant;
 view.append(el('p','Grant expires '+new Date(g.expiresAt).toLocaleString('en-LC')+' · '+data.queue.length+' pending · '+(data.reconciled?'Reconciled':data.frozen?'Frozen':canCapture()?'Cash capture ready':'Capture unavailable')));
 if(data.queue.length){button(view,'Sync pending receipts online',sync);button(view,'Export encrypted signed receipts',backup);}
 if(!data.reconciled&&!data.queue.length)button(view,'Freeze and reconcile online',reconcile);
 if(data.reconciled)button(view,'Archive reconciled vault',archiveReconciled);
 if(!canCapture())return;
 const fields=[];
 for(const p of g.products){
  const available=(data.remaining[p.id]||0)/10000;if(!available)continue;
  const i=input(view,p.name+' · '+g.currency+' '+p.price+' · reserved '+available,'number');
  i.min='0';i.max=String(available);i.step='0.0001';i.value='0';fields.push({p,i});
 }
 const total=el('p','Total: '+g.currency+' 0.00');view.append(total);
 const paid=input(view,'Cash received','number');paid.min='0';paid.step='0.01';
 const calculate=()=>{
  const lines=fields.map(({p,i})=>{
   if(i.validity.badInput)throw Error('Invalid stock quantity');
   const quantity=Number(i.value),n=units(quantity);
   if(n>(data.remaining[p.id]||0))throw Error('Insufficient reserved stock');
   return {productVariantId:p.id,quantity,discount:0};
  }).filter(l=>l.quantity>0);
  const value=money(lines.reduce((sum,l)=>{
   const p=g.products.find(p=>p.id===l.productVariantId),price=Number(p.price),tax=Number(p.tax);
   if(!Number.isFinite(price)||price<0||!Number.isFinite(tax))throw Error('Invalid catalogue price');
   const net=price*l.quantity;return sum+money(net+net*Math.max(0,tax));
  },0));
  if(!Number.isFinite(value)||!Number.isSafeInteger(Math.round(value*100)))throw Error('Invalid cash total');
  total.textContent='Total: '+g.currency+' '+value.toFixed(2);return {lines,value};
 };
 fields.forEach(f=>f.i.addEventListener('input',()=>{try{calculate();}catch(e){total.textContent=e.message;}}));
 button(view,'Record received cash',async()=>{
  if(!canCapture())throw Error('Grant unavailable. Do not accept cash.');
  const {lines,value}=calculate(),amount=Number(paid.value);
  if(!lines.length||paid.validity.badInput||!Number.isFinite(amount)||amount<=0||money(amount)!==amount||
    !Number.isSafeInteger(Math.round(amount*100))||amount<value)throw Error('Enter valid reserved quantities and cash received before confirmation.');
  if(!window.confirm('Confirm physical cash received and stock handed over for '+g.currency+' '+value.toFixed(2)+'?'))return;
  await capture(lines,amount,value);
 });
}
async function showLocked(){
 controls.replaceChildren();view.replaceChildren();const stored=await read();
 if(stored){const pass=input(controls,'Offline passphrase','password');button(controls,'Unlock enrolled device',async()=>{const v=pass.value;pass.value='';await unlock(v);});}
 else button(controls,'Prepare online',async()=>{
  if(!isSecureContext||!navigator.serviceWorker||!navigator.locks||!crypto.subtle)throw Error('Secure browser and offline device locking required');
  await navigator.serviceWorker.register('/cold/sw.js',{scope:'/cold/'});await navigator.serviceWorker.ready;
  // Check the actual public-key verification algorithm before allocating stock.
  await crypto.subtle.generateKey('Ed25519',false,['sign','verify']);
  onlineMe=await api('/v1/me');if(onlineMe.coldRestartEnabled!==true)throw Error('Cold restart pilot disabled');if(!onlineMe.permissions?.includes('*')&&!onlineMe.permissions?.includes('devices.manage'))throw Error('Manager allocation permission required');
  const [{registers},{products}]=await Promise.all([api('/v1/registers'),api('/v1/products')]);
  const opened=registers.filter(r=>r.sessions?.length);if(!opened.length)throw Error('Open a register online first');
  controls.replaceChildren();const selected=select(controls,'Open register',opened.map(r=>[r.id,r.name]));
  const rows=products.filter(p=>!['SERIALIZED','LOT_TRACKED'].includes(p.productType)).flatMap(p=>p.variants.filter(v=>v.trackStock&&!v.requiresExpiry).map(v=>({id:v.id,name:p.name+' — '+v.name})));
  const fields=rows.slice(0,100).map(p=>({p,i:input(controls,p.name+' physically reserved quantity','number')}));fields.forEach(f=>{f.i.min='0';f.i.step='0.0001';});
  const pass=input(controls,'Unique offline passphrase (minimum 16 characters)','password'),confirm=input(controls,'Repeat passphrase','password');
  button(controls,'Enrol this device and reserve stock',async()=>{
   if(pass.value!==confirm.value)throw Error('Passphrases differ');
   const requested=fields.map(f=>({productVariantId:f.p.id,quantity:Number(f.i.value||0)})).filter(x=>x.quantity>0);
   if(!requested.length)throw Error('Allocate physically segregated stock first');
   const r=opened.find(r=>r.id===selected.value);const v=pass.value;pass.value='';confirm.value='';
   try{await setup(onlineMe,r,requested,v);}catch(e){if(!data)lock();else render();throw e;}
  });
 });
 const file=input(controls,'Restore signed receipts online (encrypted file)','file'),recover=input(controls,'Recovery passphrase','password');
 button(controls,'Replay encrypted recovery',async()=>{const p=recover.value;recover.value='';await restorePortable(file.files?.[0],p);});
}
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden'&&!busy&&data)lock();});
let idle;function renewIdle(){clearTimeout(idle);idle=setTimeout(()=>{if(data&&!busy)lock();else if(data)renewIdle();},5*60*1000);}
window.addEventListener('pointerdown',renewIdle);window.addEventListener('keydown',renewIdle);
window.addEventListener('pagehide',()=>{data=null;secret=null;record=null;releaseLock?.();releaseLock=null;});
window.addEventListener('beforeunload',e=>{if(busy){e.preventDefault();e.returnValue='';}});
showLocked().catch(e=>msg(e.message,true));
