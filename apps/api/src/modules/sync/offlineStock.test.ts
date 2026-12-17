import {describe,expect,it,vi} from 'vitest';
import {InventoryMovementType,Prisma} from '@prisma/client';
import {reserveOfflineStock,consumeOfflineStock,releaseOfflineStock} from './offlineStock.js';
import {postInventoryMovement} from '../inventory/service.js';

vi.mock('../inventory/service.js',()=>({postInventoryMovement:vi.fn(async()=>({}))}));
const scope={id:'lease-a',tenantId:'tenant-a',locationId:'loc-a',deviceId:'device-a',userId:'actor-a'};
function fixture(quantity='5',present=true,count=1){
  const row={id:'reservation-a',productVariantId:'item-a',quantity:new Prisma.Decimal(quantity)};
  const updateMany=vi.fn(async()=>({count})),create=vi.fn(async()=>row);
  const findFirst=vi.fn(async()=>present?row:null),findMany=vi.fn(async()=>present?[row]:[]);
  const tx={inventoryReservation:{updateMany,create,findFirst,findMany}} as unknown as Prisma.TransactionClient;
  vi.mocked(postInventoryMovement).mockClear();
  return {tx,updateMany,create,findFirst,findMany};
}
describe('offline stock reservations',()=>{
 it('uses existing reservation ledger with exact lease and location',async()=>{
  const {tx,create}=fixture();
  await reserveOfflineStock(tx,scope,[{productVariantId:'item-a',quantity:3}]);
  expect(postInventoryMovement).toHaveBeenCalledWith(tx,expect.objectContaining({movementType:InventoryMovementType.RESERVATION,referenceId:'lease-a',locationId:'loc-a',quantity:3}));
  expect(create).toHaveBeenCalledWith({data:expect.objectContaining({referenceType:'OFFLINE_REGISTER_LEASE',referenceId:'lease-a',tenantId:'tenant-a',quantity:3})});
 });
 it('releases only the sold quantity from the exact active lease',async()=>{
  const {tx,findFirst,updateMany}=fixture();
  await consumeOfflineStock(tx,scope,'item-a',3);
  expect(findFirst).toHaveBeenCalledWith({where:expect.objectContaining({tenantId:'tenant-a',locationId:'loc-a',referenceId:'lease-a',productVariantId:'item-a',status:'ACTIVE'})});
  expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({data:{quantity:new Prisma.Decimal(2),status:'ACTIVE'}}));
 });
 it('rejects overselling or missing reservation without a stock movement',async()=>{
  for(const [q,present] of [['2',true],['5',false]] as const){
   const {tx,updateMany}=fixture(q,present);
   await expect(consumeOfflineStock(tx,scope,'item-a',3)).rejects.toThrow('exceeds');
   expect(postInventoryMovement).not.toHaveBeenCalled();
   expect(updateMany).not.toHaveBeenCalled();
  }
 });
 it('releases remaining stock during device reconciliation, not another lease',async()=>{
  const {tx,findMany,updateMany}=fixture('2');
  await releaseOfflineStock(tx,scope);
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({referenceId:'lease-a',status:'ACTIVE'})}));
  expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({data:{quantity:0,status:'RELEASED'}}));
 });
 it('rejects changed reservation for transaction rollback',async()=>{
  const {tx}=fixture('5',true,0);
  await expect(consumeOfflineStock(tx,scope,'item-a',3)).rejects.toThrow('changed');
 });
});
