import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { issueOfflineCatalogueProof } from '../../lib/offline-catalog-proof.js';
import { serializable } from '../../lib/transactions.js';
import { Prisma } from '@prisma/client';
import { conflict, notFound } from '../../lib/errors.js';
import { assertLocationAccess, requirePermission } from '../auth/context.js';

export async function syncRoutes(app: FastifyInstance) {
  app.post('/v1/devices', { preHandler: requirePermission('devices.manage') }, async request => {
    const body = z.object({ name: z.string().min(1).max(100), deviceKey: z.string().min(8).max(120), locationId: z.string(), registerId: z.string().optional() }).parse(request.body);
    assertLocationAccess(request, body.locationId);
    if (body.registerId) {
      const register = await prisma.register.findFirst({ where: { id: body.registerId, tenantId: request.auth.tenantId, locationId: body.locationId } });
      if (!register) throw notFound('Register not found at the selected location');
    }
    return prisma.device.upsert({ where: { tenantId_deviceKey: { tenantId: request.auth.tenantId, deviceKey: body.deviceKey } }, create: { tenantId: request.auth.tenantId, ...body }, update: { name: body.name, locationId: body.locationId, registerId: body.registerId, active: true } });
  });

  app.post('/v1/sync/bootstrap', { preHandler: requirePermission('sales.create') }, async request => {
    const body = z.object({ deviceKey: z.string().min(8) }).parse(request.body);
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
          const latest = await tx.catalogRevision.findFirst({ where: { tenantId: tenant.id }, orderBy: { revision: 'desc' } });
          const expiresAt = new Date(Date.now() + tenant.offlineMaxSnapshotHours * 3600_000);
          const variants = await tx.productVariant.findMany({ where: { tenantId: tenant.id, active: true, product: { active: true } }, include: { product: { select: { name: true, productType: true } } } });
          const revision = await tx.catalogRevision.create({ data: { tenantId: tenant.id, revision: (latest?.revision ?? 0) + 1, expiresAt } });
          if (variants.length) await tx.catalogSnapshotItem.createMany({ data: variants.map(v => ({ catalogRevisionId: revision.id, productVariantId: v.id, sku: v.sku, name: `${v.product.name} — ${v.name}`, sellPrice: v.sellPrice, taxRate: v.taxRate, active: true })) });
          await tx.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
          return { device: { id: device.id, locationId: device.locationId, registerId: register.id },
            revision: revision.revision, expiresAt,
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
