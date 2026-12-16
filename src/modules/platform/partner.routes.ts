import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withPlatformTransaction, type Database } from '../../database/pool.js';
import { authenticatePlatform } from '../auth/auth.guard.js';
import { passwordOptions } from '../auth/identity.service.js';
import { masterAudit } from '../billing/billing.service.js';
import { AppError, conflict, notFound } from '../../shared/errors.js';
import { parseIdempotencyKey } from '../../shared/idempotency.js';
import { encryptPayload } from '../../shared/encrypted-payload.js';
import { withPlatformIdempotency } from './platform-idempotency.js';
import { provisionOrganization } from '../organization/organization.service.js';
import { companySchema, provisionOrganizationSchema } from '../organization/organization.schemas.js';

const idOf=(request:FastifyRequest)=>z.object({id:z.string().uuid()}).parse(request.params).id;
const confirmation={confirmationPassword:z.string().min(1).max(200),reason:z.string().trim().min(5).max(300)};
const rate=z.number().min(0).max(1).multipleOf(0.0001);
const partnerInput=z.object({name:z.string().trim().min(2).max(160),email:z.string().trim().email().toLowerCase(),commissionRate:rate,
  password:z.string().trim().min(10).max(200),status:z.enum(['ACTIVE','BLOCKED']).default('ACTIVE'),notes:z.string().trim().max(2000).default(''),
  ...confirmation}).strict();
const partnerUpdate=z.object({name:z.string().trim().min(2).max(160),commissionRate:rate,status:z.enum(['ACTIVE','BLOCKED']),
  password:z.string().trim().max(200),notes:z.string().trim().max(2000),expectedVersion:z.number().int().positive(),...confirmation}).strict()
  .refine(value=>!value.password||value.password.length>=10,{path:['password'],message:'A nova senha deve ter pelo menos 10 caracteres.'});
const listQuery=z.object({search:z.string().trim().max(120).default(''),limit:z.coerce.number().int().min(1).max(100).default(50),
  offset:z.coerce.number().int().min(0).max(100000).default(0)});
const settlementInput=z.object({commissionIds:z.array(z.string().uuid()).min(1).max(500),reference:z.string().trim().max(200).default(''),...confirmation}).strict();
const companyUpdate=companySchema.pick({name:true,legalName:true,taxId:true,businessActivity:true})
  .extend({status:z.enum(['ACTIVE','INACTIVE']),expectedVersion:z.number().int().positive(),reason:z.string().trim().min(5).max(300)}).strict();

const partnerSelect=`SELECT partner.id,partner.name,partner.email,partner.commission_rate::text AS "commissionRate",partner.status,partner.notes,
  partner.version,partner.created_at AS "createdAt",(SELECT count(*)::int FROM companies c WHERE c.partner_id=partner.id) AS "companiesCount",
  (SELECT COALESCE(sum(amount_cents),0)::text FROM partner_commissions k WHERE k.partner_id=partner.id AND k.status='PENDING') AS "pendingCents",
  (SELECT COALESCE(sum(amount_cents),0)::text FROM partner_commissions k WHERE k.partner_id=partner.id AND k.status='PAID') AS "paidCents"
 FROM partners partner`;
const commissionSelect=`SELECT k.id,k.kind,c.name AS "companyName",i.period AS "invoicePeriod",k.base_cents::text AS "baseCents",k.rate::text AS rate,
  k.amount_cents::text AS "amountCents",k.status,k.settlement_id AS "settlementId",k.created_at AS "createdAt"
 FROM partner_commissions k JOIN companies c ON c.id=k.company_id LEFT JOIN invoices i ON i.id=k.invoice_id
 WHERE k.partner_id=$1 ORDER BY k.created_at DESC,k.id LIMIT 500`;

const requireMaster=async(request:FastifyRequest)=>{
  if(request.platformAuth.role!=='PLATFORM_ADMIN')throw new AppError(403,'PARTNER_FORBIDDEN','Seu perfil de parceiro não possui acesso a esta área.');
};
const requirePartner=async(request:FastifyRequest)=>{
  if(request.platformAuth.role!=='PARTNER')throw new AppError(403,'PARTNER_REQUIRED','Esta área é exclusiva para parceiros comerciais.');
};

/** Commercial partners: registration and payouts by the Master; a limited portal for the partner itself. */
export async function partnerRoutes(app:FastifyInstance,db:Database,env:AppEnv) {
  const auth=authenticatePlatform(env,db);
  const confirm=async(request:FastifyRequest)=>{
    const {confirmationPassword}=z.object(confirmation).parse(request.body);
    const valid=await withPlatformTransaction(db,request.platformAuth,async c=>{
      const row=(await c.query<{password_hash:string}>("SELECT password_hash FROM platform_admins WHERE id=$1 AND status='ACTIVE'",[request.platformAuth.userId])).rows[0];
      return row?argon2.verify(row.password_hash,confirmationPassword).catch(()=>false):false;
    });
    if(!valid)throw new AppError(403,'CONFIRMATION_PASSWORD_INVALID','Confirme sua senha atual do acesso master.');
  };
  const master=[auth,confirm];
  const mutate=async(request:FastifyRequest,reply:FastifyReply,operation:string,payload:unknown,execute:(client:PoolClient)=>Promise<unknown>)=>{
    const key=parseIdempotencyKey(request.headers['idempotency-key']);
    const result=await withPlatformTransaction(db,request.platformAuth,client=>withPlatformIdempotency(client,request.platformAuth,key,
      operation,payload,async()=>({statusCode:200,body:await execute(client)})));
    return reply.header('Idempotency-Replayed',String(result.replayed)).code(result.statusCode).send(result.body);
  };

  // ---- Master: partners and payouts ----
  app.get('/platform/partners',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requireMaster(request);
    return withPlatformTransaction(db,request.platformAuth,async c=>{
      const f=listQuery.parse(request.query);
      const result=await c.query(`${partnerSelect} WHERE ($1='' OR position(lower($1) in lower(partner.name||' '||partner.email))>0)
        ORDER BY partner.created_at DESC,partner.id LIMIT $2 OFFSET $3`,[f.search,f.limit,f.offset]);
      return {data:result.rows,limit:f.limit,offset:f.offset};
    });
  });
  app.post('/platform/partners',{preHandler:master,config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const input=partnerInput.parse(request.body);
    return mutate(request,reply,'partner.create',{name:input.name,email:input.email,commissionRate:input.commissionRate,status:input.status},
      async c=>{
        if((await c.query('SELECT 1 FROM partners WHERE email=$1 LIMIT 1',[input.email])).rowCount)throw conflict('Este e-mail já pertence a um parceiro.');
        const id=randomUUID();
        await c.query(`INSERT INTO partners(id,name,email,password_hash,commission_rate,status,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id,input.name,input.email,await argon2.hash(input.password,passwordOptions),input.commissionRate,input.status,input.notes,request.platformAuth.userId]);
        await masterAudit(c,request.platformAuth,{action:'partner.created',entityType:'partner',entityId:id,
          after:{name:input.name,email:input.email,commissionRate:input.commissionRate,status:input.status},reason:input.reason});
        return {id};
      });
  });
  app.patch('/platform/partners/:id',{preHandler:master},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const id=idOf(request),input=partnerUpdate.parse(request.body);
    return mutate(request,reply,'partner.update',{id,...input},async c=>{
      const before=(await c.query<{name:string;commission_rate:string;status:string;version:number}>('SELECT name,commission_rate::text,status,version FROM partners WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if(!before)throw notFound('Parceiro não encontrado.');
      if(before.version!==input.expectedVersion)throw conflict('Parceiro alterado em outra sessão. Recarregue.');
      await c.query(`UPDATE partners SET name=$2,commission_rate=$3,status=$4,notes=$5,version=version+1${input.password?',password_hash=$6':''} WHERE id=$1`,
        [id,input.name,input.commissionRate,input.status,input.notes,...(input.password?[await argon2.hash(input.password,passwordOptions)]:[])]);
      await masterAudit(c,request.platformAuth,{action:'partner.updated',entityType:'partner',entityId:id,
        before:{name:before.name,commissionRate:before.commission_rate,status:before.status},
        after:{name:input.name,commissionRate:input.commissionRate,status:input.status,passwordReset:!!input.password},reason:input.reason});
      return {id,version:input.expectedVersion+1};
    });
  });
  app.get('/platform/partners/:id/statement',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requireMaster(request);
    const id=idOf(request);
    return withPlatformTransaction(db,request.platformAuth,async c=>{
      const partner=(await c.query(`${partnerSelect} WHERE partner.id=$1`,[id])).rows[0];
      if(!partner)throw notFound('Parceiro não encontrado.');
      return {partner,commissions:(await c.query(commissionSelect,[id])).rows,
        settlements:(await c.query(`SELECT id,total_cents::text AS "totalCents",reference,reason,created_at AS "createdAt" FROM partner_settlements
          WHERE partner_id=$1 ORDER BY created_at DESC,id LIMIT 100`,[id])).rows};
    });
  });
  app.post('/platform/partners/:id/settlements',{preHandler:master,config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const id=idOf(request),input=settlementInput.parse(request.body);
    return mutate(request,reply,'partner.settle',{id,commissionIds:input.commissionIds,reference:input.reference,reason:input.reason},
      async c=>{
        if(!(await c.query('SELECT id FROM partners WHERE id=$1 FOR UPDATE',[id])).rowCount)throw notFound('Parceiro não encontrado.');
        // Clear refusal before the SQL safeguard: every listed commission must be pending and belong to this partner.
        const payable=(await c.query<{n:string}>(`SELECT count(*)::text AS n FROM partner_commissions
          WHERE partner_id=$1 AND id=ANY($2::uuid[]) AND status='PENDING'`,[id,input.commissionIds])).rows[0]!.n;
        if(new Set(input.commissionIds).size!==input.commissionIds.length||Number(payable)!==input.commissionIds.length)
          throw conflict('Selecione somente comissões pendentes deste parceiro. Atualize o extrato antes de registrar o repasse.');
        // partner_settle raises PARTNER_SETTLEMENT_MISMATCH unless every listed commission is pending and belongs to this partner.
        const settlement=(await c.query<{partner_settle:string}>('SELECT rastreia.partner_settle($1,$2,$3,$4,$5)',
          [id,input.commissionIds,input.reference,input.reason,request.platformAuth.userId])).rows[0]!.partner_settle;
        const total=(await c.query<{total_cents:string}>('SELECT total_cents::text FROM partner_settlements WHERE id=$1',[settlement])).rows[0]!.total_cents;
        await masterAudit(c,request.platformAuth,{action:'partner.settled',entityType:'partner_settlement',entityId:settlement,
          after:{partnerId:id,totalCents:total,commissions:input.commissionIds.length,reference:input.reference},reason:input.reason});
        return {id:settlement,totalCents:total,count:input.commissionIds.length};
      });
  });

  // ---- Partner portal: only what belongs to the partner behind the token ----
  app.get('/platform/partner/overview',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requirePartner(request);
    return withPlatformTransaction(db,request.platformAuth,async c=>{
      const me=(await c.query<{id:string;name:string;email:string;commission_rate:string}>('SELECT id,name,email,"commissionRate"::text AS commission_rate FROM rastreia.partner_self()')).rows[0];
      if(!me)throw notFound('Parceiro não encontrado.');
      const totals=(await c.query<{pending_cents:string;paid_cents:string}>(`SELECT COALESCE(sum(amount_cents) FILTER(WHERE status='PENDING'),0)::text AS pending_cents,
        COALESCE(sum(amount_cents) FILTER(WHERE status='PAID'),0)::text AS paid_cents FROM partner_commissions WHERE partner_id=$1`,[request.platformAuth.userId])).rows[0]!;
      return {partner:{id:me.id,name:me.name,email:me.email,commissionRate:me.commission_rate},
        totals:{pendingCents:totals.pending_cents,paidCents:totals.paid_cents}};
    });
  });
  app.get('/platform/partner/companies',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requirePartner(request);
    return withPlatformTransaction(db,request.platformAuth,async c=>({
      data:(await c.query('SELECT * FROM rastreia.partner_companies()')).rows,
      units:(await c.query('SELECT * FROM rastreia.partner_company_units()')).rows}));
  });
  app.patch('/platform/partner/companies/:id',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requirePartner(request);
    const id=idOf(request),input=companyUpdate.parse(request.body);
    return mutate(request,reply,'partner.company.update',{id,...input},async c=>{
      // Ownership is enforced here and again by the row policy: another partner's company simply does not exist for this one.
      const before=(await c.query<{name:string;legal_name:string;status:string;version:number}>(
        'SELECT name,legal_name,status,version FROM companies WHERE id=$1 AND partner_id=$2 FOR UPDATE',[id,request.platformAuth.userId])).rows[0];
      if(!before)throw notFound('Empresa não encontrada.');
      if(before.version!==input.expectedVersion)throw conflict('Empresa alterada em outra sessão. Recarregue.');
      await c.query(`UPDATE companies SET name=$2,legal_name=$3,tax_id_encrypted=$4,status=$5,business_activity=$6,version=version+1 WHERE id=$1`,
        [id,input.name,input.legalName,encryptPayload({taxId:input.taxId},env.MESSAGE_PAYLOAD_SECRET||env.TRACKING_TOKEN_PEPPER),input.status,input.businessActivity??'GENERAL']);
      await masterAudit(c,request.platformAuth,{action:'partner.company_updated',entityType:'company',entityId:id,
        before:{name:before.name,legalName:before.legal_name,status:before.status},
        after:{name:input.name,legalName:input.legalName,businessActivity:input.businessActivity??'GENERAL',status:input.status,taxIdMasked:`***${input.taxId.slice(-4)}`},reason:input.reason});
      return {id,version:input.expectedVersion+1};
    });
  });
  app.get('/platform/partner/commissions',{preHandler:auth},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requirePartner(request);
    return withPlatformTransaction(db,request.platformAuth,async c=>({
      data:(await c.query('SELECT * FROM rastreia.partner_commission_list()')).rows,
      settlements:(await c.query('SELECT * FROM rastreia.partner_settlement_list()')).rows}));
  });
  app.post('/platform/partner/provision',{preHandler:auth,config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
    reply.header('Cache-Control','no-store');await requirePartner(request);
    const input=provisionOrganizationSchema.parse(request.body);
    // The partner sets the setup amount of its own sale; who earns it is never its choice, only itself.
    const bound={...input,companies:input.companies.map(company=>({...company,partnerId:request.platformAuth.userId}))};
    return mutate(request,reply,'partner.provision',{companies:bound.companies.length,units:bound.companies.reduce((n,c)=>n+c.units.length,0)},
      async c=>provisionOrganization(c,env,request.platformAuth,bound));
  });
}
