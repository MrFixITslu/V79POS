import {Prisma} from '@prisma/client';
import {randomUUID} from 'node:crypto';
import {prisma} from './prisma.js';
import {assertSafeWebhookUrl} from './safe-webhook-url.js';
import {parseRetailConfig,minor,businessDate,event,saleBasis,buildSaleData,buildRefundData,RetailHold,digest,sign,verifyAcknowledgement,type RetailConfig,type RetailEvent,type Recipient,type SaleBasisLine} from './retail-projection.js';
const configurations=parseRetailConfig(process.env);
export const retailIntegrationEnabled=configurations.size>0;
type Tx=Prisma.TransactionClient;
type Source={kind:'sale'|'refund';id:string;originalSaleId:string|null;tenantId:string;currency:string;at:Date;total:Prisma.Decimal;basis:SaleBasisLine[]|null;finance:RetailEvent|null;financeReason:string|null;date:string|null;gross:string|null};
type Rollup={revision:number;sale_count:number;refund_count:number;gross_sales_minor:string;refunds_minor:string};
function hold(e:unknown){if(e instanceof RetailHold)return e.code;throw e}
async function enqueue(tx:Tx,e:RetailEvent,recipient:Recipient,stream:string){
 const raw=JSON.stringify(e);
 await tx.$executeRaw`INSERT INTO pos_retail_delivery(tenant_id,recipient,stream_key,event_id,payload,sha256) VALUES(${e.tenantId},${recipient},${stream},${e.eventId},${raw},${digest(raw)})`;
}
async function capture(tx:Tx,c:RetailConfig,s:Source){
 let marketingState='disabled',marketingReason:string|null=null;
 if(c.marketing){marketingState=s.gross!==null&&s.date!==null&&['XCD','USD'].includes(s.currency)?'queued':'held';if(marketingState==='held')marketingReason='AGGREGATE_SOURCE_FACTS_UNRECONCILED'}
 const financeState=c.finance?(s.finance?'queued':'held'):'disabled';
 await tx.$executeRaw`INSERT INTO pos_retail_source_capture(tenant_id,kind,source_id,original_sale_id,occurred_at,business_date,currency,gross_minor,sale_basis,finance_state,finance_reason,marketing_state,marketing_reason) VALUES(${s.tenantId},${s.kind},${s.id},${s.originalSaleId},${s.at},${s.date}::date,${s.currency},${s.gross},${s.basis?JSON.stringify(s.basis):null}::jsonb,${financeState},${c.finance?s.financeReason:null},${marketingState},${marketingReason})`;
 if(s.finance&&c.finance)await enqueue(tx,s.finance,'ffpro-retail',s.originalSaleId||s.id);
 if(marketingState==='queued'&&s.gross!==null&&s.date!==null){
  const sale=s.kind==='sale';
  const roll=(await tx.$queryRaw<Rollup[]>`INSERT INTO pos_retail_marketing_rollup(tenant_id,currency,business_date,revision,sale_count,refund_count,gross_sales_minor,refunds_minor) VALUES(${s.tenantId},${s.currency},${s.date}::date,1,${sale?1:0},${sale?0:1},${sale?s.gross:'0'}::numeric,${sale?'0':s.gross}::numeric) ON CONFLICT(tenant_id,currency,business_date) DO UPDATE SET revision=pos_retail_marketing_rollup.revision+1,sale_count=pos_retail_marketing_rollup.sale_count+excluded.sale_count,refund_count=pos_retail_marketing_rollup.refund_count+excluded.refund_count,gross_sales_minor=pos_retail_marketing_rollup.gross_sales_minor+excluded.gross_sales_minor,refunds_minor=pos_retail_marketing_rollup.refunds_minor+excluded.refunds_minor RETURNING revision,sale_count,refund_count,gross_sales_minor::text,refunds_minor::text`)[0];
  const stream=JSON.stringify([s.date,s.currency]);
  const e=event(s.tenantId,'pos.retail.daily-summary.v1',stream+':'+roll.revision,s.at,{businessDate:s.date,currency:s.currency,revision:roll.revision,saleCount:roll.sale_count,refundCount:roll.refund_count,grossSalesMinor:roll.gross_sales_minor,refundsMinor:roll.refunds_minor});
  await enqueue(tx,e,'marketing-retail',stream);
 }
}
function facts(total:Prisma.Decimal,at:Date,zone:string){let date:string|null=null,gross:string|null=null;try{date=businessDate(at,zone);gross=minor(total)}catch(e){hold(e)}return {date,gross}}
export async function captureRetailSale(tx:Tx,tenantId:string,saleId:string){
 const c=configurations.get(tenantId);if(!c)return;
 const sale=await tx.sale.findFirst({where:{id:saleId,tenantId,status:'COMPLETED'},include:{lines:{include:{productVariant:{select:{trackStock:true}}}},payments:true}});
 const tenant=await tx.tenant.findFirst({where:{id:tenantId,active:true},select:{timezone:true,currency:true}});
 if(!sale||!sale.completedAt||!tenant)throw Error('Retail capture source missing');
 if(sale.completedAt<new Date(c.startAt))return;
 const f=facts(sale.total,sale.completedAt,tenant.timezone);
 let basis:SaleBasisLine[]|null=null,finance:RetailEvent|null=null,financeReason:string|null=null;
 try{
  basis=saleBasis(sale.lines);
  if(c.finance){if(!f.date||sale.currency!==tenant.currency)throw new RetailHold('SALE_CURRENCY_OR_DATE_UNRECONCILED');
   finance=event(tenantId,'pos.retail.sale.v1',sale.id,sale.completedAt,buildSaleData(sale,basis,f.date,c.acceptRecordedRetailCost))}
 }catch(e){financeReason=hold(e)}
 await capture(tx,c,{kind:'sale',id:sale.id,originalSaleId:null,tenantId,currency:sale.currency,at:sale.completedAt,total:sale.total,basis,finance,financeReason,...f});
}
export async function captureRetailRefund(tx:Tx,tenantId:string,returnId:string){
 const c=configurations.get(tenantId);if(!c)return;
 const r=await tx.saleReturn.findFirst({where:{id:returnId,tenantId,status:'COMPLETED'},include:{sale:true,lines:true,refunds:true}});
 const tenant=await tx.tenant.findFirst({where:{id:tenantId,active:true},select:{timezone:true,currency:true}});
 if(!r||!tenant||r.sale.tenantId!==tenantId)throw Error('Retail return source missing');
 if(r.createdAt<new Date(c.startAt))return;
 const f=facts(r.total,r.createdAt,tenant.timezone);
 let finance:RetailEvent|null=null,financeReason:string|null=null;
 if(c.finance)try{
  if(!f.date||r.sale.currency!==tenant.currency)throw new RetailHold('RETURN_CURRENCY_OR_DATE_UNRECONCILED');
  const original=(await tx.$queryRaw<{sale_basis:SaleBasisLine[]|null;finance_state:string;currency:string}[]>`SELECT sale_basis,finance_state,currency FROM pos_retail_source_capture WHERE tenant_id=${tenantId} AND kind='sale' AND source_id=${r.saleId} FOR UPDATE`)[0];
  if(!original||original.finance_state!=='queued'||!Array.isArray(original.sale_basis)||original.currency!==r.sale.currency)throw new RetailHold('ORIGINAL_SALE_RECONCILIATION_REQUIRED');
  const prior=await tx.saleReturn.findMany({where:{saleId:r.saleId,tenantId,status:'COMPLETED',id:{not:r.id}},include:{lines:true},take:1001});
  if(prior.length>1000)throw new RetailHold('RETURN_HISTORY_RECONCILIATION_REQUIRED');
  const captured=await tx.$queryRaw<{source_id:string;finance_state:string}[]>`SELECT source_id,finance_state FROM pos_retail_source_capture WHERE tenant_id=${tenantId} AND kind='refund' AND original_sale_id=${r.saleId}`;
  if(prior.some(p=>!captured.some(x=>x.source_id===p.id&&x.finance_state==='queued')))throw new RetailHold('PRIOR_REFUND_RECONCILIATION_REQUIRED');
  finance=event(tenantId,'pos.retail.refund.v1',r.id,r.createdAt,buildRefundData(r,r.sale.currency,f.date,original.sale_basis,prior.flatMap(p=>p.lines),c.refundTaxPolicy,c.acceptRecordedRetailCost));
 }catch(e){financeReason=hold(e)}
 await capture(tx,c,{kind:'refund',id:r.id,originalSaleId:r.saleId,tenantId,currency:r.sale.currency,at:r.createdAt,total:r.total,basis:null,finance,financeReason,...f});
}
type Delivery={id:bigint;payload:string;event_id:string;sha256:string;attempts:number};
async function responseText(response:Response){
 const reader=response.body?.getReader();if(!reader)throw Error('ACK_MISSING');
 let total=0;const chunks:Uint8Array[]=[];
 try{for(;;){const r=await reader.read();if(r.done)break;total+=r.value.byteLength;if(total>16384){await reader.cancel();throw Error('ACK_TOO_LARGE')}chunks.push(r.value)}}finally{reader.releaseLock()}
 return Buffer.concat(chunks).toString('utf8');
}
type RetailTransport=(url:string,request:RequestInit)=>Promise<Response>;
async function productionRetailTransport(url:string,request:RequestInit){await assertSafeWebhookUrl(url);return fetch(url,request)}
let retailCursor=0;
// The worker always uses the production default. Only a direct synthetic
// test caller may inject a transport; no request or env controls this seam.
export async function processRetailDeliveryBatch(limit=8,transport:RetailTransport=productionRetailTransport){
 let attempted=0,delivered=0,failed=0;
 const tenants=[...configurations.values()];
 const ordered=tenants.slice(retailCursor).concat(tenants.slice(0,retailCursor));
 if(tenants.length)retailCursor=(retailCursor+1)%tenants.length;
 for(const c of ordered){
  for(const [recipient,dest] of [['ffpro-retail',c.finance],['marketing-retail',c.marketing]] as const){
   if(!dest||attempted>=limit)continue;
   const active=await prisma.tenant.findFirst({where:{id:c.tenantId,active:true},select:{id:true}});if(!active)continue;
   const token=randomUUID();
   const rows=await prisma.$queryRaw<Delivery[]>`WITH next AS (SELECT d.id FROM pos_retail_delivery d WHERE d.tenant_id=${c.tenantId} AND d.recipient=${recipient} AND d.delivered_at IS NULL AND d.next_attempt_at<=now() AND (d.lease_until IS NULL OR d.lease_until<now()) AND NOT EXISTS(SELECT 1 FROM pos_retail_delivery older WHERE older.tenant_id=d.tenant_id AND older.recipient=d.recipient AND older.stream_key=d.stream_key AND older.id<d.id AND older.delivered_at IS NULL) ORDER BY d.id FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE pos_retail_delivery d SET claim_token=${token},lease_until=now()+interval '60 seconds',attempts=attempts+1 FROM next WHERE d.id=next.id RETURNING d.id,d.payload,d.event_id,d.sha256,d.attempts`;
   const row=rows[0];if(!row)continue;attempted++;
   try{
    const e=JSON.parse(row.payload) as RetailEvent;
    if(e.tenantId!==c.tenantId||e.eventId!==row.event_id||digest(row.payload)!==row.sha256||!(recipient==='ffpro-retail'?['pos.retail.sale.v1','pos.retail.refund.v1']:['pos.retail.daily-summary.v1']).includes(e.kind))throw Error('PAYLOAD_INTEGRITY');
    const response=await transport(dest.url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'content-type':'application/json','x-v79-event-id':e.eventId,'x-v79-signature':sign(row.payload,dest.secret)},body:row.payload});
    if(!response.ok)throw Error('DESTINATION_REJECTED');
    const ack=JSON.parse(await responseText(response)),signature=response.headers.get('x-v79-retail-ack-signature');
    if(!verifyAcknowledgement(row.payload,e,recipient,ack,signature,dest.secret))throw Error('ACK_UNVERIFIED');
    const changed=await prisma.$executeRaw`UPDATE pos_retail_delivery SET delivered_at=now(),ack_signature=${signature},claim_token=NULL,lease_until=NULL,last_error=NULL WHERE id=${row.id} AND claim_token=${token} AND delivered_at IS NULL`;
    if(changed===1)delivered++;
   }catch(e){
    const code=e instanceof Error&&['PAYLOAD_INTEGRITY','DESTINATION_REJECTED','ACK_UNVERIFIED','ACK_MISSING','ACK_TOO_LARGE'].includes(e.message)?e.message:'RETAIL_DELIVERY_UNAVAILABLE';
    const delay=Math.min(360,2**Math.min(row.attempts,8));
    await prisma.$executeRaw`UPDATE pos_retail_delivery SET claim_token=NULL,lease_until=NULL,last_error=${code},next_attempt_at=now()+(${delay}::int*interval '1 minute') WHERE id=${row.id} AND claim_token=${token} AND delivered_at IS NULL`;
    failed++;
   }
  }
 }
 return {attempted,delivered,failed};
}
