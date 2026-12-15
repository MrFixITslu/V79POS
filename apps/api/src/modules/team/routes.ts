import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { conflict, notFound } from '../../lib/errors.js';
import { requirePermission } from '../auth/context.js';
import { writeAudit } from '../../lib/audit.js';
import {config} from '../../lib/config.js';

const membershipSchema = z.object({
  userId: z.string().min(1),
  roleKey: z.string().min(1).max(50),
  locationIds: z.array(z.string()).default([])
});

export async function teamRoutes(app: FastifyInstance) {
  app.get('/v1/me', async request => ({
    userId: request.auth.userId,
    tenantId: request.auth.tenantId,
    roleKey: request.auth.roleKey,
    permissions: [...request.auth.permissions],
    locationIds: [...request.auth.locationIds],
    allLocations: request.auth.allLocations,
    coldRestartEnabled:config.V79_POS_COLD_RESTART_ENABLED==='1',
    lostDeviceRecoveryEnabled:config.V79_POS_LOST_DEVICE_RECOVERY_ENABLED==='1'
  }));

  app.get('/v1/team', { preHandler: requirePermission('team.read') }, async request => {
    return { members: await prisma.membership.findMany({
      where: {
        tenantId: request.auth.tenantId,
        active: true,
        ...(request.auth.allLocations ? {} : { locationAccess: { some: { locationId: { in: [...request.auth.locationIds] } } } })
      },
      include: { role: true, profile: { select: { displayName: true, employeeCode: true } },
        locationAccess: { include: { location: true } } },
      orderBy: { createdAt: 'asc' }
    }) };
  });

  app.post('/v1/team', { preHandler: requirePermission('team.write') }, async request => {
    const body = membershipSchema.parse(request.body);
    // Existing tenants may predate the new built-in technician role.
    if (body.roleKey === 'TECHNICIAN' && ['OWNER', 'ADMIN', 'MANAGER'].includes(request.auth.roleKey)) {
      await prisma.tenantRole.upsert({
        where: { tenantId_key: { tenantId: request.auth.tenantId, key: 'TECHNICIAN' } },
        create: { tenantId: request.auth.tenantId, key: 'TECHNICIAN', name: 'Technician', builtIn: true },
        update: {}
      });
    }
    const role = await prisma.tenantRole.findUnique({ where: { tenantId_key: { tenantId: request.auth.tenantId, key: body.roleKey } } });
    if (!role) throw notFound('Role not found');
    const targetMembership = await prisma.membership.findUnique({
      where: { tenantId_userId: { tenantId: request.auth.tenantId, userId: body.userId } },
      select: { roleKey: true, active: true }
    });
    if (targetMembership?.active && ['OWNER', 'ADMIN'].includes(targetMembership.roleKey) &&
        request.auth.roleKey !== 'OWNER') {
      throw conflict('Only the owner can change an existing owner or administrator');
    }
    if (body.userId === request.auth.userId && request.auth.roleKey !== 'OWNER') throw conflict('You cannot change your own POS role or location access');
    if (['OWNER', 'ADMIN'].includes(body.roleKey) && request.auth.roleKey !== 'OWNER') throw conflict('Only an owner can assign owner or admin roles');
    if (!request.auth.allLocations && body.locationIds.some(locationId => !request.auth.locationIds.has(locationId))) throw conflict('You cannot assign access outside your own locations');
    if (request.auth.roleKey === 'MANAGER' && !['MANAGER','SUPERVISOR','CASHIER','INVENTORY','PURCHASING','DELIVERY','TECHNICIAN'].includes(body.roleKey)) throw conflict('Managers cannot assign finance, audit, admin or owner roles');
    const locations = await prisma.location.findMany({ where: { tenantId: request.auth.tenantId, id: { in: body.locationIds }, active: true }, select: { id: true } });
    if (locations.length !== new Set(body.locationIds).size) throw notFound('One or more locations were not found');

    return prisma.$transaction(async tx => {
      const membership = await tx.membership.upsert({
        where: { tenantId_userId: { tenantId: request.auth.tenantId, userId: body.userId } },
        create: { tenantId: request.auth.tenantId, userId: body.userId, roleKey: body.roleKey },
        update: { roleKey: body.roleKey, active: true }
      });
      await tx.userLocationAccess.deleteMany({ where: { membershipId: membership.id } });
      if (body.locationIds.length) await tx.userLocationAccess.createMany({ data: body.locationIds.map(locationId => ({ membershipId: membership.id, locationId })) });
      await writeAudit(tx, {
        tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId,
        action: 'team.membership_updated',
        resourceType: 'Membership',
        resourceId: membership.id,
        after: { userId: body.userId, roleKey: body.roleKey, locationIds: body.locationIds }
      });
      return tx.membership.findUnique({ where: { id: membership.id }, include: { role: true, locationAccess: true } });
    });
  });
}
