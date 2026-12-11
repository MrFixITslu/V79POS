import type {FastifyInstance,FastifyRequest} from 'fastify';
import {Prisma,InventoryMovementType} from '@prisma/client';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {config} from '../../lib/config.js';
import {serializable} from '../../lib/transactions.js';
import {conflict,forbidden,notFound} from '../../lib/errors.js';
import {writeAudit} from '../../lib/audit.js';
import {assertLocationAccess,requirePermission} from '../auth/context.js';
import {expectedCash} from '../registers/routes.js';
import {releaseOfflineStock} from './offlineStock.js';
import {postInventoryMovement} from '../inventory/service.js';

const quantity=z.number().min(0).max(1000000).refine(n=>new Prisma.Decimal(n).decimalPlaces()<=4);
const evidenceText=z.string().trim().min(8).max(1000);
const proposalSchema=z.object({leaseId:z.string().min(1).max(180),incidentReference:evidenceText,
 cashCount:quantity.refine(n=>new Prisma.Decimal(n).decimalPlaces()<=2),cashEvidence:evidenceText,stockEvidence:evidenceText,postedSalesEvidence:evidenceText,
 recovered:z.array(z.object({productVariantId:z.string().min(1).max(180),quantity}).strict()).max(100)}).strict();
const approvalSchema=z.object({approvalId:z.string().uuid(),tenantId:z.string(),incidentId:z.string(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),
 approverScopedUserId:z.string(),issuedAt:z.number().int(),expiresAt:z.number().int(),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
type Approval=z.infer<typeof approvalSchema>;
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function recoveryApprovalMac(a:Omit<Approval,'signature'>,secret:string){
 return createHmac('sha256',secret).update(JSON.stringify(['v79-pos-lost-device-v1',a.approvalId,a.tenantId,a.incidentId,a.fingerprint,a.approverScopedUserId,a.issuedAt,a.expiresAt])).digest('hex');
}
function requireRecovery(){if(config.V79_POS_LOST_DEVICE_RECOVERY_ENABLED!=='1')throw forbidden('Lost-device recovery pilot disabled');}
async function exactLease(tx:Prisma.TransactionClient,request:FastifyRequest,id:string){
 const lease=await tx.offlineRegisterLease.findFirst({where:{id,tenantId:request.auth.tenantId},include:{device:true,registerSession:true,revision:true}});
 if(!lease||lease.device.tenantId!==lease.tenantId||lease.registerSession.tenantId!==lease.tenantId||
   lease.device.locationId!==lease.registerSession.locationId||lease.device.registerId!==lease.registerSession.registerId)throw notFound('Exact device obligation unavailable');
 assertLocationAccess(request,lease.device.locationId);
 return lease;
}
async function position(tx:Prisma.TransactionClient,lease:Awaited<ReturnType<typeof exactLease>>){
 const reservations=await tx.inventoryReservation.findMany({where:{tenantId:lease.tenantId,locationId:lease.device.locationId,referenceType:'OFFLINE_REGISTER_LEASE',referenceId:lease.id,status:'ACTIVE'},orderBy:{productVariantId:'asc'}});
 const sales=await tx.sale.findMany({where:{tenantId:lease.tenantId,registerSessionId:lease.registerSessionId},orderBy:{id:'asc'},select:{id:true,clientReference:true,deviceId:true,status:true,total:true,updatedAt:true}});
 return {expectedCash:(await expectedCash(tx,lease.registerSessionId)).toString(),
  postedSales:sales.map(s=>[s.id,s.clientReference,s.deviceId,s.status,s.total.toString(),s.updatedAt.toISOString()]),
  reservations:reservations.map(r=>({productVariantId:r.productVariantId,quantity:r.quantity.toString()}))};
}
export async function lostDeviceRecoveryRoutes(app:FastifyInstance){
 app.get('/v1/sync/recovery/obligations',{preHandler:requirePermission('devices.manage')},async request=>{
  requireRecovery();
  const rows=await serializable(async tx=>tx.offlineRegisterLease.findMany({where:{tenantId:request.auth.tenantId,reconciledAt:null,
   device:{locationId:request.auth.allLocations?undefined:{in:[...request.auth.locationIds]}}},select:{id:true,tenantId:true,deviceId:true,registerSessionId:true,catalogRevision:true,issuedBy:true,createdAt:true,revision:{select:{expiresAt:true}},device:{select:{name:true,locationId:true,registerId:true,active:true}}},take:100,orderBy:{createdAt:'desc'}}));
  return {obligations:rows};
 });
 app.get('/v1/sync/recovery/:id/position',{preHandler:requirePermission('devices.manage')},async request=>{
  requireRecovery();const {id}=z.object({id:z.string().min(1).max(180)}).parse(request.params);
  return serializable(async tx=>{const lease=await exactLease(tx,request,id);if(lease.reconciledAt)throw conflict('Already reconciled');return {leaseId:id,...await position(tx,lease)};});
 });
 app.get('/v1/sync/recovery/:id/incident',{preHandler:requirePermission('devices.manage')},async request=>{
  requireRecovery();const {id}=z.object({id:z.string().min(1).max(180)}).parse(request.params);
  return serializable(async tx=>{const incident=await tx.offlineRecoveryIncident.findFirst({where:{id,tenantId:request.auth.tenantId}});
   if(!incident)throw notFound('Incident unavailable');await exactLease(tx,request,incident.leaseId);return incident;});
 });
 app.post('/v1/sync/recovery/propose',{preHandler:requirePermission('devices.manage')},async request=>{
  requireRecovery();const b=proposalSchema.parse(request.body);
  return serializable(async tx=>{
   const lease=await exactLease(tx,request,b.leaseId);
   if(lease.reconciledAt||lease.registerSession.status!=='OPEN')throw conflict('Open unreconciled obligation required');
   if(lease.issuedBy===request.auth.userId)throw forbidden('Independent manager review required; the issuing cashier cannot propose recovery');
   const current=await position(tx,lease),recovered=[...b.recovered].sort((a,c)=>a.productVariantId.localeCompare(c.productVariantId));
   if(new Set(recovered.map(r=>r.productVariantId)).size!==recovered.length||recovered.length!==current.reservations.length||
      recovered.some(r=>{const prior=current.reservations.find(x=>x.productVariantId===r.productVariantId);return !prior||new Prisma.Decimal(r.quantity).gt(prior.quantity);}))
    throw conflict('Count every remaining allocation; excess or ambiguous stock requires separate review');
   const evidence={incidentReference:b.incidentReference,cashCount:b.cashCount,cashEvidence:b.cashEvidence,stockEvidence:b.stockEvidence,postedSalesEvidence:b.postedSalesEvidence,recovered,position:current,postExpiryCount:lease.revision.expiresAt.getTime()<=Date.now()};
   const fingerprint=digest([lease.tenantId,lease.id,lease.deviceId,lease.registerSessionId,request.auth.userId,evidence]);
   const prior=await tx.offlineRecoveryIncident.findUnique({where:{tenantId_leaseId_fingerprint:{tenantId:lease.tenantId,leaseId:lease.id,fingerprint}}});
   if(prior)return prior;
   const incident=await tx.offlineRecoveryIncident.create({data:{tenantId:lease.tenantId,leaseId:lease.id,deviceId:lease.deviceId,
    registerSessionId:lease.registerSessionId,proposedBy:request.auth.userId,evidence,fingerprint}});
   await tx.device.update({where:{id:lease.deviceId},data:{active:false}});
   await writeAudit(tx,{tenantId:lease.tenantId,actorUserId:request.auth.userId,action:'offline.recovery_proposed',resourceType:'OfflineRecoveryIncident',resourceId:incident.id,deviceId:lease.deviceId,after:{fingerprint}});
   return incident;
  });
 });
 app.post('/v1/sync/recovery/:id/resolve',{preHandler:requirePermission('devices.manage')},async request=>{
  requireRecovery();const {id}=z.object({id:z.string().min(1).max(180)}).parse(request.params);
  const a=approvalSchema.parse(request.body);
  const secret=config.V79_POS_PLATFORM_SHARED_SECRET||config.V79_PLATFORM_SHARED_SECRET;
  if(a.tenantId!==request.auth.tenantId||a.incidentId!==id||a.expiresAt-a.issuedAt!==300000||
     !timingSafeEqual(Buffer.from(a.signature,'hex'),Buffer.from(recoveryApprovalMac(a,secret),'hex')))throw forbidden('Exact founder approval required');
  return serializable(async tx=>{
   const incident=await tx.offlineRecoveryIncident.findFirst({where:{id,tenantId:request.auth.tenantId}});
   if(!incident||incident.fingerprint!==a.fingerprint)throw notFound('Exact incident unavailable');
   const lease=await exactLease(tx,request,incident.leaseId);
   if(incident.resolvedAt){if(incident.founderApprovalId!==a.approvalId)throw conflict('Incident already resolved');return incident.result;}
   if(a.issuedAt>Date.now()+5000||a.expiresAt<=Date.now()||incident.proposedBy===a.approverScopedUserId||
    lease.issuedBy===a.approverScopedUserId||request.auth.userId!==incident.proposedBy||lease.reconciledAt||lease.device.active||lease.registerSession.status!=='OPEN'||lease.revision.expiresAt.getTime()>Date.now()||incident.createdAt.getTime()<lease.revision.expiresAt.getTime())
    throw conflict('Current independent manager and founder approval required');
   const evidence=incident.evidence as unknown as {position:Awaited<ReturnType<typeof position>>;recovered:{productVariantId:string;quantity:number}[];cashCount:number};
   const current=await position(tx,lease);
   // JSONB object key order is not stable: compare the explicit positional projection.
   const project=(v:typeof current)=>[v.expectedCash,v.postedSales,v.reservations.map(r=>[r.productVariantId,r.quantity])];
   if(digest(project(current))!==digest(project(evidence.position)))throw conflict('Cash, posted sales or stock changed; prepare a fresh incident and approval');
   const scope={id:lease.id,tenantId:lease.tenantId,locationId:lease.device.locationId,deviceId:lease.deviceId,userId:request.auth.userId};
   await releaseOfflineStock(tx,scope);
   const movements=[];
   for(const row of current.reservations){
    const actual=evidence.recovered.find(r=>r.productVariantId===row.productVariantId)!;
    const loss=new Prisma.Decimal(row.quantity).minus(actual.quantity);
    if(loss.gt(0)){const movement=await postInventoryMovement(tx,{tenantId:scope.tenantId,locationId:scope.locationId,deviceId:scope.deviceId,
      productVariantId:row.productVariantId,movementType:InventoryMovementType.ADJUSTMENT_LOSS,quantity:loss,referenceType:'OFFLINE_RECOVERY_INCIDENT',
      referenceId:incident.id,performedBy:request.auth.userId,reason:'Founder-approved lost-device stock discrepancy',metadata:{approvalId:a.approvalId}});
      movements.push({id:movement.id,productVariantId:row.productVariantId,quantity:loss.toString()});}
   }
   await tx.device.update({where:{id:lease.deviceId},data:{active:false}});
   await tx.offlineRegisterLease.update({where:{id:lease.id},data:{reconciledAt:new Date(),reconciledBy:request.auth.userId}});
   const result={ok:true,incidentId:id,leaseId:lease.id,deviceId:lease.deviceId,approvalId:a.approvalId,stockAdjustments:movements,
    observedCash:evidence.cashCount,expectedCash:current.expectedCash,cashVariance:new Prisma.Decimal(evidence.cashCount).minus(current.expectedCash).toString(),
    cashDisposition:'Documented variance only; no fictitious sale or cash movement. Verify actual cash at normal register close.'};
   await tx.offlineRecoveryIncident.update({where:{id},data:{resolvedAt:new Date(),resolvedBy:request.auth.userId,founderApprovalId:a.approvalId,result}});
   await writeAudit(tx,{tenantId:lease.tenantId,actorUserId:request.auth.userId,action:'offline.recovery_resolved',resourceType:'OfflineRecoveryIncident',resourceId:id,deviceId:lease.deviceId,after:result});
   return result;
  });
 });
}
