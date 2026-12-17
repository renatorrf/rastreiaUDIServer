import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import argon2 from 'argon2';
import cookie from '@fastify/cookie';
import Fastify,{ type FastifyInstance } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { ZodError } from 'zod';
import { afterAll,beforeAll,describe,it,expect } from 'vitest';
import { parseAppEnv } from '../../config/env.js';
import { withPlatformTransaction,type Database } from '../../database/pool.js';
import { createPlatformTokenPair } from '../../modules/auth/token.service.js';
import { platformLogin } from '../../modules/platform/platform-auth.service.js';
import { partnerRoutes } from './partner.routes.js';
import { billingRoutes } from '../billing/billing.routes.js';
import { platformRoutes } from './platform.routes.js';

describe('Commercial partners: Master management, limited portal and commissions',()=>{
 const pg=new PGlite({extensions:{citext}}),admin=randomUUID(),user=randomUUID(),tenant=randomUUID(),company=randomUUID(),unit=randomUUID();
 const password='test-master-password',partnerPassword='partner-password-123';let app:FastifyInstance,headers:Record<string,string>;
 const env=parseAppEnv({NODE_ENV:'test',DATABASE_URL:'postgresql://unused:unused@localhost/unused',JWT_ACCESS_SECRET:'a'.repeat(40),JWT_REFRESH_SECRET:'b'.repeat(40),TRACKING_TOKEN_PEPPER:'c'.repeat(40),
  BTG_ENCRYPTION_SECRET:'d'.repeat(40)});
 const query=async(sql:string,params:unknown[]=[])=>{const r=await pg.query(sql,params);return {...r,rowCount:Math.max(r.affectedRows??0,r.rows.length)};};
 const db={query,connect:async()=>{const c={query,release:()=>{}};return c;}} as unknown as Database;
 const master={userId:admin,sessionId:randomUUID(),role:'PLATFORM_ADMIN' as const};
 const key=()=>({'Idempotency-Key':randomUUID()});
 beforeAll(async()=>{
  await pg.exec(`CREATE EXTENSION citext;CREATE SCHEMA rastreia;SET search_path=rastreia,public;CREATE ROLE rastreia_runtime;GRANT USAGE ON SCHEMA rastreia TO rastreia_runtime;
   CREATE FUNCTION current_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.user_id',true),'')::uuid$$;
   CREATE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.tenant_id',true),'')::uuid$$;
   CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at=now();RETURN NEW;END;$$;
   CREATE TABLE tenants(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),status text DEFAULT 'ACTIVE',name text,slug citext UNIQUE,timezone text,updated_at timestamptz DEFAULT now());
   CREATE TABLE users(id uuid PRIMARY KEY,status text DEFAULT 'ACTIVE',password_hash text,name text,email citext UNIQUE,email_verified_at timestamptz,updated_at timestamptz DEFAULT now());
   CREATE TABLE tenant_users(id uuid DEFAULT gen_random_uuid(),tenant_id uuid,user_id uuid,role text,status text DEFAULT 'ACTIVE',updated_at timestamptz DEFAULT now());
   CREATE TABLE companies(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid,name text,legal_name text,business_activity text,status text DEFAULT 'ACTIVE',tax_id_encrypted text,
    version integer DEFAULT 1,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),UNIQUE(id,tenant_id));
   CREATE TABLE stores(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid,company_id uuid,name text,status text DEFAULT 'ACTIVE',address_line text,address_number text,complement text,neighborhood text,
    city text,state text,postal_code text,latitude float8,longitude float8,contact_phone text,plan_code text,address_confidence float8,opening_time time,closing_time time,
    operating_weekdays integer[] DEFAULT ARRAY[0,1,2,3,4,5,6],created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),UNIQUE(id,tenant_id));
   CREATE TABLE user_store_access(tenant_user_id uuid,user_id uuid,store_id uuid);
   CREATE FUNCTION store_in_scope(requested uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM stores WHERE id=requested AND tenant_id=current_tenant_id()) AND coalesce(current_setting('app.store_ids',true)::jsonb ? requested::text,false)$$;
   CREATE FUNCTION tenant_session_is_current(t uuid,u uuid,r text,ids uuid[]) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM tenant_users WHERE tenant_id=t AND user_id=u AND role=r AND status='ACTIVE')$$;
   CREATE FUNCTION has_store_access(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM user_store_access WHERE user_id=$1 AND store_id=$2)$$;
   CREATE TABLE deliveries(id uuid PRIMARY KEY,store_id uuid);CREATE TABLE delivery_offers(id uuid PRIMARY KEY,store_id uuid);
   CREATE TABLE shift_slots(id uuid PRIMARY KEY,store_id uuid);CREATE TABLE shift_templates(id uuid PRIMARY KEY,store_id uuid);
   CREATE TABLE shift_positions(id uuid PRIMARY KEY,slot_id uuid,status text);
   CREATE TABLE audit_logs(tenant_id uuid,actor_user_id uuid,action text,entity_type text,entity_id uuid,before_data jsonb,after_data jsonb,ip inet);
   CREATE TABLE company_service_settings(tenant_id uuid,company_id uuid,provider text,enabled boolean,public_config jsonb,secret_config_encrypted text);
   CREATE TABLE commerce_pix_payments(order_id uuid PRIMARY KEY,company_id uuid,status text,refund_required boolean DEFAULT false,paid_at timestamptz,created_at timestamptz DEFAULT now());
   -- Identity tables of 0030, minimal shape: the provisioning flow inserts an invite for the client's manager.
   CREATE TABLE identity_actions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid NOT NULL REFERENCES users(id),kind text,token_hash char(64) NOT NULL UNIQUE,
    tenant_id uuid REFERENCES tenants(id),store_id uuid REFERENCES stores(id),requires_password boolean DEFAULT false,expires_at timestamptz,consumed_at timestamptz,created_at timestamptz DEFAULT now());
   CREATE TABLE identity_sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES users(id),token_hash char(64) UNIQUE,expires_at timestamptz,revoked_at timestamptz,created_at timestamptz DEFAULT now());
   CREATE TABLE email_jobs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),dedup_key text UNIQUE,encrypted_payload text,status text DEFAULT 'PENDING',attempts integer DEFAULT 0,
    available_at timestamptz DEFAULT now(),expires_at timestamptz,sent_at timestamptz,last_error text,created_at timestamptz DEFAULT now());
   -- Scope table of 0033, minimal shape: created_by keeps its master-only foreign key.
   CREATE TABLE user_access_scopes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid REFERENCES tenants(id),user_id uuid REFERENCES users(id),scope_level text,
    company_id uuid,store_id uuid,role text DEFAULT 'TENANT_MANAGER',status text DEFAULT 'ACTIVE',valid_from timestamptz DEFAULT now(),valid_until timestamptz,
    permissions jsonb DEFAULT '{}',created_by uuid,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
   -- Identity lookup of 0030, the one the invitation flow actually calls.
   CREATE FUNCTION identity_by_email(requested_email text) RETURNS TABLE(id uuid,name text,email citext,password_hash text,status text,email_verified_at timestamptz)
    LANGUAGE sql STABLE SECURITY DEFINER AS $$SELECT id,name,email,password_hash,status,email_verified_at FROM users WHERE email=requested_email::citext LIMIT 1$$;
GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA rastreia TO rastreia_runtime;`);
  for(const name of ['0023_platform_administration.sql'])
   await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/'+name,import.meta.url),'utf8')+'COMMIT;')
    .catch(error=>{throw new Error(name+': '+(error as Error).message);});
  // Defined by 0030 with more context than this suite needs; every later migration depends on it.
  await pg.exec(`CREATE FUNCTION is_master() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$SELECT EXISTS(SELECT 1 FROM platform_admins WHERE id=nullif(current_setting('app.platform_admin_id',true),'')::uuid AND status='ACTIVE')$$`);
  for(const name of ['0024_platform_idempotency.sql','0031_unit_billing.sql','0083_invoice_pix_charges.sql','0084_partner_program.sql','0085_partner_stores_policy.sql'])
   await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/'+name,import.meta.url),'utf8')+'COMMIT;')
    .catch(error=>{throw new Error(name+': '+(error as Error).message);});
  // Policies of 0030/0033 that the loaded migrations expect to find (the real ones DROP older policies).
  await pg.exec(`
   ALTER TABLE companies ENABLE ROW LEVEL SECURITY;ALTER TABLE companies FORCE ROW LEVEL SECURITY;
   CREATE POLICY companies_master ON companies USING(is_master()) WITH CHECK(is_master());
   -- The real scoped read (0033) reaches stores: kept here because a stores policy that looks back at companies loops with it.
   CREATE POLICY companies_scoped_read ON companies FOR SELECT USING(EXISTS(SELECT 1 FROM stores WHERE company_id=companies.id));
   ALTER TABLE users ENABLE ROW LEVEL SECURITY;ALTER TABLE users FORCE ROW LEVEL SECURITY;
   CREATE POLICY users_master_insert ON users FOR INSERT WITH CHECK(is_master());
   ALTER TABLE tenant_users ENABLE ROW LEVEL SECURITY;ALTER TABLE tenant_users FORCE ROW LEVEL SECURITY;
   CREATE POLICY tenant_users_master ON tenant_users USING(is_master()) WITH CHECK(is_master());
   ALTER TABLE identity_actions ENABLE ROW LEVEL SECURITY;ALTER TABLE identity_actions FORCE ROW LEVEL SECURITY;
   CREATE POLICY identity_actions_self ON identity_actions FOR INSERT WITH CHECK(is_master());
   ALTER TABLE email_jobs ENABLE ROW LEVEL SECURITY;ALTER TABLE email_jobs FORCE ROW LEVEL SECURITY;
   CREATE POLICY email_jobs_insert ON email_jobs FOR INSERT WITH CHECK(is_master() OR current_user_id() IS NOT NULL);
   ALTER TABLE user_access_scopes ENABLE ROW LEVEL SECURITY;ALTER TABLE user_access_scopes FORCE ROW LEVEL SECURITY;
   CREATE POLICY scopes_master ON user_access_scopes USING(is_master()) WITH CHECK(is_master());
   GRANT SELECT,INSERT,UPDATE ON companies,stores,users,tenant_users,identity_actions,email_jobs,user_access_scopes TO rastreia_runtime;`);
  const hashed=await argon2.hash(password);
  await query("INSERT INTO platform_admins(id,name,email,password_hash) VALUES($1,'Master teste','master@example.test',$2)",[admin,hashed]);
  await query(`INSERT INTO tenants(id,name,slug) VALUES($1,'Grupo teste','grupo-teste')`,[tenant]);
  await query(`INSERT INTO users(id,password_hash,name,email) VALUES($1,$2,'Gestor teste','gestor@example.test')`,[user,hashed]);
  await query("INSERT INTO tenant_users(tenant_id,user_id,role,status) VALUES($1,$2,'TENANT_MANAGER','ACTIVE')",[tenant,user]);
  await query(`INSERT INTO companies(id,tenant_id,name,legal_name,business_activity) VALUES($1,$2,'Empresa teste','Empresa teste ME','GENERAL')`,[company,tenant]);
  await query(`INSERT INTO stores(id,tenant_id,company_id,name,address_line,city,state,latitude,longitude,plan_code) VALUES($1,$2,$3,'Loja teste','Rua A','Cidade','SP',0,0,'BASICO')`,[unit,tenant,company]);
  await query(`INSERT INTO billing_profiles(tenant_id,store_id,legal_name,trade_name,tax_id_encrypted,financial_email,financial_contact,billing_address,plan_code,recurring_amount,due_day,starts_on,enabled)
   VALUES($1,$2,'Loja teste ME','Loja teste','enc','fin@example.test','Financeiro','{}','BASICO',150.00,10,date_trunc('month',now())::date,true)`,[tenant,unit]);
  await pg.exec(`SET LOCAL search_path=rastreia,public`);
  app=Fastify();app.decorateRequest('auth');app.decorateRequest('platformAuth');
  app.setErrorHandler((err,_req,res)=>{const e=err as Error&{statusCode?:number};res.code(err instanceof ZodError?422:e.statusCode??500).send({message:e.message,code:(err as {code?:string}).code});});
  await app.register(cookie);await platformRoutes(app,db,env);await partnerRoutes(app,db,env);await billingRoutes(app,db,env);
  headers={authorization:`Bearer ${(await createPlatformTokenPair(env,{userId:admin})).accessToken}`};
 },60000);
 afterAll(async()=>{await app?.close();await pg.close();});
 const createPartner=async(email:string,rate=0.1)=>app.inject({method:'POST',url:'/platform/partners',headers:{...headers,...key()},
  payload:{name:'Parceiro teste',email,commissionRate:rate,password:partnerPassword,status:'ACTIVE',notes:'',reason:'Primeiro parceiro do canal',confirmationPassword:password}}).then(r=>({status:r.statusCode,body:r.json<{id:string;message?:string}>()}));
 const login=async(email:string)=>platformLogin(db,env,{email,password:partnerPassword});
 const partnerHeaders=async(email:string)=>({authorization:`Bearer ${(await login(email)).accessToken}`});
 const provision=(extra:Record<string,unknown>={})=>({group:{name:'Grupo do parceiro',slug:'grupo-'+randomUUID().slice(0,8),timezone:'America/Sao_Paulo'},
  manager:{name:'Gestor convidado',email:'novo'+randomUUID().slice(0,6)+'@example.test'},scope:{level:'TENANT',targetKeys:[]},
  companies:[{key:'c1',company:{name:'Empresa nova',legalName:'Empresa nova ME',taxId:'12345678000195',businessActivity:'GENERAL'},...extra,
   units:[{key:'u1',store:{name:'Unidade nova',addressLine:'Rua das Flores 10',city:'São Paulo',state:'SP',latitude:-23.5,longitude:-46.6,
     openingTime:'09:00',closingTime:'18:00',operatingWeekdays:[1,2,3,4,5]},billing:{legalName:'Empresa nova ME',tradeName:'Empresa nova',taxId:'12345678000195',
     financialEmail:'fin@nova.test',financialContact:'Financeiro',billingAddress:{addressLine:'Rua das Flores 10',number:'10',neighborhood:'Centro',city:'São Paulo',state:'SP',postalCode:'01000-000'},
     planCode:'BASICO',recurringAmount:'150.00',dueDay:10,startsOn:new Date().toISOString().slice(0,10),enabled:true}}]}]});

 let partnerId:string;const partnerEmail='parceiro@example.test',otherEmail='outro@example.test';
 it('creates a partner only with the Master password and never lists a password',async()=>{
  const wrong=await app.inject({method:'POST',url:'/platform/partners',headers:{...headers,...key()},payload:{name:'Parceiro',email:partnerEmail,commissionRate:0.1,password:partnerPassword,reason:'Sem senha correta',confirmationPassword:'wrong'}});
  expect(wrong.statusCode).toBe(403);
  const created=await createPartner(partnerEmail);expect(created.status,created.body.message).toBe(200);partnerId=created.body.id;
  expect((await createPartner(partnerEmail)).status).toBe(409);
  const list=await app.inject({url:'/platform/partners',headers});expect(list.statusCode).toBe(200);
  expect(list.json<{data:Array<{id:string;pendingCents:string}>}>().data.map(v=>v.id)).toContain(partnerId);expect(list.body).not.toContain(partnerPassword);
 });
 it('signs the partner in through the same portal and keeps it out of every Master route',async()=>{
  const session=await login(partnerEmail);expect(session.user.role).toBe('PARTNER');
  const ph=await partnerHeaders(partnerEmail);
  expect((await app.inject({url:'/platform/partners',headers:ph})).statusCode).toBe(403);
  expect((await app.inject({url:'/platform/partners/'+partnerId+'/statement',headers:ph})).statusCode).toBe(403);
  expect((await app.inject({url:'/platform/invoices',headers:ph})).statusCode).toBe(403);
  
  const me=await app.inject({url:'/platform/partner/overview',headers:ph});expect(me.statusCode,me.body).toBe(200);
  expect(me.json()).toMatchObject({partner:{id:partnerId,commissionRate:'0.1000'},totals:{pendingCents:'0',paidCents:'0'}});
  // The partner door asks only for e-mail and password, and never opens a Master account.
  const door=(email:string,secret=partnerPassword)=>app.inject({method:'POST',url:'/platform/auth/partner-login',payload:{email,password:secret}});
  const opened=await door(partnerEmail);expect(opened.statusCode,opened.body).toBe(200);
  expect(opened.json<{user:{role:string}}>().user.role).toBe('PARTNER');
  expect((await door('master@example.test',password)).statusCode).toBe(403);
  expect((await door('ninguem@example.test')).statusCode).toBe(401);
  // A Master token is not a partner.
  expect((await app.inject({url:'/platform/partner/overview',headers})).statusCode).toBe(403);
 });
 it('provisions a client for the partner with the setup commission, bound to itself',async()=>{
  const ph=await partnerHeaders(partnerEmail);
  const result=await app.inject({method:'POST',url:'/platform/partner/provision',headers:{...ph,...key()},payload:provision({setupAmountCents:50000,partnerId:randomUUID()})});
  expect(result.statusCode,result.body).toBe(200);
  const companies=await app.inject({url:'/platform/partner/companies',headers:ph}).then(r=>r.json<{data:Array<{id:string;name:string}>;units:Array<{id:string;companyId:string}>}>());
  expect(companies.data).toHaveLength(1);expect(companies.units).toHaveLength(1);
  expect((await query('SELECT partner_id FROM companies WHERE id=$1',[companies.data[0]!.id])).rows[0].partner_id).toBe(partnerId);
  const commissions=await app.inject({url:'/platform/partner/commissions',headers:ph}).then(r=>r.json<{data:Array<{kind:string;amountCents:string;status:string}>}>());
  expect(commissions.data).toMatchObject([{kind:'SETUP',amountCents:'50000',status:'PENDING'}]);
 });
 it('blocks a partner from editing a company it did not create',async()=>{
  const other=await createPartner(otherEmail,0.2);expect(other.status).toBe(200);
  const oh=await partnerHeaders(otherEmail);
  const mine=await app.inject({url:'/platform/partner/companies',headers:await partnerHeaders(partnerEmail)}).then(r=>r.json<{data:Array<{id:string;version:number}>}>().data[0]!);
  const attempt=await app.inject({method:'PATCH',url:'/platform/partner/companies/'+mine.id,headers:{...oh,...key()},
   payload:{name:'Roubada',legalName:'Roubada ME',taxId:'12345678000195',businessActivity:'GENERAL',status:'ACTIVE',expectedVersion:mine.version,reason:'Tentativa indevida'}});
  expect(attempt.statusCode).toBe(404);
  expect((await app.inject({url:'/platform/partner/companies',headers:oh})).json<{data:unknown[]}>()).toMatchObject({data:[]});
 });
 let clientUnit:string;
 it('earns the monthly commission when the client pays, once, on Pix or by manual registration',async()=>{
  await withPlatformTransaction(db,master,async c=>{
   // Monthly invoice of the partner's client, as the billing worker would have generated.
   const invoice=randomUUID();
   await c.query("INSERT INTO invoices(id,tenant_id,store_id,period,charge_type,description,due_date,status) SELECT $1::uuid,s.tenant_id,s.id,date_trunc('month',now())::date,'SUBSCRIPTION','Mensalidade',now()::date,'ISSUED' FROM stores s JOIN companies c ON c.id=s.company_id WHERE c.partner_id=$2::uuid",[invoice,partnerId]);
   await c.query("INSERT INTO invoice_items(tenant_id,invoice_id,description,amount) SELECT tenant_id,$1::uuid,'Mensalidade',150.00 FROM invoices WHERE id=$1::uuid",[invoice]);
   clientUnit=invoice;
  });
  const invoice=clientUnit;
  const paid=await app.inject({method:'POST',url:`/platform/invoices/${invoice}/register-payment`,headers:{...headers,...key()},
   payload:{amount:'150.00',paidAt:new Date().toISOString(),method:'TRANSFER',reason:'Comprovante conferido'}});
  expect(paid.statusCode,paid.body).toBe(200);
  const statement=await app.inject({url:'/platform/partners/'+partnerId+'/statement',headers}).then(r=>r.json<{commissions:Array<{kind:string;baseCents:string;amountCents:string}>}>());
  const monthly=statement.commissions.filter(v=>v.kind==='MONTHLY');expect(monthly).toHaveLength(1);expect(monthly[0]).toMatchObject({baseCents:'15000',amountCents:'1500'});
  // Paying nothing more must not create a second monthly commission.
  await withPlatformTransaction(db,master,c=>c.query('SELECT rastreia.partner_commission_apply($1::uuid)',[invoice]));
  expect((await app.inject({url:'/platform/partners/'+partnerId+'/statement',headers}).then(r=>r.json<{commissions:Array<{kind:string}>}>())).commissions.filter(v=>v.kind==='MONTHLY')).toHaveLength(1);
 });
 it('settles pending commissions and rejects lists mixing other statuses or partners',async()=>{
  const before=await app.inject({url:'/platform/partners/'+partnerId+'/statement',headers}).then(r=>r.json<{commissions:Array<{id:string;kind:string;status:string;amountCents:string}>}>());
  const pending=before.commissions.filter(v=>v.status==='PENDING');expect(pending).toHaveLength(2);
  const settle=(commissionIds:string[],reason='Repasse do mês')=>app.inject({method:'POST',url:`/platform/partners/${partnerId}/settlements`,headers:{...headers,...key()},
   payload:{commissionIds,reference:'TED 123',reason,confirmationPassword:password}});
  const first=await settle([pending[0]!.id]);expect(first.statusCode,first.body).toBe(200);
  // Each repasse sums exactly the commissions it covers.
  expect(first.json<{totalCents:string}>()).toEqual({id:expect.any(String),totalCents:pending[0]!.amountCents,count:1});
  const otherStatement=await app.inject({url:'/platform/partners?search=outro',headers}).then(r=>r.json<{data:Array<{id:string}>}>().data[0]!);
  expect((await settle([pending[0]!.id])).statusCode).toBe(409);
  const foreign=await app.inject({method:'POST',url:`/platform/partners/${otherStatement.id}/settlements`,headers:{...headers,...key()},
   payload:{commissionIds:[pending[1]!.id],reference:'',reason:'Tentativa de repasse cruzado',confirmationPassword:password}});
  expect(foreign.statusCode).toBe(409);
  expect((await settle([pending[1]!.id])).statusCode).toBe(200);
  const after=await app.inject({url:'/platform/partner/commissions',headers:await partnerHeaders(partnerEmail)}).then(r=>r.json<{data:Array<{status:string}>;settlements:unknown[]}>());
  expect(after.data.every(v=>v.status==='PAID')).toBe(true);expect(after.settlements).toHaveLength(2);
 });
});
