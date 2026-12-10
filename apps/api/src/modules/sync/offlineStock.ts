import { InventoryMovementType, Prisma } from '@prisma/client';
import { conflict } from '../../lib/errors.js';
import { postInventoryMovement } from '../inventory/service.js';

const referenceType = 'OFFLINE_REGISTER_LEASE';
type Scope = { id: string; tenantId: string; locationId: string; deviceId: string; userId: string };
type Allocation = { productVariantId: string; quantity: number };

export async function reserveOfflineStock(tx: Prisma.TransactionClient, scope: Scope, allocations: Allocation[]) {
  for (const row of [...allocations].sort((a,b)=>a.productVariantId.localeCompare(b.productVariantId))) {
    await postInventoryMovement(tx, { tenantId:scope.tenantId,locationId:scope.locationId,productVariantId:row.productVariantId,
      movementType:InventoryMovementType.RESERVATION,quantity:row.quantity,referenceType,referenceId:scope.id,performedBy:scope.userId,deviceId:scope.deviceId });
    await tx.inventoryReservation.create({data:{tenantId:scope.tenantId,locationId:scope.locationId,productVariantId:row.productVariantId,
      referenceType,referenceId:scope.id,quantity:row.quantity}});
  }
}

export async function offlineStockRemaining(tx: Prisma.TransactionClient, scope: Scope) {
  const rows = await tx.inventoryReservation.findMany({where:{tenantId:scope.tenantId,locationId:scope.locationId,
    referenceType,referenceId:scope.id,status:'ACTIVE'}});
  return rows.map(r=>({productVariantId:r.productVariantId,quantity:r.quantity.toString()}));
}

// Reservation consumption and the sale movement share one serializable
// transaction. Release only the exact lease's stock, never another reservation.
export async function consumeOfflineStock(tx: Prisma.TransactionClient, scope: Scope, productVariantId: string, quantity: number) {
  const qty = new Prisma.Decimal(quantity);
  const row = await tx.inventoryReservation.findFirst({where:{tenantId:scope.tenantId,locationId:scope.locationId,
    referenceType,referenceId:scope.id,productVariantId,status:'ACTIVE'}});
  if(!row||row.quantity.lt(qty))throw conflict('Offline sale exceeds its reserved stock. Keep the cash receipt for reconciliation.');
  const remaining=row.quantity.minus(qty);
  await postInventoryMovement(tx,{tenantId:scope.tenantId,locationId:scope.locationId,productVariantId,
    movementType:InventoryMovementType.RESERVATION_RELEASE,quantity:qty,referenceType,referenceId:scope.id,
    performedBy:scope.userId,deviceId:scope.deviceId});
  const updated=await tx.inventoryReservation.updateMany({where:{id:row.id,tenantId:scope.tenantId,status:'ACTIVE',quantity:row.quantity},
    data:{quantity:remaining,status:remaining.eq(0)?'CONSUMED':'ACTIVE'}});
  if(updated.count!==1)throw conflict('Offline stock reservation changed; retry reconciliation.');
}

export async function releaseOfflineStock(tx: Prisma.TransactionClient, scope: Scope) {
  const rows=await tx.inventoryReservation.findMany({where:{tenantId:scope.tenantId,locationId:scope.locationId,
    referenceType,referenceId:scope.id,status:'ACTIVE'},orderBy:{productVariantId:'asc'}});
  for(const row of rows) {
    if(row.quantity.gt(0))await postInventoryMovement(tx,{tenantId:scope.tenantId,locationId:scope.locationId,productVariantId:row.productVariantId,
      movementType:InventoryMovementType.RESERVATION_RELEASE,quantity:row.quantity,referenceType,referenceId:scope.id,
      performedBy:scope.userId,deviceId:scope.deviceId});
    const updated=await tx.inventoryReservation.updateMany({where:{id:row.id,tenantId:scope.tenantId,status:'ACTIVE',quantity:row.quantity},
      data:{quantity:0,status:'RELEASED'}});
    if(updated.count!==1)throw conflict('Offline stock reservation changed; retry reconciliation.');
  }
}
