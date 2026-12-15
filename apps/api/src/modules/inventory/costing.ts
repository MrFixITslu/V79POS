import { Prisma, type InventoryCostLayer } from '@prisma/client';
import { AppError, conflict } from '../../lib/errors.js';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

export async function consumeFifoCost(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    locationId: string;
    productVariantId: string;
    quantity: Prisma.Decimal.Value;
    fallbackUnitCost: Prisma.Decimal.Value;
  }
) {
  let remaining = D(input.quantity);
  let totalCost = D(0);
  const layers = await tx.inventoryCostLayer.findMany({
    where: {
      tenantId: input.tenantId,
      locationId: input.locationId,
      productVariantId: input.productVariantId,
      quantityRemaining: { gt: 0 }
    },
    orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }]
  });

  for (const layer of layers) {
    if (remaining.lte(0)) break;
    const take = Prisma.Decimal.min(remaining, layer.quantityRemaining);
    totalCost = totalCost.plus(take.mul(layer.unitCost));
    remaining = remaining.minus(take);
    await tx.inventoryCostLayer.update({
      where: { id: layer.id },
      data: { quantityRemaining: { decrement: take } }
    });
  }

  if (remaining.gt(0)) totalCost = totalCost.plus(remaining.mul(D(input.fallbackUnitCost)));
  const quantity = D(input.quantity);
  return quantity.gt(0) ? totalCost.div(quantity) : D(0);
}


// Only these pre-allocation evidence failures may fall back to unverified retail
// costing during a physical stock transfer. Concurrency/database errors must abort.
export class AcquisitionEvidenceError extends AppError {
  constructor(message:string){super(message,409,'ACQUISITION_EVIDENCE_REQUIRED')}
}
const unverified=(message:string)=>new AcquisitionEvidenceError(message);
export async function assertLayerAcquisition(tx:Prisma.TransactionClient,layer:InventoryCostLayer,visited=new Set<string>()){
  if(visited.size>=24||visited.has(layer.id))throw unverified('Inventory acquisition provenance requires reconciliation');
  visited.add(layer.id);
  if(layer.unitCost.lt(0)||!layer.sourceId||layer.quantityReceived.lte(0)||layer.quantityRemaining.lt(0)||layer.quantityRemaining.gt(layer.quantityReceived))throw unverified('Inventory cost layer lacks valid source evidence');
  if(layer.sourceType==='GOODS_RECEIPT'){
    const receipt=await tx.goodsReceiptLine.findFirst({where:{id:layer.sourceId,productVariantId:layer.productVariantId,receipt:{tenantId:layer.tenantId,locationId:layer.locationId}},include:{receipt:{include:{purchaseOrder:true}}}});
    if(!receipt||!receipt.landedUnitCost.eq(layer.unitCost)||receipt.receipt.purchaseOrder.tenantId!==layer.tenantId||!receipt.receivedQty.eq(layer.quantityReceived))throw unverified('Inventory acquisition receipt does not reconcile');
    const tenant=await tx.tenant.findUnique({where:{id:layer.tenantId},select:{currency:true}});
    if(!tenant||receipt.receipt.purchaseOrder.currency!==tenant.currency)throw unverified('Inventory acquisition currency requires reconciliation');
    return;
  }
  if(layer.sourceType!=='VERIFIED_STOCK_TRANSFER')throw unverified('Inventory acquisition provenance requires reconciliation');
  const rows=await tx.$queryRaw<{parent_id:string;quantity:Prisma.Decimal;unit_cost:Prisma.Decimal;tenant_id:string;from_location:string;to_location:string;variant_id:string;status:string;line_quantity:Prisma.Decimal}[]>`
    SELECT a.parent_layer_id AS parent_id,a.quantity,a.unit_cost,t."tenantId" AS tenant_id,
      t."fromLocationId" AS from_location,t."toLocationId" AS to_location,l."productVariantId" AS variant_id,t.status::text AS status,l.quantity AS line_quantity
    FROM verified_transfer_cost_allocations a JOIN "StockTransferLine" l ON l.id=a.transfer_line_id
    JOIN "StockTransfer" t ON t.id=l."stockTransferId"
    WHERE a.id=${layer.sourceId} AND a.received_layer_id=${layer.id}`;
  const evidence=rows[0];
  if(rows.length!==1||!evidence||evidence.status!=='RECEIVED'||evidence.tenant_id!==layer.tenantId||evidence.to_location!==layer.locationId||
    evidence.variant_id!==layer.productVariantId||!evidence.quantity.eq(layer.quantityReceived)||!evidence.unit_cost.eq(layer.unitCost)||evidence.quantity.gt(evidence.line_quantity))
    throw unverified('Inventory transfer acquisition provenance requires reconciliation');
  const parent=await tx.inventoryCostLayer.findUnique({where:{id:evidence.parent_id}});
  if(!parent||parent.tenantId!==layer.tenantId||parent.locationId!==evidence.from_location||parent.productVariantId!==layer.productVariantId||
     !parent.unitCost.eq(layer.unitCost)||evidence.quantity.gt(parent.quantityReceived.minus(parent.quantityRemaining)))
    throw unverified('Inventory transfer acquisition parent does not reconcile');
  await assertLayerAcquisition(tx,parent,visited);
}

// Job-cost receipts must use complete recorded layers, never catalogue fallback costs.
// Existing general retail costing retains its existing behaviour.
export async function consumeRecordedFifoCost(
  tx: Prisma.TransactionClient,
  input: {tenantId:string;locationId:string;productVariantId:string;quantity:Prisma.Decimal.Value}
) {
  const quantity = D(input.quantity);
  if (!quantity.gt(0)) throw conflict('Job-cost quantity must be positive');
  const layers = await tx.inventoryCostLayer.findMany({
    where:{tenantId:input.tenantId,locationId:input.locationId,productVariantId:input.productVariantId,quantityRemaining:{gt:0}},
    orderBy:[{receivedAt:'asc'},{id:'asc'}]
  });
  let remaining=quantity, totalCost=D(0);
  const allocations: {layerId:string;sourceType:string;sourceId:string;quantity:string;unitCost:string}[]=[];
  for(const layer of layers){
    if(remaining.lte(0))break;
    await assertLayerAcquisition(tx,layer);

    const take=Prisma.Decimal.min(remaining,layer.quantityRemaining);
    allocations.push({layerId:layer.id,sourceType:layer.sourceType,sourceId:layer.sourceId,quantity:take.toString(),unitCost:layer.unitCost.toString()});
    remaining=remaining.minus(take);totalCost=totalCost.plus(take.mul(layer.unitCost));
    if(allocations.length>100)throw conflict('Issue stock in smaller batches to preserve cost provenance');
  }
  if(remaining.gt(0))throw unverified('Recorded FIFO cost layers are insufficient; reconcile acquisition costs before job issue');
  const totalCostMinor=totalCost.mul(100).toFixed(0,Prisma.Decimal.ROUND_HALF_UP);
  if(D(totalCostMinor).gt('100000000000'))throw conflict('Job cost exceeds supported receipt range');
  for(const a of allocations){
    const changed=await tx.inventoryCostLayer.updateMany({
      where:{id:a.layerId,tenantId:input.tenantId,locationId:input.locationId,productVariantId:input.productVariantId,quantityRemaining:{gte:D(a.quantity)}},
      data:{quantityRemaining:{decrement:D(a.quantity)}}
    });
    if(changed.count!==1)throw conflict('Inventory cost allocation changed; retry the issue');
  }
  return {unitCost:totalCost.div(quantity).toDecimalPlaces(4,Prisma.Decimal.ROUND_HALF_UP),totalCostMinor,costLayers:allocations};
}
