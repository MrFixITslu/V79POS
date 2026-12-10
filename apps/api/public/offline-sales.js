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
