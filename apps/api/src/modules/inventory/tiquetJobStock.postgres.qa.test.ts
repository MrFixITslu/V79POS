import {randomUUID,createHmac,createHash} from 'node:crypto';
import {describe,it,expect,beforeAll,afterAll} from 'vitest';
import Fastify from 'fastify';
import {prisma} from '../../lib/prisma.js';
import {transferRoutes} from './transfers.js';
import {applyTiquetJobStock} from './tiquetJobStock.js';
import {tiquetJobStockRoutes,TIQUET_STOCK_PATH} from './tiquetJobStockRoutes.js';

const url=new URL(process.env.DATABASE_URL||'');
if(process.env.V79_POS_JOB_STOCK_QA!=='1'||url.hostname!=='127.0.0.1'||url.pathname!=='/jobstockqa'||url.username!=='jobstockqa')throw Error('Disposable jobstockqa database required');
const org='qa-org-'+randomUUID(),job='qa-job-'+randomUUID(),approval='qa-approval-'+randomUUID();
const secret='qa-transport-'+randomUUID(),materialSigningKey='qa-finance-'+randomUUID();
process.env.V79_TIQ_POS_ENABLED='1';process.env.V79_TIQ_POS_ORGANIZATION=org;process.env.V79_TIQ_POS_SECRET=secret;process.env.V79_POS_JOB_COST_SIGNING_KEY=materialSigningKey;
const scope={tenantId:org,actorId:'qa-service',verifiedJobId:job,verifiedApprovalId:approval,organizationId:org,materialSigningKey};
const app=Fastify({logger:false});
let locationId:string;
beforeAll(async()=>{
 await prisma.tenant.create({data:{id:org,name:'Synthetic QA',slug:org,currency:'XCD'}});
 const loc=await prisma.location.create({data:{tenantId:org,name:'QA Warehouse',code:'QA',type:'WAREHOUSE'}});locationId=loc.id;
 await app.register(tiquetJobStockRoutes);await app.ready();
});
afterAll(async()=>{await app.close();await prisma.$disconnect()});
async function seed(type:'SERIALIZED'|'LOT_TRACKED'|'STANDARD',qty:number,sourceType='GOODS_RECEIPT'){
 const token=randomUUID();
 const product=await prisma.product.create({data:{tenantId:org,name:'QA '+type,productType:type}});
 const variant=await prisma.productVariant.create({data:{tenantId:org,productId:product.id,name:'QA',sku:token,sellPrice:20,requiresExpiry:type==='LOT_TRACKED'}});
 const supplier=await prisma.supplier.create({data:{tenantId:org,name:'QA supplier'}});
 const po=await prisma.purchaseOrder.create({data:{tenantId:org,supplierId:supplier.id,shipToLocationId:locationId,number:token,currency:'XCD',createdBy:'qa-service'}});
 const line=await prisma.purchaseOrderLine.create({data:{purchaseOrderId:po.id,productVariantId:variant.id,orderedQty:qty,receivedQty:qty,unitCost:10.25}});
 const gr=await prisma.goodsReceipt.create({data:{tenantId:org,purchaseOrderId:po.id,locationId,number:token,receivedBy:'qa-service'}});
 const rl=await prisma.goodsReceiptLine.create({data:{goodsReceiptId:gr.id,purchaseOrderLineId:line.id,productVariantId:variant.id,receivedQty:qty,unitCost:10.25,landedUnitCost:10.25}});
 await prisma.inventoryBalance.create({data:{tenantId:org,locationId,productVariantId:variant.id,onHand:qty}});
 await prisma.inventoryCostLayer.create({data:{tenantId:org,locationId,productVariantId:variant.id,sourceType,sourceId:rl.id,quantityReceived:qty,quantityRemaining:qty,unitCost:10.25}});
 const serials:string[]=[];
 if(type==='SERIALIZED')for(let i=0;i<qty;i++){const s=await prisma.inventorySerial.create({data:{tenantId:org,locationId,productVariantId:variant.id,goodsReceiptLineId:rl.id,serialNumber:token+'-'+i}});serials.push(s.id)}
 const lot=type==='LOT_TRACKED'?await prisma.inventoryLot.create({data:{tenantId:org,locationId,productVariantId:variant.id,goodsReceiptLineId:rl.id,lotNumber:token,quantityOnHand:qty,expiryDate:new Date(Date.now()+86400000*90)}}):null;
 return {variant,serials,lot};
}
const cmd=(action:string,details:object)=>({action,operationId:randomUUID(),jobId:job,approvalId:approval,...details});
const reserve=(id:string,quantity:string)=>cmd('reserve',{locationId,productVariantId:id,quantity});
const balance=async(id:string)=>{const b=await prisma.inventoryBalance.findUniqueOrThrow({where:{tenantId_locationId_productVariantId:{tenantId:org,locationId,productVariantId:id}}});return {onHand:b.onHand.toString(),reserved:b.reserved.toString()}};
async function signed(body:object,forged=false){
 const raw=JSON.stringify(body),timestamp=String(Date.now()),digest=createHash('sha256').update(raw).digest('hex');
 const signature=createHmac('sha256',secret).update(['POST',TIQUET_STOCK_PATH,timestamp,digest].join('\n')).digest('hex');
 return app.inject({method:'POST',url:TIQUET_STOCK_PATH,payload:raw,headers:{'content-type':'application/json','x-v79-service-id':'v79-tiquet','x-v79-timestamp':timestamp,'x-v79-signature':forged?'0'.repeat(64):signature}});
}
describe('full Prisma job stock database',()=>{
 it('reserves serial stock, consumes exact selected unit, releases unused quantity, signs and deduplicates receipt',async()=>{
  const x=await seed('SERIALIZED',3),c=reserve(x.variant.id,'2');
  const invalid=await signed({kind:'command',organizationId:org,command:c},true);expect(invalid.statusCode).toBe(401);
  const res=await signed({kind:'command',organizationId:org,command:c});expect(res.statusCode).toBe(200);
  const reserved=res.json().receipt;expect(await balance(x.variant.id)).toEqual({onHand:'3',reserved:'2'});
  expect(await applyTiquetJobStock(scope,c)).toEqual(reserved);
  const issue=cmd('consume',{reservationId:reserved.reservationId,quantity:'1',allocations:{serialIds:[x.serials[0]],lots:[]}});
  const result=await applyTiquetJobStock(scope,issue);expect(result.costMinor).toBe(1025);
  expect(createHmac('sha256',materialSigningKey).update(result.materialEventRaw!).digest('hex')).toBe(result.materialSignature);
  expect(JSON.parse(result.materialEventRaw!).data.serialNumberIds).toEqual([x.serials[0]]);
  expect(await applyTiquetJobStock(scope,issue)).toEqual(result);
  await expect(applyTiquetJobStock(scope,{...issue,quantity:'2'})).rejects.toThrow(/replay conflict/i);
  expect((await prisma.inventorySerial.findUniqueOrThrow({where:{id:x.serials[0]}})).status).toBe('INSTALLED');
  await applyTiquetJobStock(scope,cmd('release',{reservationId:reserved.reservationId,quantity:'1'}));
  expect(await balance(x.variant.id)).toEqual({onHand:'2',reserved:'0'});
 });
 it('uses exact lot quantities; invalid allocation and historical estimate roll back all changes',async()=>{
  const x=await seed('LOT_TRACKED',5),r=await applyTiquetJobStock(scope,reserve(x.variant.id,'3.5'));
  await expect(applyTiquetJobStock(scope,cmd('consume',{reservationId:r.reservationId,quantity:'2',allocations:{serialIds:[],lots:[{lotId:x.lot!.id,quantity:'1'}]}}))).rejects.toThrow(/totalling/);
  expect(await balance(x.variant.id)).toEqual({onHand:'5',reserved:'3.5'});
  const result=await applyTiquetJobStock(scope,cmd('consume',{reservationId:r.reservationId,quantity:'2.5',allocations:{serialIds:[],lots:[{lotId:x.lot!.id,quantity:'2.5'}]}}));
  expect(result.costMinor).toBe(2563);
  expect((await prisma.inventoryLot.findUniqueOrThrow({where:{id:x.lot!.id}})).quantityOnHand.toString()).toBe('2.5');
  await applyTiquetJobStock(scope,cmd('release',{reservationId:r.reservationId,quantity:'1'}));
  expect(await balance(x.variant.id)).toEqual({onHand:'2.5',reserved:'0'});
  const y=await seed('SERIALIZED',1,'SALE_RETURN'),z=await applyTiquetJobStock(scope,reserve(y.variant.id,'1'));
  await expect(applyTiquetJobStock(scope,cmd('consume',{reservationId:z.reservationId,quantity:'1',allocations:{serialIds:y.serials,lots:[]}}))).rejects.toThrow(/provenance/);
  expect(await balance(y.variant.id)).toEqual({onHand:'1',reserved:'1'});
  expect((await prisma.inventorySerial.findUniqueOrThrow({where:{id:y.serials[0]}})).status).toBe('AVAILABLE');
 });
 it('rejects competing reservations beyond available quantity and cross-tenant commands',async()=>{
  const x=await seed('STANDARD',2);
  const results=await Promise.allSettled([applyTiquetJobStock(scope,reserve(x.variant.id,'2')),applyTiquetJobStock(scope,reserve(x.variant.id,'2'))]);
  expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect(await balance(x.variant.id)).toEqual({onHand:'2',reserved:'2'});
  const response=await signed({kind:'command',organizationId:'other-tenant-qa',command:reserve(x.variant.id,'1')});expect(response.statusCode).toBe(403);
 });

 it('emits tenant-scoped committed reservation and stock-release changes through the real dashboard outbox',async()=>{
  const x=await seed('STANDARD',3);
  const {installPgOutbox,prismaAdapter}=await import('../../../../../dashboard-events/postgres-dashboard-outbox.mjs');
  const store=await installPgOutbox('pos',prismaAdapter(prisma));
  for(const e of await store.pending(20))await store.ack(e.account_ref,e.event_id);
  const res=await applyTiquetJobStock(scope,reserve(x.variant.id,'2'));
  const initial=(await store.pending(20)).find(e=>e.organization_ref===org);
  expect(initial).toBeDefined();
  await applyTiquetJobStock(scope,cmd('release',{reservationId:res.reservationId,quantity:'2'}));
  await store.ack(initial!.account_ref,initial!.event_id);
  const events=await store.pending(20);
  expect(events.map(e=>e.organization_ref)).toEqual([org]);
  expect(events[0].event_id).not.toBe(initial!.event_id);
  await store.ack(events[0].account_ref,events[0].event_id);
  await expect(prisma.$transaction(async tx=>{
   await tx.inventoryBalance.update({where:{tenantId_locationId_productVariantId:{tenantId:org,locationId,productVariantId:x.variant.id}},data:{reserved:1}});
   throw Error('Synthetic rollback');
  })).rejects.toThrow('Synthetic rollback');
  expect(await store.pending(20)).toEqual([]);
  expect(await balance(x.variant.id)).toEqual({onHand:'3',reserved:'0'});
 });

 it('preserves exact acquisition layers over two real HTTP transfer hops and issues verified stock at original cost',async()=>{
  const x=await seed('STANDARD',3);
  const parent=await prisma.inventoryCostLayer.findFirstOrThrow({where:{tenantId:org,locationId,productVariantId:x.variant.id}});
  const receipt=await prisma.goodsReceiptLine.findUniqueOrThrow({where:{id:parent.sourceId},include:{receipt:{include:{purchaseOrder:true}}}});
  const order=await prisma.purchaseOrder.create({data:{tenantId:org,supplierId:receipt.receipt.purchaseOrder.supplierId,shipToLocationId:locationId,number:randomUUID(),currency:'XCD',createdBy:'qa-service'}});
  const poLine=await prisma.purchaseOrderLine.create({data:{purchaseOrderId:order.id,productVariantId:x.variant.id,orderedQty:2,receivedQty:2,unitCost:20.125}});
  const gr=await prisma.goodsReceipt.create({data:{tenantId:org,purchaseOrderId:order.id,locationId,number:randomUUID(),receivedBy:'qa-service'}});
  const rl=await prisma.goodsReceiptLine.create({data:{goodsReceiptId:gr.id,purchaseOrderLineId:poLine.id,productVariantId:x.variant.id,receivedQty:2,unitCost:20.125,landedUnitCost:20.125}});
  await prisma.inventoryCostLayer.create({data:{tenantId:org,locationId,productVariantId:x.variant.id,sourceType:'GOODS_RECEIPT',sourceId:rl.id,quantityReceived:2,quantityRemaining:2,unitCost:20.125,receivedAt:new Date(parent.receivedAt.getTime()+1)}});
  await prisma.inventoryBalance.update({where:{tenantId_locationId_productVariantId:{tenantId:org,locationId,productVariantId:x.variant.id}},data:{onHand:5}});
  const mid=await prisma.location.create({data:{tenantId:org,name:'QA second warehouse',code:'QA-'+randomUUID(),type:'WAREHOUSE'}});
  const dest=await prisma.location.create({data:{tenantId:org,name:'QA third warehouse',code:'QA-'+randomUUID(),type:'WAREHOUSE'}});
  const api=Fastify({logger:false});
  // Test fixture only: trusted identity injected into the disposable Fastify instance.
  api.addHook('onRequest',async req=>{req.auth={userId:'qa-service',tenantId:org,membershipId:'qa-member',roleKey:'OWNER',permissions:new Set(['*']),locationIds:new Set(),allLocations:true}});
  await api.register(transferRoutes);await api.ready();
  const send=async(path:string,payload?:object)=>{const res=await api.inject({method:'POST',url:path,...(payload?{payload}:{})});if(res.statusCode!==200)throw Error('Transfer QA response '+res.statusCode+' '+res.body.slice(0,500));return res.json()};
  const move=async(fromLocationId:string,toLocationId:string,productVariantId:string,quantity:number)=>{
   const transfer=await send('/v1/transfers',{fromLocationId,toLocationId,lines:[{productVariantId,quantity}]});
   await send('/v1/transfers/'+transfer.id+'/approve');
   await send('/v1/transfers/'+transfer.id+'/dispatch');
   await send('/v1/transfers/'+transfer.id+'/receive');
   const replay=await api.inject({method:'POST',url:'/v1/transfers/'+transfer.id+'/receive'});expect(replay.statusCode).toBe(409);
   return transfer;
  };
  try{
   await move(locationId,mid.id,x.variant.id,4);
   const layers=await prisma.inventoryCostLayer.findMany({where:{tenantId:org,locationId:mid.id,productVariantId:x.variant.id},orderBy:[{receivedAt:'asc'},{id:'asc'}]});
   expect(layers.map(l=>[l.sourceType,l.quantityReceived.toString(),l.unitCost.toString()])).toEqual([['VERIFIED_STOCK_TRANSFER','3','10.25'],['VERIFIED_STOCK_TRANSFER','1','20.125']]);
   await move(mid.id,dest.id,x.variant.id,4);
   const reserved=await applyTiquetJobStock(scope,cmd('reserve',{locationId:dest.id,productVariantId:x.variant.id,quantity:'4'}));
   const result=await applyTiquetJobStock(scope,cmd('consume',{reservationId:reserved.reservationId,quantity:'4',allocations:{serialIds:[],lots:[]}}));
   expect(result.costMinor).toBe(5088);
   const event=JSON.parse(result.materialEventRaw!);
   expect(event.data.costLayers.map((l:any)=>[l.quantity,l.unitCost])).toEqual([['3','10.25'],['1','20.125']]);
   expect(event.data.costLayers.every((l:any)=>l.sourceType==='VERIFIED_STOCK_TRANSFER')).toBe(true);
   expect(createHmac('sha256',materialSigningKey).update(result.materialEventRaw!).digest('hex')).toBe(result.materialSignature);
   const y=await seed('STANDARD',1,'SALE_RETURN');
   await move(locationId,mid.id,y.variant.id,1);
   const unverified=await prisma.inventoryCostLayer.findFirstOrThrow({where:{tenantId:org,locationId:mid.id,productVariantId:y.variant.id}});
   expect(unverified.sourceType).toBe('STOCK_TRANSFER');
   const hold=await applyTiquetJobStock(scope,cmd('reserve',{locationId:mid.id,productVariantId:y.variant.id,quantity:'1'}));
   await expect(applyTiquetJobStock(scope,cmd('consume',{reservationId:hold.reservationId,quantity:'1',allocations:{serialIds:[],lots:[]}}))).rejects.toThrow(/provenance/);
  }finally{await api.close()}
 });
});
