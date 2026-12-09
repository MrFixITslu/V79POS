import {createHash,createHmac} from 'node:crypto';
import {InventoryMovementType,Prisma} from '@prisma/client';
import {z} from 'zod';
import {postInventoryMovement} from './service.js';
import {consumeRecordedFifoCost} from './costing.js';
import {conflict,notFound} from '../../lib/errors.js';
import {serializable} from '../../lib/transactions.js';
const key=z.string().regex(/^[A-Za-z0-9:_-]{1,180}$/);
const quantity=z.string().regex(/^\d{1,10}(\.\d{1,4})?$/).refine(v=>new Prisma.Decimal(v).gt(0));
const allocations=z.object({serialIds:z.array(key).max(100),lots:z.array(z.object({lotId:key,quantity}).strict()).max(100)}).strict();

export const jobStockCommand=z.discriminatedUnion('action',[
 z.object({action:z.literal('reserve'),operationId:key,jobId:key,approvalId:key,locationId:key,productVariantId:key,quantity}).strict(),
 z.object({action:z.literal('consume'),operationId:key,jobId:key,approvalId:key,reservationId:key,quantity,allocations:allocations.optional()}).strict(),
 z.object({action:z.literal('release'),operationId:key,jobId:key,approvalId:key,reservationId:key,quantity}).strict()
]);
type Command=z.infer<typeof jobStockCommand>;
type Scope={tenantId:string;actorId:string;verifiedJobId:string;verifiedApprovalId:string;organizationId:string;materialSigningKey:string};
type Receipt={reservationId:string;action:Command['action'];quantity:string;remaining:string;currency:string;costMinor:number|null;materialEventRaw?:string;materialSignature?:string;tracking?:{serial:boolean;lot:boolean};allocations?:{serialIds:string[];lots:{lotId:string;quantity:string}[]}};
// This service requires a trusted upstream approval and canonical tenant mapping.
export async function applyTiquetJobStock(scope:Scope,input:unknown):Promise<Receipt>{
 const c=jobStockCommand.parse(input);
 if(c.jobId!==scope.verifiedJobId||c.approvalId!==scope.verifiedApprovalId||!scope.actorId||!scope.tenantId||!scope.organizationId)throw conflict('Job approval scope mismatch');
 const digest=createHash('sha256').update(JSON.stringify(c)).digest('hex');
 return serializable(async tx=>{
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${JSON.stringify([scope.tenantId,c.operationId])}))::text`;
  const prior=await tx.$queryRaw<Array<{fingerprint:string;result:Receipt}>>`SELECT fingerprint,result FROM job_stock_receipts WHERE tenant_id=${scope.tenantId} AND operation_id=${c.operationId}`;
  if(prior.length){if(prior[0].fingerprint!==digest)throw conflict('Stock operation replay conflict');return prior[0].result;}
  const tenant=await tx.tenant.findFirst({where:{id:scope.tenantId,active:true}});
  if(!tenant||!['XCD','USD'].includes(tenant.currency))throw conflict('Verified tenant currency required');
  const qty=new Prisma.Decimal(c.quantity);
  let result:Receipt;
  if(c.action==='reserve'){
    const variant=await tx.productVariant.findFirst({where:{id:c.productVariantId,tenantId:tenant.id,active:true,trackStock:true,product:{active:true}},include:{product:true}});
    if(!variant)throw notFound('Stock variant unavailable');
    const location=await tx.location.findFirst({where:{id:c.locationId,tenantId:tenant.id,active:true,type:{in:['STORE','WAREHOUSE']}}});
    if(!location)throw conflict('Approved store location required');
    const tracking={serial:variant.product.productType==='SERIALIZED',lot:variant.product.productType==='LOT_TRACKED'||variant.requiresExpiry};
    if(tracking.serial&&!qty.isInteger())throw conflict('Serialised material requires whole units');
    // Reserve aggregate stock quantity using the existing inventory balance.
    // Physical serial/lot selection occurs at consumption, against current
    // sellability. This does not reserve a particular physical unit or lot.

    const r=await tx.inventoryReservation.create({data:{tenantId:tenant.id,locationId:c.locationId,productVariantId:c.productVariantId,referenceType:'TIQUET_JOB',referenceId:c.jobId,quantity:qty}});
    await postInventoryMovement(tx,{tenantId:tenant.id,locationId:c.locationId,productVariantId:c.productVariantId,movementType:InventoryMovementType.RESERVATION,quantity:qty,referenceType:'TIQUET_JOB',referenceId:c.jobId,performedBy:scope.actorId,metadata:{approvalId:c.approvalId,operationId:c.operationId}});
    result={reservationId:r.id,action:c.action,quantity:qty.toString(),remaining:qty.toString(),currency:tenant.currency,costMinor:null,tracking};
  }else{
    const linked=await tx.$queryRaw<Array<{operation_id:string}>>`SELECT operation_id FROM job_stock_receipts WHERE tenant_id=${tenant.id} AND job_id=${c.jobId} AND approval_id=${c.approvalId} AND reservation_id=${c.reservationId} AND result->>'action'='reserve'`;
    if(linked.length!==1)throw conflict('Reservation is not linked to this job approval');
    const r=await tx.inventoryReservation.findFirst({where:{id:c.reservationId,tenantId:tenant.id,referenceType:'TIQUET_JOB',referenceId:c.jobId,status:'ACTIVE'}});
    if(!r||r.quantity.lt(qty))throw conflict('Insufficient matching job reservation');
    const variant=await tx.productVariant.findFirst({where:{id:r.productVariantId,tenantId:tenant.id,active:true,trackStock:true},include:{product:true}});
    if(!variant)throw conflict('Stock variant unavailable');
    const tracking={serial:variant.product.productType==='SERIALIZED',lot:variant.product.productType==='LOT_TRACKED'||variant.requiresExpiry};
    if(tracking.serial&&!qty.isInteger())throw conflict('Serialised material requires whole units');
    const allocation=c.action==='consume'?(c.allocations||{serialIds:[],lots:[]}):{serialIds:[],lots:[]};
    if(c.action==='consume'){
      if(new Set(allocation.serialIds).size!==allocation.serialIds.length||
        (tracking.serial? !qty.eq(allocation.serialIds.length): allocation.serialIds.length!==0))
        throw conflict('Select one distinct available serial for every unit');
      if(new Set(allocation.lots.map(l=>l.lotId)).size!==allocation.lots.length||
        (tracking.lot?!allocation.lots.reduce((sum,l)=>sum.plus(l.quantity),new Prisma.Decimal(0)).eq(qty):allocation.lots.length!==0))
        throw conflict('Select unique lots totalling the consumed quantity');
      for(const serialId of allocation.serialIds){
        const changed=await tx.inventorySerial.updateMany({where:{id:serialId,tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,status:'AVAILABLE'},data:{status:'INSTALLED'}});
        if(changed.count!==1)throw conflict('Serial is unavailable or already allocated');
      }
      for(const line of allocation.lots){
        const lot=await tx.inventoryLot.findFirst({where:{id:line.lotId,tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId}});
        const take=new Prisma.Decimal(line.quantity);
        if(!lot||lot.quantityOnHand.minus(lot.quantityQuarantined).lt(take)||
           (variant.requiresExpiry&&!lot.expiryDate)||(lot.expiryDate&&lot.expiryDate<=new Date()))throw conflict('Lot is insufficient, quarantined or expired');
        const changed=await tx.inventoryLot.updateMany({where:{id:lot.id,tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,quantityOnHand:lot.quantityOnHand,quantityQuarantined:lot.quantityQuarantined},data:{quantityOnHand:{decrement:take}}});
        if(changed.count!==1)throw conflict('Lot state changed; refresh allocation');
      }
    }

    const remaining=r.quantity.minus(qty);
    const changed=await tx.inventoryReservation.updateMany({where:{id:r.id,tenantId:tenant.id,status:'ACTIVE',quantity:r.quantity},data:{quantity:remaining,status:remaining.eq(0)?(c.action==='consume'?'CONSUMED':'RELEASED'):'ACTIVE'}});
    if(changed.count!==1)throw conflict('Reservation changed; retry safely');
    const base={tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,quantity:qty,referenceType:'TIQUET_JOB',referenceId:c.jobId,performedBy:scope.actorId,metadata:{operationId:c.operationId,approvalId:c.approvalId}};
    await postInventoryMovement(tx,{...base,movementType:InventoryMovementType.RESERVATION_RELEASE});
    let costMinor:number|null=null;
    let materialEventRaw:string|undefined;
    let materialSignature:string|undefined;
    if(c.action==='consume'){
      await postInventoryMovement(tx,{...base,movementType:InventoryMovementType.TECHNICIAN_USE});
      const cost=await consumeRecordedFifoCost(tx,{tenantId:tenant.id,locationId:r.locationId,productVariantId:r.productVariantId,quantity:qty});
      costMinor=Number(cost.totalCostMinor);
      if(!Number.isSafeInteger(costMinor)||costMinor<0)throw conflict('Cost outside supported range');
      if(scope.materialSigningKey.length<32)throw conflict('POS finance signing key unavailable');
      materialEventRaw=JSON.stringify({id:c.operationId,tenantId:tenant.id,eventType:'technician.stock_used',aggregateType:'TechnicianUsage',aggregateId:c.operationId,occurredAt:new Date().toISOString(),
        data:{organizationId:scope.organizationId,approvalId:c.approvalId,reservationId:r.id,jobReference:c.jobId,productVariantId:r.productVariantId,quantity:qty.toString(),unitCost:cost.unitCost.toString(),currency:tenant.currency,costBasis:'recorded-fifo-v1',costLayers:cost.costLayers,totalCostMinor:cost.totalCostMinor,serialNumberIds:allocation.serialIds,lotAllocations:allocation.lots}});
      materialSignature=createHmac('sha256',scope.materialSigningKey).update(materialEventRaw).digest('hex');

    }
    result={reservationId:r.id,action:c.action,quantity:qty.toString(),remaining:remaining.toString(),currency:tenant.currency,costMinor,tracking,...(c.action==='consume'?{allocations:allocation,materialEventRaw,materialSignature}:{})};
  }
  await tx.$executeRaw`INSERT INTO job_stock_receipts(tenant_id,operation_id,job_id,approval_id,reservation_id,fingerprint,result) VALUES(${tenant.id},${c.operationId},${c.jobId},${c.approvalId},${result.reservationId},${digest},${JSON.stringify(result)}::jsonb)`;
  return result;
 });
}
