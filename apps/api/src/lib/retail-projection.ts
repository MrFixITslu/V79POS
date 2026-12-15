// POS retail integration projection. Monetary values originate in the native
// ledger. No floats, customer identifiers, provider references or refund reasons.
import {Prisma} from '@prisma/client';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
const D=(v:Prisma.Decimal.Value)=>new Prisma.Decimal(v);
const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9:._-]{1,180}$/.test(v);
export class RetailHold extends Error{constructor(public code:string){super(code)}}
const need=(ok:unknown,code:string)=>{if(!ok)throw new RetailHold(code)};
export type Recipient='ffpro-retail'|'marketing-retail';
export type Destination={url:string;secret:string};
export type RetailConfig={tenantId:string;startAt:string;finance?:Destination;marketing?:Destination;acceptRecordedRetailCost:boolean;refundTaxPolicy:string};
const targets:Record<Recipient,string>={'ffpro-retail':'https://ffpro.v79sl.com/api/platform/pos/retail-finance','marketing-retail':'https://marketing.v79sl.com/api/platform/pos/retail-summary'};
export function parseRetailConfig(env:NodeJS.ProcessEnv):Map<string,RetailConfig>{
 const out=new Map<string,RetailConfig>();if(env.V79_POS_RETAIL_ENABLED!=='1')return out;
 const rows=JSON.parse(env.V79_POS_RETAIL_TENANTS_JSON||'[]');
 need(Array.isArray(rows)&&rows.length>0,'RETAIL_CONFIG_REQUIRED');
 const secrets=new Set<string>();
 for(const r of rows){
  need(r&&id(r.tenantId)&&!out.has(r.tenantId)&&typeof r.startAt==='string'&&Number.isFinite(Date.parse(r.startAt))&&new Date(r.startAt).toISOString()===r.startAt,'INVALID_RETAIL_TENANT');
  const row:RetailConfig={tenantId:r.tenantId,startAt:r.startAt,acceptRecordedRetailCost:r.acceptRecordedRetailCost===true,refundTaxPolicy:typeof r.refundTaxPolicy==='string'?r.refundTaxPolicy:''};
  for(const [field,recipient] of [['finance','ffpro-retail'],['marketing','marketing-retail']] as const){
   const dest=r[field];if(!dest)continue;
   need(dest.url===targets[recipient]&&typeof dest.secret==='string'&&dest.secret.length>=32&&!/change[-_ ]?me|replace[-_ ]?with/i.test(dest.secret)&&!secrets.has(dest.secret)&&![env.V79_PLATFORM_SHARED_SECRET,env.V79_POS_PLATFORM_SHARED_SECRET,env.V79_ORG_NAME_POS_SECRET].includes(dest.secret),'INVALID_RETAIL_DESTINATION');
   row[field]={url:dest.url,secret:dest.secret};secrets.add(dest.secret);
  }
  need(row.finance||row.marketing,'RETAIL_DESTINATION_REQUIRED');out.set(row.tenantId,row);
 }
 return out;
}
export const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
export const sign=(raw:string,secret:string)=>createHmac('sha256',secret).update(raw).digest('hex');
export function minor(value:Prisma.Decimal.Value,round=false):string{
 const d=D(value).mul(100);need(d.isFinite()&&d.gte(0),'INVALID_MONEY');
 const n=round?d.toDecimalPlaces(0,Prisma.Decimal.ROUND_HALF_UP):d;
 need(n.isInteger()&&n.lte('999999999999999'),'MONEY_PRECISION_OR_RANGE');return n.toFixed(0);
}
const currencies=new Set(['XCD','USD']);
export const knownTenders=new Set(['CASH','CARD','EXTERNAL_TERMINAL','BANK_TRANSFER','MOBILE_WALLET','STORE_CREDIT','GIFT_CARD','LOYALTY_POINTS','OTHER']);
type Money=Prisma.Decimal.Value;
type TenderInput={method:string;amount:Money;status?:string};
type Tender={method:string;amountMinor:string};
export function tenders(rows:TenderInput[],totalMinor:string,change:Money=0,requireCompleted=false):Tender[]{
 const sums=new Map<string,bigint>();
 for(const r of rows){need(knownTenders.has(r.method)&&(!requireCompleted||r.status==='COMPLETED'),'TENDER_UNVERIFIED');const amount=BigInt(minor(r.amount));sums.set(r.method,(sums.get(r.method)||0n)+amount)}
 const cashChange=BigInt(minor(change));need((sums.get('CASH')||0n)>=cashChange,'CHANGE_NOT_CASH');
 if(cashChange)sums.set('CASH',(sums.get('CASH')||0n)-cashChange);
 const total=[...sums.values()].reduce((a,b)=>a+b,0n);
 need(total===BigInt(totalMinor),'TENDER_TOTAL_UNRECONCILED');
 return [...sums.entries()].filter(([,n])=>n>0n).sort(([a],[b])=>a.localeCompare(b)).map(([method,n])=>({method,amountMinor:n.toString()}));
}
export function businessDate(instant:Date,zone:string):string{
 need(instant instanceof Date&&Number.isFinite(instant.getTime()),'INVALID_EVENT_TIME');
 try{const p=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(instant);const get=(k:string)=>p.find(x=>x.type===k)?.value;return get('year')+'-'+get('month')+'-'+get('day')}catch{throw new RetailHold('INVALID_BUSINESS_TIMEZONE')}
}
export type RetailEvent={version:1;kind:'pos.retail.sale.v1'|'pos.retail.refund.v1'|'pos.retail.daily-summary.v1';eventId:string;tenantId:string;occurredAt:string;data:Record<string,unknown>};
export function event(tenantId:string,kind:RetailEvent['kind'],source:string,at:Date,data:RetailEvent['data']):RetailEvent{
 need(id(tenantId)&&typeof source==='string'&&source.length>0,'INVALID_EVENT_ID');
 return {version:1,kind,eventId:digest(JSON.stringify([tenantId,kind,source])),tenantId,occurredAt:at.toISOString(),data};
}
export type SaleBasisLine={id:string;quantity:string;lineTotal:string;taxAmount:string;unitCostSnapshot:string;trackStock:boolean};
export function saleBasis(lines:{id:string;quantity:Money;lineTotal:Money;taxAmount:Money;unitCostSnapshot:Money;productVariant:{trackStock:boolean}}[]):SaleBasisLine[]{
 const seen=new Set<string>();
 return lines.map(l=>{need(id(l.id)&&!seen.has(l.id)&&D(l.quantity).gt(0)&&D(l.unitCostSnapshot).gte(0),'INVALID_SALE_BASIS');seen.add(l.id);return {id:l.id,quantity:D(l.quantity).toString(),lineTotal:D(l.lineTotal).toString(),taxAmount:D(l.taxAmount).toString(),unitCostSnapshot:D(l.unitCostSnapshot).toString(),trackStock:l.productVariant.trackStock===true}});
}
type SaleInput={id:string;currency:string;subtotal:Money;discount:Money;tax:Money;total:Money;amountPaid:Money;changeDue:Money;payments:TenderInput[]};
export function buildSaleData(s:SaleInput,basis:SaleBasisLine[],date:string,approvedRecordedCost:boolean){
 need(id(s.id)&&currencies.has(s.currency)&&basis.length>0,'INVALID_SALE');
 const subtotalMinor=minor(s.subtotal),discountMinor=minor(s.discount),taxMinor=minor(s.tax),totalMinor=minor(s.total);
 need(BigInt(discountMinor)<=BigInt(subtotalMinor)&&BigInt(subtotalMinor)-BigInt(discountMinor)+BigInt(taxMinor)===BigInt(totalMinor),'SALE_TOTAL_UNRECONCILED');
 need(basis.reduce((a,l)=>a+BigInt(minor(l.lineTotal)),0n)===BigInt(totalMinor)&&basis.reduce((a,l)=>a+BigInt(minor(l.taxAmount)),0n)===BigInt(taxMinor),'SALE_LINES_UNRECONCILED');
 need(BigInt(minor(s.amountPaid))-BigInt(minor(s.changeDue))===BigInt(totalMinor),'PARTIAL_PAYMENT_OR_RECEIVABLE_REQUIRES_POLICY');
 need(s.payments.reduce((a,p)=>a+BigInt(minor(p.amount)),0n)===BigInt(minor(s.amountPaid)),'RECORDED_PAYMENT_TOTAL_UNRECONCILED');
 need(approvedRecordedCost||!basis.some(l=>l.trackStock),'RECORDED_RETAIL_COST_POLICY_REQUIRED');
 const cost=basis.filter(l=>l.trackStock).reduce((a,l)=>a.plus(D(l.quantity).mul(l.unitCostSnapshot)),D(0));
 return {sourceId:s.id,businessDate:date,currency:s.currency,subtotalMinor,discountMinor,taxMinor,totalMinor,inventoryCostMinor:minor(cost,true),tenders:tenders(s.payments,totalMinor,s.changeDue,true)};
}
type ReturnLine={saleLineId:string;quantity:Money;refundAmount:Money;unitCostSnapshot:Money;restocked:boolean};
export function buildRefundData(r:{id:string;saleId:string;total:Money;refunds:TenderInput[];lines:ReturnLine[]},currency:string,date:string,basis:SaleBasisLine[],prior:ReturnLine[],policy:string,approvedRecordedCost:boolean){
 need(id(r.id)&&id(r.saleId)&&currencies.has(currency)&&policy==='cumulative-original-line-tax-v1','REFUND_TAX_POLICY_REQUIRED');
 const byId=new Map(basis.map(l=>[l.id,l]));const seen=new Set<string>();let tax=0n,gross=0n;let cost=D(0);
 for(const l of r.lines){
  const b=byId.get(l.saleLineId);need(b&&!seen.has(l.saleLineId),'DUPLICATE_OR_UNKNOWN_RETURN_LINE');seen.add(l.saleLineId);
  if(!b)throw new RetailHold('UNKNOWN_RETURN_LINE');
  const q=D(l.quantity),original=D(b.quantity),previous=prior.filter(x=>x.saleLineId===l.saleLineId).reduce((a,x)=>a.plus(x.quantity),D(0));
  need(q.gt(0)&&previous.gte(0)&&previous.plus(q).lte(original),'RETURN_QUANTITY_UNRECONCILED');
  const allocated=(qty:Prisma.Decimal)=>D(minor(b.taxAmount)).mul(qty).div(original).toDecimalPlaces(0,Prisma.Decimal.ROUND_HALF_UP);
  const currentTax=BigInt(allocated(previous.plus(q)).minus(allocated(previous)).toFixed(0)),currentGross=BigInt(minor(l.refundAmount));
  need(currentTax>=0n&&currentTax<=currentGross,'RETURN_TAX_UNRECONCILED');
  const previousGross=prior.filter(x=>x.saleLineId===l.saleLineId).reduce((a,x)=>a+BigInt(minor(x.refundAmount)),0n);
  need(previousGross+currentGross<=BigInt(minor(b.lineTotal)),'RETURN_GROSS_EXCEEDS_ORIGINAL_LINE');
  tax+=currentTax;gross+=currentGross;
  if(l.restocked){need(b.trackStock&&approvedRecordedCost&&D(l.unitCostSnapshot).eq(b.unitCostSnapshot),'RETURN_INVENTORY_POLICY_REQUIRED');cost=cost.plus(D(l.unitCostSnapshot).mul(q))}
 }
 need(gross>0n&&gross===BigInt(minor(r.total)),'REFUND_TOTAL_UNRECONCILED');
 return {sourceId:r.id,originalSaleId:r.saleId,businessDate:date,currency,netMinor:(gross-tax).toString(),taxMinor:tax.toString(),totalMinor:gross.toString(),restockedCostMinor:minor(cost,true),tenders:tenders(r.refunds,gross.toString())};
}
export function verifyAcknowledgement(raw:string,e:RetailEvent,recipient:Recipient,ack:unknown,signature:unknown,secret:string){
 if(!ack||typeof ack!=='object'||Array.isArray(ack)||typeof signature!=='string'||!/^[a-f0-9]{64}$/i.test(signature))return false;
 const a=ack as Record<string,unknown>;
 if(Object.keys(a).length!==7||a.version!==1||a.accepted!==true||a.tenantId!==e.tenantId||a.recipient!==recipient||a.eventId!==e.eventId||a.sha256!==digest(raw)||!(recipient==='ffpro-retail'?['posted','duplicate']:['updated','duplicate']).includes(String(a.disposition)))return false;
 const expected=sign('v79-retail-ack-v1\n'+JSON.stringify(a),secret);
 return timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(signature,'hex'));
}
