const panel=document.getElementById('panel'),resolution=document.getElementById('resolution'),status=document.getElementById('status');
let scope=null,busy=false;
function el(tag,text){const x=document.createElement(tag);if(text!==undefined)x.textContent=text;return x;}
function field(parent,label,type='text'){const l=el('label',label+' '),i=el(type==='textarea'?'textarea':'input');if(type!=='textarea')i.type=type;l.append(i);parent.append(l);return i;}
function button(parent,text,fn){const b=el('button',text);b.type='button';b.onclick=async()=>{if(busy)return;busy=true;try{await fn();}catch(e){status.textContent=e.message||'Unavailable';}finally{busy=false;}};parent.append(b);}
async function raw(path,body){const headers=scope?{'x-v79-tenant-id':scope.tenantId,'x-v79-expected-user':scope.userId}:{};const r=await fetch(path,{credentials:'same-origin',cache:'no-store',redirect:'error',headers:{...headers,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});const j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.message||j.error||'Unavailable');return j;}
async function api(path,body){const me=await raw('/v1/me');if(!scope||me.tenantId!==scope.tenantId||me.userId!==scope.userId){panel.replaceChildren();resolution.replaceChildren();throw Error('Workspace changed. Reload and sign in again.');}return raw(path,body);}
function details(parent,value){const pre=el('pre');pre.textContent=JSON.stringify(value,null,2);pre.style.whiteSpace='pre-wrap';pre.style.overflowWrap='anywhere';parent.append(pre);}
async function showPosition(lease){
 const position=await api('/v1/sync/recovery/'+encodeURIComponent(lease.id)+'/position');panel.replaceChildren();
 panel.append(el('h2','Exact register position'),el('p','Grant expiry: '+new Date(lease.revision.expiresAt).toLocaleString()+' · No release until expiry and independent founder approval.'));
 details(panel,position);
 const incidentReference=field(panel,'Incident reference'),cashCount=field(panel,'Physical register cash counted','number'),cashEvidence=field(panel,'Cash count evidence','textarea'),stockEvidence=field(panel,'Physical stock and isolation evidence','textarea'),postedSalesEvidence=field(panel,'Independent already-posted sale evidence and attempts to recover original signed queue','textarea');
 const fields=position.reservations.map(r=>{const i=field(panel,r.productVariantId+' — physically recovered (remaining reservation '+r.quantity+')','number');i.min='0';i.max=r.quantity;i.step='0.0001';return {id:r.productVariantId,i};});
 button(panel,'Propose incident and disable lost device',async()=>{
  if(!confirm('Confirm irrecoverable device/queue after recovery attempts, independent evidence and physical counts. This disables online device replay and leaves stock reserved.'))return;
  if(!cashCount.value||fields.some(f=>f.i.value===''))throw Error('Enter every physical count explicitly, including zero.');
  const r=await api('/v1/sync/recovery/propose',{leaseId:lease.id,incidentReference:incidentReference.value,cashCount:Number(cashCount.value),cashEvidence:cashEvidence.value,stockEvidence:stockEvidence.value,postedSalesEvidence:postedSalesEvidence.value,recovered:fields.map(f=>({productVariantId:f.id,quantity:Number(f.i.value)}))});
  showIncident(r);status.textContent='Incident recorded. Device disabled. No stock or cash adjusted.';
 });
 button(panel,'Refresh obligations',load);
}
function showIncident(r){resolution.replaceChildren();resolution.append(el('h2','Exact recovery incident'));details(resolution,r);
 const approval=field(resolution,'Paste founder approval receipt after independent review','textarea');
 button(resolution,'Resolve exact approved incident',async()=>{if(!confirm('Apply exact approved stock compensation and record cash variance? This does not create a sale.'))return;
  const a=JSON.parse(approval.value),receipt=await api('/v1/sync/recovery/'+encodeURIComponent(r.id)+'/resolve',a);
  if(receipt.ok!==true||receipt.incidentId!==r.id||receipt.approvalId!==a.approvalId)throw Error('Resolution receipt mismatch; reconcile before retry.');
  approval.value='';resolution.replaceChildren();details(resolution,receipt);status.textContent='Exact compensation receipt recorded.';await load();
 });
}
async function load(){const {obligations}=await api('/v1/sync/recovery/obligations');panel.replaceChildren();panel.append(el('h2','Unreconciled obligations'));
 for(const l of obligations){const row=el('p',l.device.name+' · '+l.id+' · '+(l.device.active?'Active device':'Disabled device'));button(row,'Review position',()=>showPosition(l));panel.append(row);}
 if(!obligations.length)panel.append(el('p','No visible unreconciled obligations.'));
 const id=field(panel,'Existing incident ID');button(panel,'Load exact incident',async()=>showIncident(await api('/v1/sync/recovery/'+encodeURIComponent(id.value.trim())+'/incident')));
}
async function init(){scope=await raw('/v1/me');if(scope.lostDeviceRecoveryEnabled!==true||!scope.permissions?.some(p=>p==='*'||p==='devices.manage'))throw Error('Recovery pilot or manager permission unavailable');await load();}
init().catch(e=>status.textContent=e.message);
window.addEventListener('pagehide',()=>{scope=null;panel.replaceChildren();resolution.replaceChildren();});
