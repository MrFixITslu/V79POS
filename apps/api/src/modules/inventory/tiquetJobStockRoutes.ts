import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {prisma} from '../../lib/prisma.js';
import {config} from '../../lib/config.js';
import {verifyPlatformSignature} from '../../lib/platform-signature.js';
import {availableFromBalance} from './service.js';
import {applyTiquetJobStock,jobStockCommand} from './tiquetJobStock.js';

export const TIQUET_STOCK_PATH='/api/internal/tiquet/job-stock';
const scope=z.string().regex(/^[A-Za-z0-9:_-]{8,180}$/);
const envelope=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('catalogue'),organizationId:scope}).strict(),
 z.object({kind:z.literal('allocations'),organizationId:scope,jobId:scope,reservationId:z.string().regex(/^[A-Za-z0-9:_-]{1,180}$/),approvalId:scope}).strict(),
 z.object({kind:z.literal('command'),organizationId:scope,command:jobStockCommand}).strict()
]);
export async function tiquetJobStockRoutes(app:FastifyInstance){
 app.post(TIQUET_STOCK_PATH,async(request,reply)=>{
  reply.header('cache-control','no-store');
  const secret=String(process.env.V79_TIQ_POS_SECRET||'');
  const organizationId=String(process.env.V79_TIQ_POS_ORGANIZATION||'');
  if(process.env.V79_TIQ_POS_ENABLED!=='1'||secret.length<32||!organizationId||
    [config.V79_PLATFORM_SHARED_SECRET,config.V79_POS_PLATFORM_SHARED_SECRET].includes(secret))
    return reply.code(503).send({error:'Dedicated job stock integration not configured'});
  if(request.headers.origin||request.headers.cookie||request.headers['x-v79-service-id']!=='v79-tiquet'||
     !verifyPlatformSignature({method:'POST',pathname:TIQUET_STOCK_PATH,timestamp:String(request.headers['x-v79-timestamp']||''),signature:String(request.headers['x-v79-signature']||''),body:JSON.stringify(request.body??{}),secret}))
    return reply.code(401).send({error:'Invalid Tiquet service signature'});
  const body=envelope.parse(request.body);
  if(body.organizationId!==organizationId)return reply.code(403).send({error:'Job stock tenant mismatch'});
  const tenant=await prisma.tenant.findFirst({where:{id:organizationId,active:true},select:{id:true,currency:true}});
  if(!tenant)return reply.code(403).send({error:'Job stock tenant unavailable'});
  if(body.kind==='catalogue'){
   const rows=await prisma.inventoryBalance.findMany({
    where:{tenantId:tenant.id,location:{active:true,type:{in:['STORE','WAREHOUSE']}},productVariant:{active:true,trackStock:true,product:{active:true}}},
    include:{location:{select:{id:true,name:true}},productVariant:{select:{id:true,sku:true,name:true,requiresExpiry:true,product:{select:{name:true,productType:true}}}}},
    take:201,orderBy:{id:'asc'}
   });
   return {organizationId,partial:rows.length>200,items:rows.slice(0,200).map(r=>({locationId:r.location.id,locationName:r.location.name,productVariantId:r.productVariant.id,sku:r.productVariant.sku,name:r.productVariant.product.name+' — '+r.productVariant.name,available:availableFromBalance(r).toString(),tracking:{serial:r.productVariant.product.productType==='SERIALIZED',lot:r.productVariant.product.productType==='LOT_TRACKED'||r.productVariant.requiresExpiry}}))};
  }
  if(body.kind==='allocations'){
   const matched=await prisma.$queryRaw<Array<{operation_id:string}>>`SELECT operation_id FROM job_stock_receipts WHERE tenant_id=${tenant.id} AND job_id=${body.jobId} AND approval_id=${body.approvalId} AND reservation_id=${body.reservationId} AND result->>'action'='reserve'`;
   if(matched.length!==1)return reply.code(404).send({error:'Reservation unavailable'});
   const r=await prisma.inventoryReservation.findFirst({where:{id:body.reservationId,tenantId:tenant.id,referenceType:'TIQUET_JOB',referenceId:body.jobId,status:'ACTIVE'}});
   if(!r)return reply.code(404).send({error:'Reservation unavailable'});
   const variant=await prisma.productVariant.findFirst({where:{id:r.productVariantId,tenantId:tenant.id,active:true},include:{product:true}});
   if(!variant)return reply.code(404).send({error:'Stock unavailable'});
   const tracking={serial:variant.product.productType==='SERIALIZED',lot:variant.product.productType==='LOT_TRACKED'||variant.requiresExpiry};
   const serials=tracking.serial?await prisma.inventorySerial.findMany({where:{tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,status:'AVAILABLE'},select:{id:true,serialNumber:true},take:201,orderBy:{serialNumber:'asc'}}):[];
   const lots=tracking.lot?await prisma.inventoryLot.findMany({where:{tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,quantityOnHand:{gt:0},OR:[{expiryDate:{gt:new Date()}},...(variant.requiresExpiry?[]:[{expiryDate:null}])]},select:{id:true,lotNumber:true,expiryDate:true,quantityOnHand:true,quantityQuarantined:true},take:201,orderBy:{expiryDate:'asc'}}):[];
   return {organizationId,jobId:body.jobId,reservationId:r.id,tracking,partial:serials.length>200||lots.length>200,serials:serials.slice(0,200),lots:lots.slice(0,200).filter(l=>l.quantityOnHand.gt(l.quantityQuarantined)).map(l=>({id:l.id,lotNumber:l.lotNumber,expiryDate:l.expiryDate,available:l.quantityOnHand.minus(l.quantityQuarantined).toString()}))};
  }
  // The authenticated Tiquet backend is responsible for checking its
  // persisted approval record and building this command, never the browser.
  const c=body.command;
  const materialSigningKey=String(process.env.V79_POS_JOB_COST_SIGNING_KEY||'');
  if(c.action==='consume'&&(materialSigningKey.length<32||[secret,config.V79_PLATFORM_SHARED_SECRET,config.V79_POS_PLATFORM_SHARED_SECRET].includes(materialSigningKey)))return reply.code(503).send({error:'Dedicated POS finance signing key unavailable'});
  const receipt=await applyTiquetJobStock({tenantId:tenant.id,actorId:'v79-tiquet',verifiedJobId:c.jobId,verifiedApprovalId:c.approvalId,organizationId,materialSigningKey},c);
  return {organizationId,jobId:c.jobId,approvalId:c.approvalId,operationId:c.operationId,receipt};
 });
}
