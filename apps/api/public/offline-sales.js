// Offline cash queue contains no token or customer details. Browser storage can be cleared;
// the cashier must reconcile pending receipts before clearing site data.
const DB_NAME = 'v79-pos-offline-v1';
function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('devices', { keyPath: 'key' });
      request.result.createObjectStore('sales', { keyPath: 'clientReference' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function operation(storeName, mode, action) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const request = action(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
export function deviceKey(tenantId, registerId) {
  return `${tenantId}:${registerId}`;
}
export async function getDevice(tenantId, registerId) {
  return operation('devices', 'readonly', store => store.get(deviceKey(tenantId, registerId)));
}
function quantityUnits(value) {
  const n=Number(value),units=Math.round(n*10000);
  if(!Number.isFinite(n)||n<0||!Number.isSafeInteger(units)||Math.abs(n-units/10000)>1e-8)
    throw Error('Invalid stock allocation precision.');
  return units;
}
export async function saveDevice(record) {
  const db=await database();
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('devices','readwrite'),store=tx.objectStore('devices'),req=store.get(record.key);
      let saved,failure;
      req.onsuccess=()=>{
        try {
        const current=req.result, incoming=record.snapshot?.revision??0, present=current?.snapshot?.revision??0;
        // Do not replace a newer snapshot or thaw a frozen copy of the same one.
        if(current&&(current.deviceKey!==record.deviceKey||present>incoming))saved=current;
        else {
          // A bootstrap retry may never replenish a browser's spent allowance.
          const incomingUnits=Object.fromEntries((record.snapshot?.remainingAllocations||[]).map(r=>[r.productVariantId,quantityUnits(r.quantity)]));
          const previous=current?.remainingStockUnits;
          const remainingStockUnits=present===incoming&&incoming>0
            ? Object.fromEntries(Object.entries(incomingUnits).map(([id,n])=>[id,Math.min(n,previous?.[id]??0)]))
            : incomingUnits;
          saved={...record,remainingStockUnits,frozen:!!(current?.frozen&&present===incoming)};
        }
        store.put(saved);
        }catch(error){failure=error;tx.abort();}
      };
      tx.oncomplete=()=>resolve(saved);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(failure||tx.error||Error('Invalid offline allocation.'));
    });
  } finally {db.close();}
}
export async function claimDevice(tenantId,registerId) {
  const db=await database(), key=deviceKey(tenantId,registerId);
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('devices','readwrite'),store=tx.objectStore('devices'),req=store.get(key);
      let record;
      req.onsuccess=()=>{
        record=req.result;
        if(!record){record={key,deviceKey:crypto.randomUUID()+crypto.randomUUID(),registered:false};store.add(record);}
      };
      tx.oncomplete=()=>resolve(record);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  } finally {db.close();}
}
export async function queueCashSale(record) {
  // Cross-tab capture and freeze use the same atomic IndexedDB stores.
  const db=await database(), b=record.body;
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(['devices','sales'],'readwrite'),devices=tx.objectStore('devices'),sales=tx.objectStore('sales');
      const req=devices.get(deviceKey(record.tenantId,b.registerId));
      let failure, updated;
      req.onsuccess=()=>{
        const device=req.result,snapshot=device?.snapshot;
        if(!snapshot||device.frozen||snapshot.device?.id!==b.deviceId||
          snapshot.registerSessionId!==b.registerSessionId||snapshot.revision!==b.catalogRevision||
          snapshot.catalogueProof!==b.catalogueProof||!(Date.parse(snapshot.expiresAt)>Date.now())){
          failure=Error('Offline catalogue changed or is frozen. Reconnect before accepting cash.');tx.abort();return;
        }
        try {
          const remaining={...(device.remainingStockUnits||{})};
          for(const line of b.lines) {
            const product=snapshot.products.find(p=>p.productVariantId===line.productVariantId);
            if(!product||product.requiresExpiry||['SERIALIZED','LOT_TRACKED'].includes(product.productType))
              throw Error('Item is not eligible for offline checkout.');
            if(product.trackStock) {
              const units=quantityUnits(line.quantity);
              if(!units||units>(remaining[line.productVariantId]||0))
                throw Error('Not enough stock allocated to this offline device. Do not accept additional cash.');
              remaining[line.productVariantId]-=units;
            }
          }
          updated={...device,remainingStockUnits:remaining};
          devices.put(updated);sales.add(record);
        }catch(error){failure=error;tx.abort();}
      };
      tx.oncomplete=()=>resolve(updated);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(failure||tx.error||Error('Sale reference already queued or storage unavailable.'));
    });
  } finally {db.close();}
}
export async function freezeOfflineRegister(tenantId,registerId,sessionId,revision) {
  const db=await database();
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(['devices','sales'],'readwrite'),devices=tx.objectStore('devices'),sales=tx.objectStore('sales');
      const req=devices.get(deviceKey(tenantId,registerId));let frozen,failure;
      const fail=message=>{failure=Error(message);tx.abort();};
      req.onsuccess=()=>{
        const record=req.result;
        if(!record?.snapshot||record.snapshot.registerSessionId!==sessionId||record.snapshot.revision!==revision)
          return fail('Offline device snapshot changed. Refresh before reconciliation.');
        const pending=sales.getAll();
        pending.onsuccess=()=>{
          if(pending.result.some(row=>row.tenantId===tenantId&&row.body?.registerId===registerId))
            return fail('This browser still holds pending register sales. Sync or reconcile them first.');
          frozen={...record,frozen:true};devices.put(frozen);
        };
      };
      tx.oncomplete=()=>resolve(frozen);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(failure||tx.error||Error('Could not freeze local queue.'));
    });
  } finally {db.close();}
}
export async function pendingSales(tenantId, userId) {
  const all = await operation('sales', 'readonly', store => store.getAll());
  return all.filter(row => row.tenantId === tenantId && row.userId === userId)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}
// Only expose a boolean to the close workflow, never another cashier's sale details.
export async function hasPendingRegisterSales(tenantId, registerId) {
  const all = await operation('sales', 'readonly', store => store.getAll());
  return all.some(row => row.tenantId === tenantId && row.body?.registerId === registerId);
}
export async function markConflict(record, message) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('sales', 'readwrite');
      const store = tx.objectStore('sales');
      const request = store.get(record.clientReference);
      request.onsuccess = () => {
        const current = request.result;
        // Another tab may already have reconciled this sale; never recreate it.
        if (current && sameQueuedSale(current,record))
          store.put({ ...current, conflict: message });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
function sameQueuedSale(a,b) {
  return a?.tenantId===b?.tenantId && a?.userId===b?.userId &&
    a?.clientReference===b?.clientReference && a?.occurredAt===b?.occurredAt &&
    JSON.stringify(a?.body)===JSON.stringify(b?.body);
}
export async function removeSale(record) {
  const db=await database();
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('sales','readwrite'),store=tx.objectStore('sales');
      const req=store.get(record.clientReference);let failure;
      req.onsuccess=()=>{
        if(!req.result)return; // another tab already reconciled the same receipt
        if(!sameQueuedSale(req.result,record)){
          failure=Error('Pending sale changed; preserve both records for review.');tx.abort();return;
        }
        store.delete(record.clientReference);
      };
      tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(failure||tx.error);
    });
  } finally {db.close();}
}

// Recovery files are encrypted locally, never uploaded. Only the same verified
// cashier/workspace may restore their cash queue; the server still validates sales.
const recoveryEncoder = new TextEncoder(), recoveryDecoder = new TextDecoder();
const recoveryFormat = 'v79-pos-cash-recovery-v1';
const recoveryMaxBytes = 2 * 1024 * 1024;
async function recoveryKey(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < 16 || passphrase.length > 256)
    throw Error('Use a recovery passphrase of 16–256 characters.');
  const base = await crypto.subtle.importKey('raw', recoveryEncoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},base,
    {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
}
const bytes64 = bytes => btoa(Array.from(bytes, n => String.fromCharCode(n)).join(''));
const from64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
function validRecoveryRow(row, tenantId, userId) {
  const b = row?.body;
  const text = v => typeof v === 'string' && v.length > 0 && v.length <= 200;
  return row?.tenantId === tenantId && row.userId === userId && text(row.clientReference) &&
    typeof row.occurredAt === 'string' && Number.isFinite(Date.parse(row.occurredAt)) &&
    b?.offline === true && b.clientReference === row.clientReference && b.occurredAt === row.occurredAt &&
    [b.locationId,b.registerId,b.registerSessionId,b.deviceId].every(text) &&
    Number.isSafeInteger(b.catalogRevision) && b.catalogRevision > 0 &&
    /^[a-f0-9]{64}$/.test(b.catalogueProof || '') &&
    Object.keys(b).every(k => ['locationId','registerId','registerSessionId','deviceId','clientReference','offline','catalogRevision','catalogueProof','occurredAt','lines','payments'].includes(k)) &&
    Array.isArray(b.lines) && b.lines.length > 0 && b.lines.length <= 1000 &&
    b.lines.every(l => text(l.productVariantId) && Number.isFinite(l.quantity) && l.quantity > 0 && l.discount === 0 &&
      Object.keys(l).every(k => ['productVariantId','quantity','discount'].includes(k))) &&
    Array.isArray(b.payments) && b.payments.length === 1 && b.payments[0].method === 'CASH' &&
    Number.isFinite(b.payments[0].amount) && b.payments[0].amount > 0 &&
    Object.keys(b.payments[0]).every(k => ['method','amount'].includes(k));
}
export async function exportCashRecovery(tenantId, userId, passphrase) {
  const rows = await pendingSales(tenantId, userId);
  if (!rows.length) throw Error('No pending sales to back up.');
  if (!rows.every(row => validRecoveryRow(row, tenantId, userId)))
    throw Error('Some pending sales require operator reconciliation before portable backup.');
  const plain = recoveryEncoder.encode(JSON.stringify({tenantId,userId,rows}));
  if (plain.length > recoveryMaxBytes / 2) throw Error('Queue is too large for a recovery file. Reconcile it first.');
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await recoveryKey(passphrase,salt);
  const encrypted = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:recoveryEncoder.encode(recoveryFormat)},key,plain);
  return JSON.stringify({format:recoveryFormat,salt:bytes64(salt),iv:bytes64(iv),ciphertext:bytes64(new Uint8Array(encrypted))});
}
export async function importCashRecovery(tenantId,userId,passphrase,fileText,stillAuthorized) {
  if (typeof fileText !== 'string' || fileText.length > recoveryMaxBytes) throw Error('Recovery file is too large.');
  let data;
  try {
    const envelope = JSON.parse(fileText);
    if (envelope.format !== recoveryFormat) throw Error('format');
    const salt=from64(envelope.salt),iv=from64(envelope.iv),encrypted=from64(envelope.ciphertext);
    if(salt.length!==16||iv.length!==12) throw Error('format');
    const key=await recoveryKey(passphrase,salt);
    data=JSON.parse(recoveryDecoder.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:recoveryEncoder.encode(recoveryFormat)},key,encrypted)));
  } catch { throw Error('Recovery file could not be decrypted. Check the file and passphrase.'); }
  if(data?.tenantId!==tenantId||data.userId!==userId||!Array.isArray(data.rows)||!data.rows.length||
    data.rows.length>5000||!data.rows.every(row=>validRecoveryRow(row,tenantId,userId))||
    new Set(data.rows.map(r=>r.clientReference)).size!==data.rows.length)
    throw Error('Recovery file does not match this cashier/workspace or contains invalid sales.');
  if(!stillAuthorized()) throw Error('Workspace changed. Reopen recovery.');
  const db=await database();
  try {
    if(!stillAuthorized()) throw Error('Workspace changed. Reopen recovery.');
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(['sales','devices'],'readwrite'),store=tx.objectStore('sales'),devices=tx.objectStore('devices');
      let added=0,existing=0,failure;
      const authorized=()=>{
        if(stillAuthorized())return true;
        failure=Error('Workspace changed. No rows imported.');
        tx.abort();return false;
      };
      for(const registerId of new Set(data.rows.map(row=>row.body.registerId))) {
        const req=devices.get(deviceKey(tenantId,registerId));
        req.onsuccess=()=>{if(authorized()&&req.result)devices.put({...req.result,frozen:true});};
      }
      for(const row of data.rows) {
        const req=store.get(row.clientReference);
        req.onsuccess=()=>{
          if(!authorized())return;
          if(req.result) {
            // Never count a different receipt as a successful restore.
            if(!sameQueuedSale(req.result,row)){
              failure=Error('Recovery contains a conflicting reference. No rows imported; retain the encrypted file for review.');
              tx.abort();return;
            }
            existing++;
          } else {
            store.add({tenantId,userId,clientReference:row.clientReference,occurredAt:row.occurredAt,body:row.body,
              ...(typeof row.conflict==='string'?{conflict:row.conflict.slice(0,1000)}:{})});added++;
          }
        };
      }
      tx.oncomplete=()=>resolve({added,existing});
      tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(failure||tx.error);
    });
  } finally { db.close(); }
}
