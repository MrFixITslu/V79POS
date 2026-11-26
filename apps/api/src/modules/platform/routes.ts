import type { FastifyInstance } from 'fastify';
import { ShipmentStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { config } from '../../lib/config.js';
import { verifyPlatformSignature } from '../../lib/platform-signature.js';
import { builtInRoleKeys } from '../auth/context.js';
import { applyHubOrgNameSync, hubOrgNameSchema, HubOrgNameConflict } from './organization-name-sync.js';
import { canHubDeactivatePosRole, defaultHubTeamLocationCode, hubTeamRoles, posRoleForHubTeamRole } from './team-provisioning.js';

const provisionSchema = z.object({
  organization: z.object({ id: z.string().min(8).max(100), name: z.string().min(1).max(180), slug: z.string().min(1).max(100) }),
  user: z.object({ id: z.string().uuid() }),
  role: z.literal('owner')
});

const organizationNameSchema = z.object({
  organizationId: z.string().min(8).max(100),
  name: z.string().trim().min(2).max(120).refine(name => !/[\u0000-\u001f\u007f]/.test(name)),
});

const teamMemberProvisionSchema = z.object({
  organizationId: z.string().min(8).max(100),
  user: z.object({ id: z.string().uuid() }),
  role: z.enum(hubTeamRoles),
});

const teamMemberDeprovisionSchema = z.object({
  organizationId: z.string().min(8).max(100),
  user: z.object({ id: z.string().uuid() }),
});

export async function platformRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/api/platform/')) return;
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const body = request.method === 'GET' ? '' : JSON.stringify(request.body ?? {});
    if (request.headers['x-v79-service-id'] !== 'v79-hub' || !verifyPlatformSignature({
      method: request.method, pathname, timestamp: String(request.headers['x-v79-timestamp'] ?? ''),
      signature: String(request.headers['x-v79-signature'] ?? ''), body, secret: config.V79_PLATFORM_SHARED_SECRET
    })) return reply.code(401).send({ error: 'Invalid V79 platform signature.' });
  });

  // HMAC authentication is enforced by the existing platform preHandler.
  app.post('/api/platform/organization/name/sync', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const body = hubOrgNameSchema.parse(request.body);
    try {
      // Acknowledgement is returned only after the transaction commits.
      await prisma.$transaction(tx => applyHubOrgNameSync(tx, body));
    } catch (error) {
      if (error instanceof HubOrgNameConflict) {
        return reply.code(409).send({ error: 'Organisation name sync conflict' });
      }
      throw error;
    }
    return {
      accepted: true, eventId: body.eventId, organizationId: body.organizationId,
      destination: body.destination, name: body.name, nameRevision: body.nameRevision,
    };
  });

  app.post('/api/platform/provision', async request => {
    const { organization, user } = provisionSchema.parse(request.body);
    await prisma.$transaction(async tx => {
      // Lock first: provisioning and name-sync use the same row-level fence.
      const locked = await tx.$queryRaw<Array<{ id: string; slug: string }>>`
        SELECT "id", "slug" FROM "Tenant" WHERE "id" = ${organization.id} FOR UPDATE
      `;
      const existing = locked[0];
      if (existing && existing.slug !== organization.slug) throw new Error('Hub organisation slug mismatch');
      if (!existing) {
        await tx.tenant.create({ data: { id: organization.id, name: organization.name, slug: organization.slug, currency: 'XCD', timezone: 'America/St_Lucia' } });
      } else {
        const synced = await tx.$queryRaw<Array<{ organization_id: string }>>`
          SELECT "organization_id" FROM "hub_org_name_state" WHERE "organization_id" = ${organization.id}
        `;
        // Provisioning is not a name-change event. Do not reverse a newer Hub rename.
        if (!synced.length) {
          await tx.tenant.update({ where: { id: organization.id }, data: { name: organization.name } });
        }
      }
      for (const key of builtInRoleKeys()) {
        await tx.tenantRole.upsert({ where: { tenantId_key: { tenantId: organization.id, key } }, create: { tenantId: organization.id, key, name: key[0] + key.slice(1).toLowerCase(), builtIn: true }, update: {} });
      }
      await tx.membership.upsert({ where: { tenantId_userId: { tenantId: organization.id, userId: user.id } }, create: { tenantId: organization.id, userId: user.id, roleKey: 'OWNER' }, update: { roleKey: 'OWNER', active: true } });
      const location = await tx.location.upsert({ where: { tenantId_code: { tenantId: organization.id, code: 'MAIN' } }, create: { tenantId: organization.id, name: 'Main Store', code: 'MAIN', type: 'STORE' }, update: {} });
      await tx.register.upsert({ where: { tenantId_code: { tenantId: organization.id, code: 'REG-01' } }, create: { tenantId: organization.id, locationId: location.id, name: 'Register 1', code: 'REG-01' }, update: {} });
    });
    return { organizationId: organization.id, ownerUserId: user.id, provisioned: true };
  });


  // Hub-only, tenant-scoped display-name sync. No change to role, slug,
  // currency, locations, transactions, catalogue or inventory.
  app.post('/api/platform/organization/name', async (request, reply) => {
    const parsed = organizationNameSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid organisation-name update.' });
    const { organizationId, name } = parsed.data;
    const tenant = await prisma.tenant.findUnique({
      where: { id: organizationId },
      select: { id: true, active: true },
    });
    if (!tenant?.active) return reply.code(404).send({ error: 'Hub-linked POS tenant not found.' });
    const changed = await prisma.tenant.update({
      where: { id: organizationId },
      data: { name },
      select: { name: true },
    });
    return { success: true, organizationId, name: changed.name };
  });

  app.post('/api/platform/members/provision', async (request, reply) => {
    const { organizationId, user, role } = teamMemberProvisionSchema.parse(request.body);
    const roleKey = posRoleForHubTeamRole(role);

    const provisioned = await prisma.$transaction(async tx => {
      const tenant = await tx.tenant.findUnique({
        where: { id: organizationId },
        select: { id: true, active: true }
      });
      if (!tenant?.active) return null;

      const targetRole = await tx.tenantRole.findUnique({
        where: { tenantId_key: { tenantId: organizationId, key: roleKey } },
        select: { key: true }
      });
      if (!targetRole) return null;

      const mainLocation = await tx.location.findUnique({
        where: { tenantId_code: { tenantId: organizationId, code: defaultHubTeamLocationCode } },
        select: { id: true, active: true }
      });
      if (!mainLocation?.active) return null;

      const previous = await tx.membership.findUnique({
        where: { tenantId_userId: { tenantId: organizationId, userId: user.id } }
      });
      // A routine Hub "staff" sync must not replace a specifically assigned
      // technician role or restore general MAIN stock visibility.
      // Hub role changes to manager/viewer and deprovision events still take effect.
      const keepTechnician = role === 'staff' && previous?.active && previous.roleKey === 'TECHNICIAN';
      const effectiveRoleKey = keepTechnician ? 'TECHNICIAN' : roleKey;
      const membership = await tx.membership.upsert({
        where: { tenantId_userId: { tenantId: organizationId, userId: user.id } },
        create: { tenantId: organizationId, userId: user.id, roleKey: effectiveRoleKey },
        update: { roleKey: effectiveRoleKey, active: true }
      });

      if (!keepTechnician) {
        await tx.userLocationAccess.deleteMany({ where: { membershipId: membership.id } });
        await tx.userLocationAccess.create({
          data: { membershipId: membership.id, locationId: mainLocation.id }
        });
      }

      const assigned = keepTechnician ? await tx.userLocationAccess.findMany({
        where: { membershipId: membership.id, location: { active: true, type: 'MOBILE', custodianUserId: user.id } },
        select: { locationId: true }
      }) : [{ locationId: mainLocation.id }];
      return { membershipId: membership.id, locationIds: assigned.map(x => x.locationId), roleKey: effectiveRoleKey };
    });

    if (!provisioned) {
      return reply.code(409).send({ error: 'POS workspace is not ready for team member provisioning.' });
    }

    return {
      provisioned: true,
      organizationId,
      userId: user.id,
      roleKey: provisioned.roleKey,
      locationIds: provisioned.locationIds
    };
  });

  app.post('/api/platform/members/deprovision', async (request, reply) => {
    const { organizationId, user } = teamMemberDeprovisionSchema.parse(request.body);
    const membership = await prisma.membership.findUnique({
      where: { tenantId_userId: { tenantId: organizationId, userId: user.id } },
      select: { id: true, roleKey: true, active: true }
    });

    if (!membership) {
      return { deprovisioned: true, organizationId, userId: user.id, alreadyAbsent: true };
    }
    if (!canHubDeactivatePosRole(membership.roleKey)) {
      return reply.code(409).send({ error: 'POS owner or admin membership cannot be deactivated through the Hub team-member endpoint.' });
    }

    await prisma.$transaction(async tx => {
      await tx.membership.update({
        where: { id: membership.id },
        data: { active: false }
      });
      await tx.userLocationAccess.deleteMany({ where: { membershipId: membership.id } });
    });

    return {
      deprovisioned: true,
      organizationId,
      userId: user.id,
      roleKey: membership.roleKey,
      alreadyInactive: !membership.active
    };
  });

  app.get<{ Params: { organizationId: string } }>('/api/platform/summary/:organizationId', async (request, reply) => {
    const tenant = await prisma.tenant.findUnique({
      where: { id: request.params.organizationId },
      select: { id: true, active: true, currency: true, timezone: true }
    });
    if (!tenant?.active) return reply.code(404).send({ error: 'POS workspace is not provisioned.' });
    const tenantId = tenant.id;
    const since30d = new Date(Date.now() - 30 * 86400_000);
    const now = new Date();
    const [products, locations, sales, openPurchaseOrders, recentSales, criticalReplenishment, delayedShipments, unresolvedExceptions] = await Promise.all([
      prisma.product.count({ where: { tenantId } }),
      prisma.location.count({ where: { tenantId, active: true } }),
      prisma.sale.count({ where: { tenantId, status: { in: ['COMPLETED','PARTIALLY_REFUNDED','REFUNDED'] } } }),
      prisma.purchaseOrder.count({ where: { tenantId, status: { in: ['DRAFT','PENDING_APPROVAL','APPROVED','SUBMITTED','CONFIRMED','PARTIALLY_RECEIVED'] } } }),
      prisma.sale.aggregate({
        where: { tenantId, completedAt: { gte: since30d }, status: { in: ['COMPLETED','PARTIALLY_REFUNDED','REFUNDED'] } },
        _count: { _all: true },
        _sum: { total: true }
      }),
      prisma.reorderRecommendation.count({ where: { tenantId, status: { in: ['ORDER_NOW','STOCKOUT_RISK','STOCKED_OUT'] } } }),
      prisma.shipment.count({
        where: { tenantId, status: { notIn: [ShipmentStatus.RECEIVED, ShipmentStatus.CANCELLED] }, eta: { lt: now } }
      }),
      prisma.inventoryException.count({ where: { tenantId, resolvedAt: null } })
    ]);
    return {
      organizationId: tenantId,
      generatedAt: new Date().toISOString(),
      metrics: {
        products,
        locations,
        sales,
        openPurchaseOrders,
        sales30d: recentSales._count._all,
        revenue30d: recentSales._sum.total?.toNumber() ?? 0,
        currency: tenant.currency,
        criticalReplenishmentItems: criticalReplenishment,
        delayedShipments,
        unresolvedInventoryExceptions: unresolvedExceptions
      }
    };
  });

  app.get('/api/platform/admin/stats', async () => {
    const [totalTenants, activeTenants, inactiveTenants, activeMemberships, activeLocations, products, sales, openPurchaseOrders] = await Promise.all([
      prisma.tenant.count(),
      prisma.tenant.count({ where: { active: true } }),
      prisma.tenant.count({ where: { active: false } }),
      prisma.membership.count({ where: { active: true } }),
      prisma.location.count({ where: { active: true } }),
      prisma.product.count(),
      prisma.sale.count({ where: { status: { in: ['COMPLETED','PARTIALLY_REFUNDED','REFUNDED'] } } }),
      prisma.purchaseOrder.count({ where: { status: { in: ['DRAFT','PENDING_APPROVAL','APPROVED','SUBMITTED','CONFIRMED','PARTIALLY_RECEIVED'] } } }),
    ]);
    return {
      totalTenants,
      activeTenants,
      inactiveTenants,
      activeMemberships,
      activeLocations,
      products,
      completedSales: sales,
      openPurchaseOrders,
      generatedAt: new Date().toISOString(),
    };
  });

  app.get('/api/platform/admin/tenants', async () => {
    const tenants = await prisma.tenant.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        currency: true,
        timezone: true,
        active: true,
        offlineSalesEnabled: true,
        offlineMaxSnapshotHours: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return Promise.all(tenants.map(async tenant => {
      const [members, locations, products, sales, openPurchaseOrders] = await Promise.all([
        prisma.membership.count({ where: { tenantId: tenant.id, active: true } }),
        prisma.location.count({ where: { tenantId: tenant.id, active: true } }),
        prisma.product.count({ where: { tenantId: tenant.id } }),
        prisma.sale.count({ where: { tenantId: tenant.id, status: { in: ['COMPLETED','PARTIALLY_REFUNDED','REFUNDED'] } } }),
        prisma.purchaseOrder.count({ where: { tenantId: tenant.id, status: { in: ['DRAFT','PENDING_APPROVAL','APPROVED','SUBMITTED','CONFIRMED','PARTIALLY_RECEIVED'] } } }),
      ]);
      return { ...tenant, memberCount: members, locationCount: locations, productCount: products, completedSales: sales, openPurchaseOrders };
    }));
  });

  app.put<{ Params: { tenantId: string; state: string } }>('/api/platform/admin/tenants/:tenantId/active/:state', async (request, reply) => {
    const params = z.object({ tenantId: z.string().min(1).max(100), state: z.enum(['enabled','disabled']) }).parse(request.params);
    const existing = await prisma.tenant.findUnique({ where: { id: params.tenantId }, select: { id: true } });
    if (!existing) return reply.code(404).send({ error: 'POS tenant not found.' });
    const tenant = await prisma.tenant.update({ where: { id: params.tenantId }, data: { active: params.state === 'enabled' }, select: { id: true, active: true } });
    return { success: true, tenantId: tenant.id, active: tenant.active };
  });

  app.put<{ Params: { tenantId: string; state: string } }>('/api/platform/admin/tenants/:tenantId/offline-sales/:state', async (request, reply) => {
    const params = z.object({ tenantId: z.string().min(1).max(100), state: z.enum(['enabled','disabled']) }).parse(request.params);
    const existing = await prisma.tenant.findUnique({ where: { id: params.tenantId }, select: { id: true } });
    if (!existing) return reply.code(404).send({ error: 'POS tenant not found.' });
    const tenant = await prisma.tenant.update({ where: { id: params.tenantId }, data: { offlineSalesEnabled: params.state === 'enabled' }, select: { id: true, offlineSalesEnabled: true } });
    return { success: true, tenantId: tenant.id, offlineSalesEnabled: tenant.offlineSalesEnabled };
  });

}
