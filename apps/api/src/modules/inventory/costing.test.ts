import {describe,expect,it,vi} from 'vitest';
import {Prisma} from '@prisma/client';
import {consumeRecordedFifoCost} from './costing.js';
const D=(n:string)=>new Prisma.Decimal(n);
const layer=(id:string,q:string,cost:string)=>({id,tenantId:'tenant',locationId:'location',productVariantId:'item',quantityReceived:D(q),quantityRemaining:D(q),unitCost:D(cost),sourceType:'GOODS_RECEIPT',sourceId:'receipt-'+id});
const input={tenantId:'tenant',locationId:'location',productVariantId:'item',quantity:3};
function fixture(layers:ReturnType<typeof layer>[],count=1){
 const updateMany=vi.fn(async()=>({count}));
 const tx={inventoryCostLayer:{findMany:vi.fn(async()=>layers),updateMany},tenant:{findUnique:vi.fn(async()=>({currency:'XCD'}))},goodsReceiptLine:{findFirst:vi.fn(async({where})=>{const row=layers.find(l=>l.sourceId===where.id);return row?{landedUnitCost:row.unitCost,receivedQty:row.quantityReceived,receipt:{purchaseOrder:{currency:'XCD',tenantId:'tenant'}}}:null})}} as unknown as Prisma.TransactionClient;
 return {tx,updateMany};
}
describe('recorded FIFO job-cost evidence',()=>{
 it('allocates distinct recorded layers and preserves exact cost before unit rounding',async()=>{
  const {tx,updateMany}=fixture([layer('a','1','1.01'),layer('b','2','1')]);
  const result=await consumeRecordedFifoCost(tx,input);
  expect(result.unitCost.toString()).toBe('1.0033');
  expect(result.totalCostMinor).toBe('301');
  expect(result.costLayers.map(a=>a.quantity)).toEqual(['1','2']);
  expect(updateMany).toHaveBeenCalledTimes(2);
 });
 it('rejects missing layers without deducting any cost quantity',async()=>{
  const {tx,updateMany}=fixture([layer('a','1','1')]);
  await expect(consumeRecordedFifoCost(tx,input)).rejects.toThrow('insufficient');
  expect(updateMany).not.toHaveBeenCalled();
 });
 it('rejects changed allocation instead of reporting a successful receipt',async()=>{
  const {tx}=fixture([layer('a','3','1')],0);
  await expect(consumeRecordedFifoCost(tx,input)).rejects.toThrow('changed');
 });
 it('rejects historical transfer or sale-return estimates',async()=>{
  for(const sourceType of ['STOCK_TRANSFER','SALE_RETURN']){
   const {tx,updateMany}=fixture([{...layer('a','3','1'),sourceType}]);
   await expect(consumeRecordedFifoCost(tx,input)).rejects.toThrow('provenance');
   expect(updateMany).not.toHaveBeenCalled();
  }
 });
 it('rejects missing acquisition receipts',async()=>{
  const {tx,updateMany}=fixture([layer('a','3','1')]);
  vi.mocked(tx.goodsReceiptLine.findFirst).mockResolvedValueOnce(null);
  await expect(consumeRecordedFifoCost(tx,input)).rejects.toThrow('does not reconcile');
  expect(updateMany).not.toHaveBeenCalled();
 });
 it('rejects a negative recorded cost without deduction',async()=>{
  const {tx,updateMany}=fixture([layer('a','3','-1')]);
  await expect(consumeRecordedFifoCost(tx,input)).rejects.toThrow('source evidence');
  expect(updateMany).not.toHaveBeenCalled();
 });
});
