import type { FastifyInstance, FastifyRequest } from 'fastify';
import { InventoryMovementType, Prisma, StockTransferPurpose } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { serializable } from '../../lib/transactions.js';
import { businessNumber } from '../../lib/numbering.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { requirePermission } from '../auth/context.js';
import { postInventoryMovement } from '../inventory/service.js';
import { consumeRecordedFifoCost } from '../inventory/costing.js';
import { writeAudit } from '../../lib/audit.js';
import { emitEvent } from '../../lib/outbox.js';
import { technicianItemSchema, technicianRequestSchema, technicianUseSchema } from './validation.js';

async function custody(tx: Prisma.TransactionClient, request: FastifyRequest) {
  const mobile = await tx.location.findFirst({
    where: { tenantId: request.auth.tenantId, custodianUserId: request.auth.userId, active: true, type: 'MOBILE' }
  });
  if (!mobile || !request.auth.locationIds.has(mobile.id)) throw forbidden('No assigned technician stock location');
  return mobile;
}

async function checkAllocations(tx: Prisma.TransactionClient, input: z.infer<typeof technicianItemSchema>,
  tenantId: string, fromLocationId: string) {
  const variant = await tx.productVariant.findFirst({
    where: { id: input.productVariantId, tenantId, active: true, trackStock: true, product: { active: true } },
    include: { product: true }
  });
  if (!variant) throw notFound('Stock-tracked item not found');
  if (variant.product.productType === 'SERIALIZED') {
    if (!Number.isInteger(input.quantity) || input.serialNumberIds.length !== input.quantity ||
      new Set(input.serialNumberIds).size !== input.serialNumberIds.length) {
      throw conflict('Specify one distinct serial number per unit');
    }
    const serials = await tx.inventorySerial.findMany({
      where: { id: { in: input.serialNumberIds }, tenantId, locationId: fromLocationId,
        productVariantId: variant.id, status: 'AVAILABLE' }
    });
    if (serials.length !== input.serialNumberIds.length) throw conflict('One or more serials are unavailable');
  } else if (input.serialNumberIds.length) throw conflict('Serials are not used for this item');

  if (variant.product.productType === 'LOT_TRACKED' || variant.requiresExpiry) {
    if (new Set(input.lotAllocations.map(a => a.lotId)).size !== input.lotAllocations.length ||
      Math.abs(input.lotAllocations.reduce((sum, a) => sum + a.quantity, 0) - input.quantity) > 0.0001) {
      throw conflict('Specify unique lots totalling the requested quantity');
    }
    for (const line of input.lotAllocations) {
      const lot = await tx.inventoryLot.findFirst({
        where: { id: line.lotId, tenantId, locationId: fromLocationId, productVariantId: variant.id }
      });
      if (!lot || lot.quantityOnHand.lt(line.quantity)) throw conflict('Lot is unavailable or insufficient');
    }
  } else if (input.lotAllocations.length) throw conflict('Lots are not used for this item');
  return variant;
}

import { verifySellableLotAllocations } from '../../lib/lot-quarantine.js';
export async function technicianRoutes(app: FastifyInstance) {
  // Provision a dedicated custody location once; it never grants unrestricted warehouse access.
  app.post('/v1/technician/assign', { preHandler: requirePermission('team.write') }, async request => {
    if (!['OWNER', 'ADMIN'].includes(request.auth.roleKey)) throw forbidden('Only business owners or administrators can assign technician stock');
    const body = z.object({ userId: z.string().min(1).max(200), displayName: z.string().trim().min(2).max(100) }).parse(request.body);
    return serializable(async tx => {
      const member = await tx.membership.findUnique({
        where: { tenantId_userId: { tenantId: request.auth.tenantId, userId: body.userId } }
      });
      if (!member?.active || member.roleKey !== 'TECHNICIAN') throw conflict('User must have an active TECHNICIAN membership');
      let mobile = await tx.location.findFirst({
        where: { tenantId: request.auth.tenantId, custodianUserId: body.userId }
      });
      if (mobile && mobile.type !== 'MOBILE') throw conflict('Custody location has invalid type');
      if (!mobile) mobile = await tx.location.create({
        data: { tenantId: request.auth.tenantId, name: body.displayName + ' · Technician Stock',
          code: 'TECH-' + crypto.randomUUID().slice(0, 12).toUpperCase(), type: 'MOBILE', custodianUserId: body.userId }
      });
      else if (!mobile.active) mobile = await tx.location.update({ where: { id: mobile.id }, data: { active: true } });
      await tx.userLocationAccess.upsert({
        where: { membershipId_locationId: { membershipId: member.id, locationId: mobile.id } },
        create: { membershipId: member.id, locationId: mobile.id }, update: {}
      });
      await writeAudit(tx, { tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        action: 'technician.location_assigned', resourceType: 'Location', resourceId: mobile.id,
        after: { userId: body.userId } });
      return { location: { id: mobile.id, name: mobile.name, code: mobile.code } };
    });
  });

  app.get('/v1/technician/workspace', { preHandler: requirePermission('inventory.technician') }, async request => {
    const mobile = await custody(prisma, request);
    const tenantId = request.auth.tenantId;
    const [inventory, warehouses, products, transfers, usage, serials, lots] = await Promise.all([
      prisma.inventoryBalance.findMany({
        where: { tenantId, locationId: mobile.id },
        include: { productVariant: { select: { id: true, sku: true, name: true, requiresExpiry: true,
          product: { select: { name: true, productType: true } } } } }, orderBy: { updatedAt: 'desc' }
      }),
      prisma.location.findMany({ where: { tenantId, active: true, type: { in: ['WAREHOUSE', 'STORE'] } },
        select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
      prisma.productVariant.findMany({ where: { tenantId, active: true, trackStock: true, product: { active: true } },
        select: { id: true, sku: true, name: true, requiresExpiry: true,
          product: { select: { name: true, productType: true } } }, orderBy: { sku: 'asc' }, take: 500 }),
      prisma.stockTransfer.findMany({ where: { tenantId, technicianUserId: request.auth.userId },
        select: { id: true, number: true, purpose: true, status: true, createdAt: true,
          jobReference: true,
          lines: { select: { quantity: true, productVariant: { select: { id: true, sku: true, name: true } } } },
          fromLocation: { select: { name: true } }, toLocation: { select: { name: true } } },
        orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.technicianUsage.findMany({ where: { tenantId, technicianUserId: request.auth.userId },
        select: { id: true, productVariantId: true, quantity: true, jobReference: true, createdAt: true },
        orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.inventorySerial.findMany({ where: { tenantId, locationId: mobile.id, status: 'AVAILABLE' },
        select: { id: true, productVariantId: true, serialNumber: true }, take: 500 }),
      prisma.inventoryLot.findMany({ where: { tenantId, locationId: mobile.id, quantityOnHand: { gt: 0 } },
        select: { id: true, productVariantId: true, lotNumber: true, quantityOnHand: true, expiryDate: true }, take: 500 })
    ]);
    return { location: { id: mobile.id, name: mobile.name }, warehouses, products,
      inventory: inventory.map(b => ({ ...b, available: b.onHand.minus(b.reserved).minus(b.committed)
        .minus(b.quarantined).minus(b.damaged).minus(b.expired).toString() })),
      transfers, usage, serials, lots };
  });

  app.post('/v1/technician/requests', { preHandler: requirePermission('inventory.technician') }, async request => {
    const body = technicianRequestSchema.parse(request.body);
    const tenantId = request.auth.tenantId;
    return serializable(async tx => {
      const mobile = await custody(tx, request);
      const existing = await tx.stockTransfer.findFirst({
        where: { tenantId, requestKey: body.requestKey }, include: { lines: { include: { serialAllocations: true, lotAllocations: true } } }
      });
      if (existing) {
        const stored = existing.lines[0];
        const sameSerials = !!stored &&
          stored.serialAllocations.length === body.serialNumberIds.length &&
          stored.serialAllocations.map(a => a.serialId).sort().every((id, index) =>
            id === [...body.serialNumberIds].sort()[index]);
        const sameLots = !!stored &&
          stored.lotAllocations.length === body.lotAllocations.length &&
          stored.lotAllocations.every(a => body.lotAllocations.some(b =>
            a.lotId === b.lotId && a.quantity.equals(b.quantity)));
        const sameAllocations = body.purpose === 'TECHNICIAN_ISSUE'
          ? body.serialNumberIds.length === 0 && body.lotAllocations.length === 0
          : sameSerials && sameLots;
        const sameWarehouse = body.purpose === 'TECHNICIAN_ISSUE'
          ? existing.fromLocationId === body.warehouseId : existing.toLocationId === body.warehouseId;
        if (!sameAllocations || existing.technicianUserId !== request.auth.userId || existing.purpose !== body.purpose ||
            existing.jobReference !== (body.jobReference ?? null) || !sameWarehouse ||
            existing.notes !== body.reason || existing.lines.length !== 1 ||
            existing.lines[0].productVariantId !== body.productVariantId ||
            !existing.lines[0].quantity.equals(body.quantity)) {
          throw conflict('Request key was reused with different details');
        }
        return { id: existing.id, number: existing.number, status: existing.status,
          purpose: existing.purpose, createdAt: existing.createdAt };
      }
      const warehouse = await tx.location.findFirst({
        where: { id: body.warehouseId, tenantId, active: true, type: { in: ['WAREHOUSE', 'STORE'] } }
      });
      if (!warehouse) throw notFound('Warehouse was not found');
      const isIssue = body.purpose === 'TECHNICIAN_ISSUE';
      const source = isIssue ? warehouse.id : mobile.id;
      const target = isIssue ? mobile.id : warehouse.id;
      const variant = await tx.productVariant.findFirst({
        where: { id: body.productVariantId, tenantId, active: true, trackStock: true, product: { active: true } },
        include: { product: true }
      });
      if (!variant) throw notFound('Item was not found');
      // Technicians request quantity only. Warehouse staff allocate exact serials/lots
      // to the pending issue before dispatch, using the warehouse-controlled API.
      if (!isIssue) {
        await checkAllocations(tx, body, tenantId, mobile.id);
        await verifySellableLotAllocations(tx, tenantId, mobile.id, body.productVariantId, body.lotAllocations);
      }
      else if (body.serialNumberIds.length || body.lotAllocations.length) throw conflict('Do not allocate stock from an unassigned warehouse');
      const transfer = await tx.stockTransfer.create({
        data: { tenantId, number: businessNumber('TECH'), fromLocationId: source, toLocationId: target,
          purpose: body.purpose as StockTransferPurpose, technicianUserId: request.auth.userId,
          jobReference: body.jobReference, requestKey: body.requestKey, notes: body.reason,
          createdBy: request.auth.userId, lines: { create: [{ productVariantId: body.productVariantId, quantity: body.quantity }] } },
        include: { lines: true }
      });
      const lineId = transfer.lines[0].id;
      if (body.serialNumberIds.length) await tx.stockTransferSerialAllocation.createMany({
        data: body.serialNumberIds.map(serialId => ({ stockTransferLineId: lineId, serialId }))
      });
      if (body.lotAllocations.length) await tx.stockTransferLotAllocation.createMany({
        data: body.lotAllocations.map(a => ({ stockTransferLineId: lineId, lotId: a.lotId, quantity: a.quantity }))
      });
      await writeAudit(tx, { tenantId, actorUserId: request.auth.userId,
        action: 'technician.stock_requested', resourceType: 'StockTransfer', resourceId: transfer.id,
        after: { purpose: body.purpose, jobReference: body.jobReference, quantity: body.quantity } });
      return { id: transfer.id, number: transfer.number, status: transfer.status,
        purpose: transfer.purpose, createdAt: transfer.createdAt };
    });
  });

  app.post('/v1/technician/use', { preHandler: requirePermission('inventory.technician') }, async request => {
    const body = technicianUseSchema.parse(request.body);
    const tenantId = request.auth.tenantId;
    return serializable(async tx => {
      const mobile = await custody(tx, request);
      const existing = await tx.technicianUsage.findUnique({
        where: { tenantId_requestKey: { tenantId, requestKey: body.requestKey } }
      });
      if (existing) {
        const sameAllocations =
          JSON.stringify(existing.serialNumberIds) === JSON.stringify(body.serialNumberIds) &&
          JSON.stringify(existing.lotAllocations) === JSON.stringify(body.lotAllocations);
        if (!sameAllocations || existing.technicianUserId !== request.auth.userId ||
            existing.productVariantId !== body.productVariantId ||
            !existing.quantity.equals(body.quantity) || existing.jobReference !== body.jobReference) {
          throw conflict('Request key was reused with different details');
        }
        return { id: existing.id, quantity: existing.quantity, jobReference: existing.jobReference, createdAt: existing.createdAt };
      }
      const variant = await checkAllocations(tx, body, tenantId, mobile.id);
      await verifySellableLotAllocations(tx, tenantId, mobile.id, body.productVariantId, body.lotAllocations);
      // Guard serial/lot state even when the same technician submits two parallel requests.
      for (const line of body.lotAllocations) {
        const changed = await tx.inventoryLot.updateMany({
          where: { id: line.lotId, tenantId, locationId: mobile.id, productVariantId: variant.id,
            quantityOnHand: { gte: line.quantity } },
          data: { quantityOnHand: { decrement: line.quantity } }
        });
        if (changed.count !== 1) throw conflict('Lot quantity changed. Refresh stock and retry');
      }
      for (const serialId of body.serialNumberIds) {
        const changed = await tx.inventorySerial.updateMany({
          where: { id: serialId, tenantId, locationId: mobile.id, productVariantId: variant.id, status: 'AVAILABLE' },
          data: { status: 'INSTALLED' }
        });
        if (changed.count !== 1) throw conflict('Serial is no longer available');
      }
      const usageId = crypto.randomUUID();
      await postInventoryMovement(tx, { tenantId, locationId: mobile.id, productVariantId: variant.id,
        movementType: InventoryMovementType.TECHNICIAN_USE, quantity: body.quantity,
        referenceType: 'TECHNICIAN_USAGE', referenceId: usageId, performedBy: request.auth.userId,
        reason: 'Used on job ' + body.jobReference });
      const recordedCost = await consumeRecordedFifoCost(tx, { tenantId, locationId: mobile.id,
        productVariantId: variant.id, quantity: body.quantity });
      const unitCost = recordedCost.unitCost;
      const usage = await tx.technicianUsage.create({ data: {
        id: usageId, tenantId, technicianUserId: request.auth.userId, locationId: mobile.id,
        productVariantId: variant.id, quantity: body.quantity, jobReference: body.jobReference,
        requestKey: body.requestKey, unitCost,
        serialNumberIds: body.serialNumberIds, lotAllocations: body.lotAllocations
      } });
      await writeAudit(tx, { tenantId, actorUserId: request.auth.userId, action: 'technician.stock_used',
        resourceType: 'TechnicianUsage', resourceId: usageId,
        after: { jobReference: body.jobReference, productVariantId: variant.id, quantity: body.quantity } });
      await emitEvent(tx, { tenantId, eventType: 'technician.stock_used',
        aggregateType: 'TechnicianUsage', aggregateId: usageId,
        payload: { jobReference: body.jobReference, productVariantId: variant.id,
          quantity: new Prisma.Decimal(body.quantity).toString(), unitCost: unitCost.toString(),
          costBasis: 'recorded-fifo-v1', costLayers: recordedCost.costLayers, totalCostMinor: recordedCost.totalCostMinor,
          currency: (await tx.tenant.findUniqueOrThrow({where:{id:tenantId},select:{currency:true}})).currency,
          serialNumberIds: body.serialNumberIds,
          lotAllocations: body.lotAllocations.map(a=>({lotId:a.lotId,quantity:new Prisma.Decimal(a.quantity).toString()}))
        } });
      return { id: usage.id, quantity: usage.quantity, jobReference: usage.jobReference, createdAt: usage.createdAt };
    });
  });
}
