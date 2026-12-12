import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { prisma } from './dist/lib/prisma.js';
import { salesRoutes } from './dist/modules/sales/routes.js';
assert.equal(process.env.NODE_ENV,'test');
assert.equal(new URL(process.env.DATABASE_URL).hostname,'127.0.0.1');
assert.equal(new URL(process.env.DATABASE_URL).pathname,'/refund_fixture');
assert.equal(await prisma.tenant.count(),0);
const app=Fastify();
let tenantId='fixture';
app.addHook('preHandler',async req=>{
 req.auth={userId:'fixture',tenantId,membershipId:'qa',roleKey:'OWNER',permissions:new Set(['*','sales.refund']),allLocations:true,locationIds:new Set()};
});
await app.register(salesRoutes);
await app.ready();
try{
 await prisma.tenant.create({data:{id:tenantId,name:'Fixture',slug:tenantId}});
 const locationId='store', productVariantId='item';
 await prisma.location.create({data:{id:locationId,tenantId,name:'QA',code:'QA',type:'STORE'}});
 await prisma.product.create({data:{id:'prod',tenantId,name:'QA',productType:'STANDARD'}});
 await prisma.productVariant.create({data:{id:productVariantId,productId:'prod',tenantId,name:'Item',sku:'QA',sellPrice:4,baseCost:0,trackStock:true}});
 let count=0;
 for(const [id,total,parts] of [['tiny','0.02',['0.01','0.00','0.01']],['normal','10.01',['3.34','3.33','3.34']]]){
  await prisma.sale.create({data:{tenantId,id,locationId,number:id,status:'COMPLETED',currency:'XCD',subtotal:total,discount:0,tax:0,total,amountPaid:total,changeDue:0,createdBy:'fixture',completedAt:new Date()}});
  await prisma.saleLine.create({data:{id,saleId:id,productVariantId,sku:'QA',description:'Item',quantity:3,unitPrice:4,discount:0,taxAmount:0,lineTotal:total,unitCostSnapshot:0}});
  const line={saleLineId:id,quantity:1};
  const post=(path,payload)=>app.inject({method:'POST',url:'/v1/sales/'+id+'/'+path,payload});
  tenantId='other';
  assert.equal((await post('return-quote',line)).statusCode,404);
  tenantId='fixture';
  for (const amount of parts){
   const q=await post('return-quote',line);
   assert.equal(q.statusCode,200,q.body);
   assert.equal(q.json().amount,amount);
   const payment=Number(amount);
   const refund=n=>post('returns',{lines:[{...line,restock:true}],reason:'Synthetic return',refunds:n?[{method:'CASH',amount:n}]:[]});
   assert.equal((await refund(payment+1)).statusCode,409);
   const result=await refund(payment);
   assert.equal(result.statusCode,200,result.body);
   assert.equal(result.json().refunds.length,payment?1:0);
   const balance=await prisma.inventoryBalance.findFirstOrThrow({where:{tenantId,locationId,productVariantId}});
   assert.equal(balance.onHand.toNumber(),++count);
  }
  assert.equal((await prisma.sale.findUniqueOrThrow({where:{id}})).status,'REFUNDED');
  const paid=await prisma.refund.aggregate({where:{saleReturn:{saleId:id}},_sum:{amount:true}});
  assert.equal(paid._sum.amount.toFixed(2),total);
 }
 console.log('PASS: isolated quotes, wrong tenant, incorrect amount, 6 restocks, zero payout, exact totals and final statuses');
}finally{await app.close();await prisma.$disconnect();}
