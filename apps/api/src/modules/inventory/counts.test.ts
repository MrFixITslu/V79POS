import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { stockCountRoutes } from './counts.js';

const f=vi.hoisted(()=>({
  create:vi.fn(),findUnique:vi.fn(),findFirst:vi.fn(),update:vi.fn(),
  createMany:vi.fn(),lineFind:vi.fn(),lineUpdate:vi.fn(),movement:vi.fn(),audit:vi.fn(),
  transaction:vi.fn(),location:vi.fn(),variants:vi.fn(),balances:vi.fn(),
}));
vi.mock('../../lib/prisma.js',()=>({prisma:{
  stockCount:{create:f.create,findUnique:f.findUnique,findFirst:f.findFirst,update:f.update},
  stockCountLine:{createMany:f.createMany,findFirst:f.lineFind,update:f.lineUpdate},
  location:{findFirst:f.location},productVariant:{findMany:f.variants},inventoryBalance:{findMany:f.balances},
  $transaction:f.transaction
}}));
vi.mock('./service.js',()=>({postInventoryMovement:f.movement}));
vi.mock('../../lib/audit.js',()=>({writeAudit:f.audit}));

const root='/v1/stock-counts', detail=root+'/count-1', lineURL=detail+'/lines/line-1';
const D=(n:number)=>new Prisma.Decimal(n);
describe('blind stock count response contract',()=>{
 let app:FastifyInstance;
 let count:any,line:any;
 beforeEach(async()=>{
  vi.resetAllMocks();
  line={id:'line-1',stockCountId:'count-1',productVariantId:'product-a',expectedQty:D(10),countedQty:null,varianceQty:null};
  count={id:'count-1',tenantId:'tenant-a',locationId:'loc-a',blind:true,status:'IN_PROGRESS',lines:[line]};
  f.create.mockImplementation(async ({data})=>Object.assign(count,data));
  f.findUnique.mockImplementation(async()=>count);
  f.findFirst.mockImplementation(async({where})=>where.id===count.id&&where.tenantId===count.tenantId&&(!where.status||(typeof where.status==='string'?where.status===count.status:where.status.in.includes(count.status)))?count:null);
  f.update.mockImplementation(async({data})=>Object.assign(count,data));
  f.createMany.mockResolvedValue({count:1});
  f.lineFind.mockImplementation(async({where})=>where.id===line.id&&where.stockCountId===count.id?line:null);
  f.lineUpdate.mockImplementation(async({data})=>Object.assign(line,data));
  f.location.mockResolvedValue({id:'loc-a'}); f.variants.mockResolvedValue([{id:'product-a'}]);f.balances.mockResolvedValue([{productVariantId:'product-a',onHand:D(10)}]);
  const {prisma}=await import('../../lib/prisma.js');
  f.transaction.mockImplementation(async(fn)=>fn(prisma));
  app=Fastify();
  app.addHook('onRequest',async req=>{
   req.auth={userId:'fixture-user',tenantId:req.headers['x-test-tenant']==='other'?'tenant-b':'tenant-a',
    membershipId:'fixture-membership',roleKey:'INVENTORY',allLocations:false,
    locationIds:new Set(req.headers['x-test-location']==='none'?[]:['loc-a']),
    permissions:new Set(req.headers['x-test-permission']==='none'?[]:req.headers['x-test-permission']==='count-only'?['inventory.count','inventory.read']:['inventory.count','inventory.read','inventory.count.approve'])};
  });
  await app.register(stockCountRoutes);await app.ready();
 });
 afterEach(async()=>{await app.close()});
 const hidden=(obj:Record<string,unknown>)=>{
   expect(obj).not.toHaveProperty('expectedQty');expect(obj).not.toHaveProperty('varianceQty');
 };
 it('redacts blind create and preserves identity and stored expected quantity',async()=>{
  const r=await app.inject({method:'POST',url:root,payload:{locationId:'loc-a',type:'BLIND'}});
  expect(r.statusCode).toBe(200);hidden(r.json().lines[0]);expect(r.json().lines[0].id).toBe('line-1');expect(line.expectedQty.toString()).toBe('10');
 });
 it('redacts active and submitted blind responses without altering persisted variance',async()=>{
  for(const status of ['IN_PROGRESS','SUBMITTED']){
   count.status=status;
   const g=await app.inject({method:'GET',url:detail});expect(g.statusCode).toBe(200);hidden(g.json().lines[0]);
   const p=await app.inject({method:'PATCH',url:lineURL,payload:{countedQty:8}});
   expect(p.statusCode).toBe(200);hidden(p.json());expect(p.json().countedQty).toBe('8');expect(line.varianceQty.toString()).toBe('-2');
  }
 });
 it('retains non-blind create, detail and line quantities',async()=>{
  const c=await app.inject({method:'POST',url:root,payload:{locationId:'loc-a',type:'CYCLE'}});
  expect(c.statusCode).toBe(200);expect(c.json().lines[0].expectedQty).toBe('10');
  const g=await app.inject({method:'GET',url:detail});expect(g.json().lines[0].expectedQty).toBe('10');
  const p=await app.inject({method:'PATCH',url:lineURL,payload:{countedQty:12}});
  expect(p.statusCode).toBe(200);expect(p.json().varianceQty).toBe('2');
 });
 it('preserves completed count readback and rejects completed edits',async()=>{
  count.status='COMPLETED';
  const g=await app.inject({method:'GET',url:detail});expect(g.json().lines[0].expectedQty).toBe('10');
  expect((await app.inject({method:'PATCH',url:lineURL,payload:{countedQty:8}})).statusCode).toBe(404);
 });
 it('preserves actual route tenant, location, count and approval permission boundaries',async()=>{
  for(const [headers,statusCode] of [[{'x-test-tenant':'other'},404],[{'x-test-location':'none'},403],[{'x-test-permission':'none'},403]] as const){
   expect((await app.inject({method:'GET',url:detail,headers})).statusCode).toBe(statusCode);
   expect((await app.inject({method:'PATCH',url:lineURL,payload:{countedQty:8},headers})).statusCode).toBe(statusCode);
  }
  count.status='SUBMITTED';
  expect((await app.inject({method:'POST',url:detail+'/complete',headers:{'x-test-permission':'count-only'}})).statusCode).toBe(403);
  expect(f.lineUpdate).not.toHaveBeenCalled();expect(f.movement).not.toHaveBeenCalled();
 });
 it('preserves serializable completion, variance movement, audit and repeat denial',async()=>{
  expect((await app.inject({method:'PATCH',url:lineURL,payload:{countedQty:8}})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:detail+'/submit'})).statusCode).toBe(200);
  expect((await app.inject({method:'POST',url:detail+'/complete'})).statusCode).toBe(200);
  expect(count.status).toBe('COMPLETED');expect(f.transaction).toHaveBeenCalledWith(expect.any(Function),{isolationLevel:'Serializable'});
  expect(f.movement).toHaveBeenCalledTimes(1);
  const movement=f.movement.mock.calls[0][1];expect(movement.movementType).toBe('ADJUSTMENT_LOSS');expect(movement.quantity.toString()).toBe('2');
  expect(f.audit).toHaveBeenCalledTimes(1);
  expect((await app.inject({method:'POST',url:detail+'/complete'})).statusCode).toBe(404);
  expect(f.movement).toHaveBeenCalledTimes(1);
 });
});
