import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withPlatformTransaction, type Database } from '../../database/pool.js';
import { authenticatePlatform } from '../../modules/auth/auth.guard.js';
import { masterAudit } from '../../modules/billing/billing.service.js';
import { withPlatformIdempotency } from '../../modules/platform/platform-idempotency.js';
import { decryptPayload, encryptPayload } from '../../shared/encrypted-payload.js';
import { AppError, conflict } from '../../shared/errors.js';
import { parseIdempotencyKey } from '../../shared/idempotency.js';
import { cookieOptions, cookieName } from './btg.routes.js';
import { btgReceiverSql } from './btg.receiver.js';
import { authorizationUrl, btgInfrastructure, createPlatformState, hash } from './btg.oauth.js';

type ReceiverRow={application_id:string;tax_id_encrypted:string;pix_key:string;enabled:boolean;tokens_encrypted:string|null;expires_at:Date|null;application_version:number|null;version:number};
const confirmation={confirmationPassword:z.string().min(1).max(200),reason:z.string().trim().min(5).max(300)};
const inputSchema=z.object({applicationId:z.uuid(),taxId:z.string().trim().max(25).transform(value=>value.replace(/\D/g,''))
  .refine(value=>/^\d{14}$/.test(value),'Informe o CNPJ da conta recebedora.'),pixKey:z.string().trim().min(1).max(140),
  enabled:z.boolean().default(true),expectedVersion:z.number().int().nonnegative(),...confirmation}).strict();
const receiverStatus=(row:ReceiverRow|undefined,application:{version:number;mode:string}|undefined)=>{
 if(!row)return 'NOT_CONFIGURED';
 if(!row.enabled)return 'DISABLED';
 if(!row.tokens_encrypted)return 'AWAITING_AUTHORIZATION';
 if(!application||application.mode!=='production'||application.version!==row.application_version)return 'AUTHORIZATION_OUTDATED';
 return 'READY';
};
/** Receiving account of the platform for invoice charges; configured and authorized by the Master. */
export async function btgReceiverRoutes(app:FastifyInstance,db:Database,env:AppEnv){
 const auth=authenticatePlatform(env,db);
 const confirm=async(request:FastifyRequest)=>{
  const {confirmationPassword}=z.object(confirmation).parse(request.body);
  const valid=await withPlatformTransaction(db,request.platformAuth,async c=>{
   const row=(await c.query<{password_hash:string}>("SELECT password_hash FROM platform_admins WHERE id=$1 AND status='ACTIVE'",[request.platformAuth.userId])).rows[0];
   return row?argon2.verify(row.password_hash,confirmationPassword).catch(()=>false):false;
  });
  if(!valid)throw new AppError(403,'CONFIRMATION_PASSWORD_INVALID','Confirme sua senha atual do acesso master.');
 };
 const writeOptions={preHandler:[auth,confirm],config:{rateLimit:{max:5,timeWindow:'1 minute'}}};
 app.get('/platform/btg/receiver',{preHandler:auth},async(request,reply)=>{
  reply.header('Cache-Control','no-store');
  return withPlatformTransaction(db,request.platformAuth,async c=>{
   const row=(await c.query<ReceiverRow>('SELECT application_id,tax_id_encrypted,pix_key,enabled,tokens_encrypted,expires_at,application_version,version FROM btg_platform_receivers')).rows[0];
   const application=row?(await c.query<{version:number;mode:string}>('SELECT version,mode FROM btg_platform_applications WHERE id=$1',[row.application_id])).rows[0]:undefined;
   const taxId=row?decryptPayload<{taxId:string}>(row.tax_id_encrypted,env.BTG_ENCRYPTION_SECRET).taxId:'';
   return {status:receiverStatus(row,application),version:row?.version??0,applicationId:row?.application_id??null,pixKey:row?.pix_key??'',
    taxIdMasked:taxId?`***${taxId.slice(-4)}`:'',enabled:row?.enabled??false,
    infrastructureReady:Boolean(env.BTG_ENABLED&&env.BTG_REDIRECT_URI&&env.BTG_ENCRYPTION_SECRET.length>=32)};
  });
 });
 app.put('/platform/btg/receiver',writeOptions,async(request,reply)=>{
  reply.header('Cache-Control','no-store');
  const input=inputSchema.parse(request.body);const key=parseIdempotencyKey(request.headers['idempotency-key']);
  const result=await withPlatformTransaction(db,request.platformAuth,c=>withPlatformIdempotency(c,request.platformAuth,key,'btg.receiver',
   {applicationId:input.applicationId,taxIdLast:input.taxId.slice(-4),pixKey:input.pixKey,enabled:input.enabled,expectedVersion:input.expectedVersion,reason:input.reason},
   async()=>({statusCode:200,body:await (async()=>{
    await c.query("SELECT pg_advisory_xact_lock(hashtext('btg-platform-receiver'))");
    const before=(await c.query<ReceiverRow>('SELECT version FROM btg_platform_receivers')).rows[0];
    if((before?.version??0)!==input.expectedVersion)throw conflict('A conta recebedora mudou. Atualize antes de salvar.');
    const application=(await c.query<{version:number}>("SELECT version FROM btg_platform_applications WHERE id=$1 AND mode='production'",[input.applicationId])).rows[0];
    if(!application)throw conflict('A conta recebedora deve usar uma aplicação BTG de produção.');
    const version=(await c.query<{btg_receiver_save:number}>('SELECT rastreia.btg_receiver_save($1,$2,$3,$4)',
     [input.applicationId,encryptPayload({taxId:input.taxId},env.BTG_ENCRYPTION_SECRET),input.pixKey,input.enabled])).rows[0]!.btg_receiver_save;
    await masterAudit(c,request.platformAuth,{action:'btg.receiver.saved',entityType:'btg_receiver',entityId:input.applicationId,
     before:{version:before?.version??0},after:{enabled:input.enabled,taxIdMasked:`***${input.taxId.slice(-4)}`,pixKey:input.pixKey,version},reason:input.reason});
    return {version,status:input.enabled?'AWAITING_AUTHORIZATION':'DISABLED'};
   })()})));
  reply.header('Idempotency-Replayed',String(result.replayed));return reply.code(result.statusCode).send(result.body);
 });
 app.post('/platform/btg/receiver/authorization',writeOptions,async(request,reply)=>{
  btgInfrastructure(env);
  const {expectedVersion}=z.object({expectedVersion:z.number().int().positive(),...confirmation}).parse(request.body);
  const started=await withPlatformTransaction(db,request.platformAuth,async c=>{
   const row=(await c.query<ReceiverRow>('SELECT application_id,tax_id_encrypted,pix_key,enabled,tokens_encrypted,expires_at,application_version,version FROM btg_platform_receivers')).rows[0];
   if(!row||!row.enabled)throw conflict('Salve a conta recebedora antes de autorizar.');
   if(row.version!==expectedVersion)throw conflict('A conta recebedora mudou. Atualize antes de autorizar.');
   const credentials=await btgReceiverSql.application(c,env,row.application_id);
   if(!credentials)throw conflict('A aplicação desta conta não é de produção.');
   const {state,ticket}=createPlatformState(env,request.platformAuth.userId,row.application_id,credentials);
   const browser=randomBytes(32).toString('base64url');
   if(!await btgReceiverSql.begin(c,state,hash(ticket),hash(browser)))throw conflict('Salve a conta recebedora antes de autorizar.');
   return {authorizationUrl:authorizationUrl(env,ticket,credentials),expiresAt:new Date(state.exp).toISOString(),browser};
  });
  return reply.header('Cache-Control','no-store').setCookie(cookieName,started.browser,cookieOptions)
   .send({authorizationUrl:started.authorizationUrl,expiresAt:started.expiresAt});
 });
}
