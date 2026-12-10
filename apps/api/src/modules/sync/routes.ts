import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { issueOfflineCatalogueProof, verifyOfflineCatalogueProof } from '../../lib/offline-catalog-proof.js';
import { writeAudit } from '../../lib/audit.js';
import { serializable } from '../../lib/transactions.js';
import { Prisma } from '@prisma/client';
import { conflict, notFound } from '../../lib/errors.js';
import { assertLocationAccess, hasPermission, requirePermission } from '../auth/context.js';
import { reserveOfflineStock, offlineStockRemaining, releaseOfflineStock } from './offlineStock.js';

export async function syncRoutes(app: FastifyInstance) {
  app.post('/v1/devices', { preHandler: requirePermission('devices.manage') }, async request => {
    const body = z.object({ name: z.string().min(1).max(100), deviceKey: z.string().min(8).max(120), locationId: z.string(), registerId: z.string().optional() }).parse(request.body);
    assertLocationAccess(request, body.locationId);
    return serializable(async tx => {
      const tenantId = request.auth.tenantId;
      const existing = await tx.device.findUnique({ where: { tenantId_deviceKey: { tenantId, deviceKey: body.deviceKey } } });
      if (existing) {
        assertLocationAccess(request, existing.locationId);
        if(!existing.active&&await tx.offlineRecoveryIncident.count({where:{tenantId,deviceId:existing.id,resolvedAt:{not:null}}}))throw conflict('Recovered lost device cannot be reactivated; enrol a new device');
        const nextRegisterId = body.registerId ?? existing.registerId;
        if (existing.locationId !== body.locationId || existing.registerId !== nextRegisterId) {
          const unresolved = await tx.offlineRegisterLease.count({ where: { tenantId, deviceId: existing.id, reconciledAt: null } });
          if (unresolved) throw conflict('Reconcile this device before changing its register or location');
        }
      }
      const registerId = body.registerId ?? existing?.registerId ?? undefined;
      if (registerId) {
        const register = await tx.register.findFirst({ where: { id: registerId, tenantId, locationId: body.locationId, active: true } });
        if (!register) throw notFound('Active register not found at the selected location');
      }
      return tx.device.upsert({ where: { tenantId_deviceKey: { tenantId, deviceKey: body.deviceKey } }, create: { tenantId, ...body }, update: { name: body.name, locationId: body.locationId, registerId, active: true } });
    });
  });

  app.post('/v1/sync/bootstrap', { preHandler: requirePermission('sales.create') }, async request => {
    const body = z.object({ deviceKey: z.string().min(8).max(120), allocations:z.array(z.object({
      productVariantId:z.string().min(1).max(200),quantity:z.number().positive().max(1000000).refine(n=>new Prisma.Decimal(n).decimalPlaces()<=4)
    }).strict()).max(100).default([]) }).strict().parse(request.body);
    if(new Set(body.allocations.map(a=>a.productVariantId)).size!==body.allocations.length)throw conflict('Duplicate offline allocation');
    if(body.allocations.length&&!hasPermission(request.auth,'devices.manage'))throw conflict('Manager permission is required to allocate offline stock');
    // Read device, catalogue and revision in a single transaction. Concurrent
    // revision allocation may encounter a unique collision before SSI retries.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await serializable(async tx => {
          const [tenant, device] = await Promise.all([
            tx.tenant.findUnique({ where: { id: request.auth.tenantId } }),
            tx.device.findUnique({ where: { tenantId_deviceKey: { tenantId: request.auth.tenantId, deviceKey: body.deviceKey } } })
          ]);
          if (!tenant?.offlineSalesEnabled) throw conflict('Offline sales are disabled for this tenant');
          if (!device?.active || !device.registerId) throw notFound('Registered offline register device not found');
          assertLocationAccess(request, device.locationId);
          const register = await tx.register.findFirst({ where: { id: device.registerId, tenantId: tenant.id, locationId: device.locationId, active: true } });
          if (!register) throw notFound('Active registered device register not found');
          const session = await tx.registerSession.findFirst({ where: { tenantId: tenant.id, registerId: register.id, status: 'OPEN' } });
          if (!session) throw conflict('Open the register before preparing offline cash');
          // Replay a lost bootstrap response rather than strand another obligation.
          const existing = await tx.offlineRegisterLease.findFirst({ where: { tenantId: tenant.id, deviceId: device.id, reconciledAt: null } });
          if (existing) {
            if (existing.registerSessionId !== session.id)
              throw conflict('This device has an unreconciled earlier register session');
            const revision = await tx.catalogRevision.findUniqueOrThrow({ where: { tenantId_revision: { tenantId: tenant.id, revision: existing.catalogRevision } }, include: { items: { include: { productVariant: { include: { product: true } } } } } });
            const remaining=await offlineStockRemaining(tx,{id:existing.id,tenantId:tenant.id,locationId:device.locationId,deviceId:device.id,userId:request.auth.userId});
            return { device: { id: device.id, locationId: device.locationId, registerId: register.id },
              registerSessionId: session.id, revision: revision.revision, expiresAt: revision.expiresAt,
              remainingAllocations:remaining, existingAllocation:true,
              catalogueProof: issueOfflineCatalogueProof({ tenantId: tenant.id, deviceId: device.id, locationId: device.locationId, registerId: register.id, revision: revision.revision }),
              products: revision.items.filter(i => i.active).map(i => ({ productVariantId: i.productVariantId, sku: i.sku, barcode: i.productVariant.barcode, name: i.name, sellPrice: i.sellPrice, taxRate: i.taxRate, trackStock: i.productVariant.trackStock, productType: i.productVariant.product.productType, requiresExpiry: i.productVariant.requiresExpiry })) };
          }
          const latest = await tx.catalogRevision.findFirst({ where: { tenantId: tenant.id }, orderBy: { revision: 'desc' } });
          const expiresAt = new Date(Date.now() + tenant.offlineMaxSnapshotHours * 3600_000);
          const variants = await tx.productVariant.findMany({ where: { tenantId: tenant.id, active: true, product: { active: true } }, include: { product: { select: { name: true, productType: true } } } });
          const revision = await tx.catalogRevision.create({ data: { tenantId: tenant.id, revision: (latest?.revision ?? 0) + 1, expiresAt } });
          if (variants.length) await tx.catalogSnapshotItem.createMany({ data: variants.map(v => ({ catalogRevisionId: revision.id, productVariantId: v.id, sku: v.sku, name: `${v.product.name} — ${v.name}`, sellPrice: v.sellPrice, taxRate: v.taxRate, active: true })) });
          const eligible=new Set(variants.filter(v=>v.trackStock&&!v.requiresExpiry&&!['SERIALIZED','LOT_TRACKED'].includes(v.product.productType)).map(v=>v.id));
          if(body.allocations.some(a=>!eligible.has(a.productVariantId)))throw conflict('Offline stock must be an active standard tracked product');
          const lease=await tx.offlineRegisterLease.create({ data: { tenantId: tenant.id, deviceId: device.id, registerSessionId: session.id, catalogRevision: revision.revision, issuedBy: request.auth.userId } });
          const scope={id:lease.id,tenantId:tenant.id,locationId:device.locationId,deviceId:device.id,userId:request.auth.userId};
          await reserveOfflineStock(tx,scope,body.allocations);
          const remaining=await offlineStockRemaining(tx,scope);
          await writeAudit(tx, { tenantId: tenant.id, actorUserId: request.auth.userId, action: 'offline.register_issued', resourceType: 'RegisterSession', resourceId: session.id, deviceId: device.id, after: { catalogRevision: revision.revision } });
          await tx.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
          return { device: { id: device.id, locationId: device.locationId, registerId: register.id },
            registerSessionId: session.id, revision: revision.revision, expiresAt,
            remainingAllocations:remaining, existingAllocation:false,
            catalogueProof: issueOfflineCatalogueProof({ tenantId: tenant.id, deviceId: device.id, locationId: device.locationId, registerId: register.id, revision: revision.revision }),
            products: variants.map(v => ({ productVariantId: v.id, sku: v.sku, barcode: v.barcode, name: `${v.product.name} — ${v.name}`, sellPrice: v.sellPrice, taxRate: v.taxRate, trackStock: v.trackStock, productType: v.product.productType, requiresExpiry: v.requiresExpiry })) };
        });
      } catch (error) {
        const target = error instanceof Prisma.PrismaClientKnownRequestError ? error.meta?.target : undefined;
        const revisionCollision = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' &&
          (Array.isArray(target) ? target.includes('tenantId') && target.includes('revision') : typeof target === 'string' && target.includes('CatalogRevision') && target.includes('revision'));
        if (!revisionCollision || attempt === 3) throw error;
      }
    }
    throw conflict('Catalogue revision allocation unavailable');
  });

  app.post('/v1/sync/reconcile-register', { preHandler: requirePermission('sales.create') }, async request => {
    const body = z.object({ deviceKey: z.string().min(8).max(120), catalogRevision: z.number().int().positive(),
      registerSessionId: z.string().min(1), catalogueProof: z.string().regex(/^[a-f0-9]{64}$/), queueFrozenAndEmpty: z.literal(true) }).parse(request.body);
    return serializable(async tx => {
      const tenantId = request.auth.tenantId;
      const device = await tx.device.findUnique({ where: { tenantId_deviceKey: { tenantId, deviceKey: body.deviceKey } } });
      if (!device?.registerId) throw notFound('Registered offline device not found');
      assertLocationAccess(request, device.locationId);
      const lease = await tx.offlineRegisterLease.findUnique({ where: { tenantId_catalogRevision: { tenantId, catalogRevision: body.catalogRevision } }, include: { registerSession: true } });
      if (!lease || lease.deviceId !== device.id || lease.registerSessionId !== body.registerSessionId ||
          lease.registerSession.tenantId !== tenantId || lease.registerSession.registerId !== device.registerId ||
          !verifyOfflineCatalogueProof(body.catalogueProof, { tenantId, deviceId: device.id, locationId: device.locationId, registerId: device.registerId, revision: body.catalogRevision }))
        throw conflict('Offline register obligation does not match this device and session');
      if (!lease.reconciledAt) {
        if (lease.registerSession.status !== 'OPEN') throw conflict('Closed register requires manual cash reconciliation');
        await releaseOfflineStock(tx,{id:lease.id,tenantId,locationId:device.locationId,deviceId:device.id,userId:request.auth.userId});
        await tx.offlineRegisterLease.update({ where: { id: lease.id }, data: { reconciledAt: new Date(), reconciledBy: request.auth.userId } });
        await writeAudit(tx, { tenantId, actorUserId: request.auth.userId, action: 'offline.register_reconciled', resourceType: 'RegisterSession', resourceId: lease.registerSessionId, deviceId: device.id, after: { catalogRevision: lease.catalogRevision, deviceAttestedFrozenAndEmpty: true } });
      }
      return { ok: true, deviceId: device.id, registerSessionId: lease.registerSessionId, catalogRevision: lease.catalogRevision, state: 'reconciled' };
    });
  });

  app.get('/v1/inventory/exceptions', { preHandler: requirePermission('inventory.read') }, async request => ({
    exceptions: await prisma.inventoryException.findMany({ where: { tenantId: request.auth.tenantId, resolvedAt: null, ...(request.auth.allLocations ? {} : { locationId: { in: [...request.auth.locationIds] } }) }, orderBy: { createdAt: 'desc' }, take: 200 })
  }));

  app.post('/v1/inventory/exceptions/:id/resolve', { preHandler: requirePermission('inventory.adjust') }, async request => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z.object({ notes: z.string().min(3).max(1000) }).parse(request.body);
    const row = await prisma.inventoryException.findFirst({ where: { id, tenantId: request.auth.tenantId } });
    if (!row) throw notFound('Inventory exception not found');
    assertLocationAccess(request, row.locationId);
    return prisma.inventoryException.update({ where: { id }, data: { resolvedAt: new Date(), resolvedBy: request.auth.userId, notes: body.notes } });
  });
}
