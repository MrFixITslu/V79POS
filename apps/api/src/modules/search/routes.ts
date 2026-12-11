import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { hasPermission } from '../auth/context.js';

// This is a user-authenticated projection, never a service credential or
// tenant selector. Search only the same permission/location scope as POS.
export async function workspaceSearchRoutes(app: FastifyInstance) {
  app.post('/v1/workspace-search', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { query } = z.object({ query: z.string().trim().min(2).max(100).refine(v => !/[\x00-\x1f\x7f]/.test(v)) }).strict().parse(request.body);
    const auth = request.auth;
    const tenantId = auth.tenantId;
    // Treat wildcard syntax literally: PostgreSQL contains uses LIKE/ILIKE.
    const term = query.replace(/[\\%_]/g, c => '\\' + c);
    const products = hasPermission(auth, 'catalogue.read') ? await prisma.productVariant.findMany({
      where: { tenantId, active: true, product: { tenantId, active: true }, OR: [
        { sku: { contains: term, mode: 'insensitive' } },
        { name: { contains: term, mode: 'insensitive' } },
        { product: { name: { contains: term, mode: 'insensitive' } } }
      ] },
      select: { id: true, sku: true, name: true, product: { select: { name: true } } },
      orderBy: [{ sku: 'asc' }, { id: 'asc' }], take: 10
    }) : [];
    const sales = hasPermission(auth, 'sales.read') ? await prisma.sale.findMany({
      where: { tenantId, ...(auth.allLocations ? {} : { locationId: { in: [...auth.locationIds] } }),
        OR: [{ number: { equals: query, mode: 'insensitive' } }, { id: query }] },
      select: { id: true, number: true }, orderBy: { id: 'asc' }, take: 10
    }) : [];
    // No customer details, amounts, cost prices, locations or unrestricted totals.
    return { tenantId, scopedUserId: auth.userId, results: [
      ...products.map(p => ({ type: 'product', id: p.id, label: p.product.name + ' — ' + p.name, reference: p.sku })),
      ...sales.map(s => ({ type: 'sale', id: s.id, label: 'Sale ' + s.number, reference: s.number }))
    ] };
  });
}
