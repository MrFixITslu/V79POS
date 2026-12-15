import {retailIntegrationEnabled,processRetailDeliveryBatch} from './lib/retail-integration.js';
import { config } from './lib/config.js';
import { prisma } from './lib/prisma.js';
import { recalculateTenant } from './modules/replenishment/service.js';
import { processOutboxBatch } from './lib/outbox-delivery.js';
import { runRetentionCleanup } from './lib/retention.js';
import { refreshExpiryAlerts } from './modules/inventory/expiry.js';

let running = false;
let lastRetentionDay = '';
async function cycle() {
  if (running) return;
  running = true;
  try {
    const tenants = await prisma.tenant.findMany({ where: { active: true }, select: { id: true, slug: true } });
    const outbox = await processOutboxBatch();
    if (outbox.events) console.info(`[outbox] events=${outbox.events} delivered=${outbox.delivered} failed=${outbox.failed}`);
    const now = new Date();
    const retentionDay = now.toISOString().slice(0, 10);
    if (now.getUTCHours() === 3 && retentionDay !== lastRetentionDay) {
      const cleaned = await runRetentionCleanup();
      lastRetentionDay = retentionDay;
      console.info('[retention]', cleaned);
    }
    for (const tenant of tenants) {
      try {
        const rows = await recalculateTenant(tenant.id);
        const expiryAlerts = await refreshExpiryAlerts(tenant.id);
        console.info(`[replenishment] tenant=${tenant.slug} recommendations=${rows.length} expiryAlerts=${expiryAlerts}`);
      } catch (error) {
        console.error(`[replenishment] tenant=${tenant.slug} failed`, error);
      }
    }
  } finally {
    running = false;
  }
}

await cycle();
const interval = setInterval(cycle, config.REPLENISHMENT_INTERVAL_MINUTES * 60_000);
let retailRunning:Promise<void>|null=null;
function retailTick(){
 if(!retailIntegrationEnabled||retailRunning)return;
 retailRunning=processRetailDeliveryBatch().then(r=>{if(r.attempted)console.info('[retail-delivery]',r)}).catch(()=>console.error('[retail-delivery] batch unavailable')).finally(()=>{retailRunning=null});
}
const retailInterval=retailIntegrationEnabled?setInterval(retailTick,30000):null;
retailTick();

async function close() {
  clearInterval(interval);
  if(retailInterval)clearInterval(retailInterval);
  if(retailRunning)await retailRunning;
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGTERM', close);
process.on('SIGINT', close);
