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
export async function saveDevice(record) {
  return operation('devices', 'readwrite', store => store.put(record));
}
export async function queueCashSale(record) {
  // The reference is the IndexedDB primary key; never overwrite a pending sale.
  if (await operation('sales', 'readonly', store => store.get(record.clientReference)))
    throw Error('This sale reference is already queued. Reconcile it before creating another sale.');
  return operation('sales', 'readwrite', store => store.add(record));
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
        if (current && current.tenantId === record.tenantId && current.userId === record.userId)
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
export async function removeSale(clientReference) {
  return operation('sales', 'readwrite', store => store.delete(clientReference));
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
      const tx=db.transaction('sales','readwrite'),store=tx.objectStore('sales');
      let added=0,existing=0;
      for(const row of data.rows) {
        const req=store.get(row.clientReference);
        req.onsuccess=()=>{
          if(req.result) {
            // Never replace a pending record. A collision is retained for review.
            existing++;
          } else {
            store.add({tenantId,userId,clientReference:row.clientReference,occurredAt:row.occurredAt,body:row.body,
              ...(typeof row.conflict==='string'?{conflict:row.conflict.slice(0,1000)}:{})});added++;
          }
        };
      }
      tx.oncomplete=()=>resolve({added,existing});
      tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  } finally { db.close(); }
}
