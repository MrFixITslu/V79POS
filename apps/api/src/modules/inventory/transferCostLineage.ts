import {randomUUID} from 'node:crypto';
import {Prisma} from '@prisma/client';
import {conflict} from '../../lib/errors.js';
import {AcquisitionEvidenceError,assertLayerAcquisition,consumeFifoCost,consumeRecordedFifoCost} from './costing.js';

type TransferScope={tenantId:string;transferId:string;lineId:string};
async function trustedLine(tx:Prisma.TransactionClient,s:TransferScope,status:'APPROVED'|'IN_TRANSIT'){
 const line=await tx.stockTransferLine.findFirst({where:{id:s.lineId,stockTransferId:s.transferId,transfer:{tenantId:s.tenantId,status}},include:{transfer:true,productVariant:true}});
 if(!line||line.transfer.fromLocationId===line.transfer.toLocationId||line.productVariant.tenantId!==s.tenantId||line.quantity.lte(0))throw conflict('Transfer cost scope unavailable');
 return line;
}
export async function dispatchTransferCost(tx:Prisma.TransactionClient,s:TransferScope){
 const line=await trustedLine(tx,s,'APPROVED');
 if(line.unitCostSnapshot!=null)throw conflict('Transfer cost already dispatched');
 const input={tenantId:s.tenantId,locationId:line.transfer.fromLocationId,productVariantId:line.productVariantId,quantity:line.quantity};
 let result;
 try{
  // All evidence failures occur during planning, before any cost-layer write.
  result=await consumeRecordedFifoCost(tx,input);
 }catch(error){
  if(!(error instanceof AcquisitionEvidenceError))throw error;
  // Preserve general/legacy transfers; this weighted estimate is never promoted
  // to a verified job cost. No lineage is written for a partly verified transfer.
  const unitCost=await consumeFifoCost(tx,{...input,fallbackUnitCost:line.productVariant.baseCost});
  await tx.stockTransferLine.update({where:{id:line.id},data:{unitCostSnapshot:unitCost}});
  return {verified:false};
 }
 for(const [index,a] of result.costLayers.entries()){
  await tx.$executeRaw`INSERT INTO verified_transfer_cost_allocations(id,transfer_line_id,parent_layer_id,allocation_index,quantity,unit_cost)
    VALUES(${randomUUID()},${line.id},${a.layerId},${index},${new Prisma.Decimal(a.quantity)},${new Prisma.Decimal(a.unitCost)})`;
 }
 await tx.stockTransferLine.update({where:{id:line.id},data:{unitCostSnapshot:result.unitCost}});
 return {verified:true};
}
export async function receiveTransferCost(tx:Prisma.TransactionClient,s:TransferScope){
 const line=await trustedLine(tx,s,'IN_TRANSIT');
 if(line.unitCostSnapshot==null)throw conflict('Transfer cost snapshot is missing');
 const allocations=await tx.$queryRaw<{id:string;parent_layer_id:string;allocation_index:number;quantity:Prisma.Decimal;unit_cost:Prisma.Decimal;received_layer_id:string|null}[]>`
   SELECT id,parent_layer_id,allocation_index,quantity,unit_cost,received_layer_id FROM verified_transfer_cost_allocations WHERE transfer_line_id=${line.id} ORDER BY allocation_index FOR UPDATE`;
 const base={tenantId:s.tenantId,locationId:line.transfer.toLocationId,productVariantId:line.productVariantId};
 if(!allocations.length){
  await tx.inventoryCostLayer.create({data:{...base,sourceType:'STOCK_TRANSFER',sourceId:line.transfer.id,quantityReceived:line.quantity,quantityRemaining:line.quantity,unitCost:line.unitCostSnapshot}});
  return {verified:false};
 }
 if(allocations.length>100||allocations.some(a=>a.received_layer_id||a.quantity.lte(0)||a.unit_cost.lt(0)))throw conflict('Transfer cost allocation is invalid or already received');
 let quantity=new Prisma.Decimal(0),total=new Prisma.Decimal(0);
 for(const a of allocations){
  const parent=await tx.inventoryCostLayer.findUnique({where:{id:a.parent_layer_id}});
  if(!parent||parent.tenantId!==s.tenantId||parent.locationId!==line.transfer.fromLocationId||parent.productVariantId!==line.productVariantId||
      !parent.unitCost.eq(a.unit_cost)||a.quantity.gt(parent.quantityReceived.minus(parent.quantityRemaining)))throw conflict('Transfer cost parent does not reconcile');
  await assertLayerAcquisition(tx,parent);
  quantity=quantity.plus(a.quantity);total=total.plus(a.quantity.mul(a.unit_cost));
 }
 if(!quantity.eq(line.quantity)||!total.div(quantity).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP).eq(line.unitCostSnapshot))throw conflict('Transfer cost allocation does not reconcile');
 const receivedAt=new Date();
 for(const a of allocations){
  const child=await tx.inventoryCostLayer.create({data:{...base,id:'verified-transfer-'+line.id+'-'+String(a.allocation_index).padStart(2,'0'),receivedAt,sourceType:'VERIFIED_STOCK_TRANSFER',sourceId:a.id,quantityReceived:a.quantity,quantityRemaining:a.quantity,unitCost:a.unit_cost}});
  const count=await tx.$executeRaw`UPDATE verified_transfer_cost_allocations SET received_layer_id=${child.id} WHERE id=${a.id} AND received_layer_id IS NULL`;
  if(count!==1)throw conflict('Transfer cost allocation already received');
 }
 return {verified:true};
}
