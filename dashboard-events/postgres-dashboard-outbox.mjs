import {createProducer} from './dashboard-producer.mjs';
const prefix=[
 `CREATE TABLE IF NOT EXISTS dashboard_change_outbox(account_ref TEXT PRIMARY KEY,event_id TEXT NOT NULL,changed_ms BIGINT NOT NULL)`,
 `CREATE OR REPLACE FUNCTION dashboard_queue_account(ref TEXT) RETURNS void LANGUAGE plpgsql AS $$
 BEGIN
 IF ref IS NOT NULL AND ref<>'' THEN
 INSERT INTO dashboard_change_outbox(account_ref,event_id,changed_ms) VALUES(ref,gen_random_uuid()::text,(extract(epoch from clock_timestamp())*1000)::bigint)
 ON CONFLICT(account_ref) DO UPDATE SET event_id=excluded.event_id,changed_ms=excluded.changed_ms;
 END IF; END $$`
];
const posTables={InventoryBalance:['tenantId','onHand','reserved','committed','quarantined','damaged','expired'],Product:['tenantId'],Location:['tenantId','active'],Sale:['tenantId','status','completedAt','total'],PurchaseOrder:['tenantId','status'],ReorderRecommendation:['tenantId','status'],Shipment:['tenantId','status','eta'],InventoryException:['tenantId','resolvedAt'],Tenant:['id','active','currency']};
const q=x=>'"'+x+'"';
function triggerDDL(table,cols,fn,args=''){
 const name='dashboard_'+table.toLowerCase();
 return [
 `DROP TRIGGER IF EXISTS ${name}_insdel ON ${q(table)}`,
 `CREATE TRIGGER ${name}_insdel AFTER INSERT OR DELETE ON ${q(table)} FOR EACH ROW EXECUTE FUNCTION ${fn}(${args})`,
 `DROP TRIGGER IF EXISTS ${name}_upd ON ${q(table)}`,
 `CREATE TRIGGER ${name}_upd AFTER UPDATE OF ${cols.map(q).join(',')} ON ${q(table)} FOR EACH ROW WHEN (${cols.map(c=>'OLD.'+q(c)+' IS DISTINCT FROM NEW.'+q(c)).join(' OR ')}) EXECUTE FUNCTION ${fn}(${args})`];
}
export async function installPgOutbox(product,db){
 const ddl=[...prefix];
 let select;
 if(product==='pos'){
 ddl.push(`CREATE OR REPLACE FUNCTION dashboard_pos_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
 IF TG_OP<>'INSERT' THEN PERFORM dashboard_queue_account(to_jsonb(OLD)->>TG_ARGV[0]); END IF;
 IF TG_OP<>'DELETE' THEN PERFORM dashboard_queue_account(to_jsonb(NEW)->>TG_ARGV[0]); END IF;
 RETURN NULL; END $$`);
 for(const [table,cols] of Object.entries(posTables)) ddl.push(...triggerDDL(table,cols,'dashboard_pos_change',table==='Tenant'?"'id'":"'tenantId'"));
 select=`SELECT o.account_ref,o.event_id,o.changed_ms::text,t.id AS organization_ref FROM dashboard_change_outbox o JOIN "Tenant" t ON t.id=o.account_ref WHERE t.active ORDER BY changed_ms LIMIT $1`;
 }else if(product==='ffpro'){
 ddl.push(`CREATE OR REPLACE FUNCTION dashboard_ffpro_data_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
 IF TG_OP<>'INSERT' THEN PERFORM dashboard_queue_account(hub_organization_id) FROM users WHERE id=OLD.user_id AND hub_finance_owner; END IF;
 IF TG_OP<>'DELETE' THEN PERFORM dashboard_queue_account(hub_organization_id) FROM users WHERE id=NEW.user_id AND hub_finance_owner; END IF;
 RETURN NULL; END $$`,
 `CREATE OR REPLACE FUNCTION dashboard_ffpro_user_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
 IF TG_OP<>'INSERT' THEN IF OLD.hub_finance_owner THEN PERFORM dashboard_queue_account(OLD.hub_organization_id); END IF; END IF;
 IF TG_OP<>'DELETE' THEN IF NEW.hub_finance_owner THEN PERFORM dashboard_queue_account(NEW.hub_organization_id); END IF; END IF;
 RETURN NULL; END $$`);
 ddl.push(...triggerDDL('user_data',['user_id','version','updated_at'],'dashboard_ffpro_data_change'));
 ddl.push(...triggerDDL('users',['hub_organization_id','hub_finance_owner'],'dashboard_ffpro_user_change'));
 // The commercial receipt ledger and project-stage records carry a trusted
 // organization_id; use only that database value for dashboard invalidation.
 ddl.push(`CREATE OR REPLACE FUNCTION dashboard_ffpro_commercial_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
 IF TG_OP<>'INSERT' THEN PERFORM dashboard_queue_account(OLD.organization_id); END IF;
 IF TG_OP<>'DELETE' THEN PERFORM dashboard_queue_account(NEW.organization_id); END IF;
 RETURN NULL; END $$`);
 for(const table of ['tiquet_project_cost_receipts','tiquet_project_commercial_stage']){
  const exists=(await db.rows('SELECT to_regclass($1) IS NOT NULL AS present',table))[0]?.present;
  if(exists)ddl.push(...triggerDDL(table,['organization_id','job_id'],'dashboard_ffpro_commercial_change'));
 }
 // In-place commercial stage revisions change the payload, not identity.
 const stageExists=(await db.rows("SELECT to_regclass('tiquet_project_commercial_stage') IS NOT NULL AS present"))[0]?.present;
 if(stageExists)ddl.push(...triggerDDL('tiquet_project_commercial_stage',['organization_id','job_id','payload'],'dashboard_ffpro_commercial_change'));

 select=`SELECT o.account_ref,o.event_id,o.changed_ms::text,o.account_ref AS organization_ref FROM dashboard_change_outbox o WHERE EXISTS(SELECT 1 FROM users u WHERE u.hub_organization_id=o.account_ref AND u.hub_finance_owner) ORDER BY changed_ms LIMIT $1`;
 }else throw Error('Unsupported PostgreSQL source');
 await db.transaction(async tx=>{for(const sql of ddl)await tx.exec(sql);});
 return {pending:n=>db.rows(select,n),ack:(account,id)=>db.exec('DELETE FROM dashboard_change_outbox WHERE account_ref=$1 AND event_id=$2',account,id)};
}
export function poolAdapter(pool){
 return {rows:async(s,...p)=>(await pool.query(s,p)).rows,exec:(s,...p)=>pool.query(s,p),
 transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const r=await fn({exec:(s,...p)=>c.query(s,p)});await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}};
}
export function prismaAdapter(prisma){
 const wrap=c=>({rows:(s,...p)=>c.$queryRawUnsafe(s,...p),exec:(s,...p)=>c.$executeRawUnsafe(s,...p)});
 return {...wrap(prisma),transaction:fn=>prisma.$transaction(c=>fn(wrap(c)),{timeout:30000,maxWait:10000})};
}
export async function startPgDashboard(product,db,env=process.env){
 if(env.V79_DASHBOARD_EVENTS_ENABLED!=='1')return;
 // Validate destination/config before touching schema.
 let store;
 const producer=createProducer({product,store:{pending:n=>store.pending(n),ack:(a,i)=>store.ack(a,i)},endpoint:env.V79_DASHBOARD_EVENT_URL,secret:env['V79_DASHBOARD_EVENT_'+product.toUpperCase()+'_SECRET'],report:(...a)=>console.warn('[dashboard]',...a)});
 store=await installPgOutbox(product,db);
 producer.start();return producer;
}
