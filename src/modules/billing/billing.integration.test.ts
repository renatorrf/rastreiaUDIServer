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
import { withTenantTransaction,type Database } from '../../database/pool.js';
import { createPlatformTokenPair,createTokenPair } from '../../modules/auth/token.service.js';
import { billingRoutes } from './billing.routes.js';
import { processBillingBatch } from './billing-worker.service.js';
import { maintainInvoicePix } from './billing-pix.service.js';
import { encryptPayload } from '../../shared/encrypted-payload.js';
import { btgActivationRoutes } from '../../integrations/btg/btg-activation.routes.js';
import { btgReceiverRoutes } from '../../integrations/btg/btg-receiver.routes.js';
import { btgRoutes } from '../../integrations/btg/btg.routes.js';

interface BankCharge{id:string;txId:string;displayText:string;amount:number;paid:{amount:number;endToEndId:string}|null}
describe('Platform billing: automatic issue and Pix charges in the receiver account',()=>{
 const pg=new PGlite({extensions:{citext}}),admin=randomUUID(),user=randomUUID(),tenant=randomUUID(),otherTenant=randomUUID(),company=randomUUID(),unit=randomUUID(),otherUnit=randomUUID();
 const password='test-master-password';let app:FastifyInstance,headers:Record<string,string>,managerHeaders:Record<string,string>,outsiderHeaders:Record<string,string>;
 const env=parseAppEnv({NODE_ENV:'test',DATABASE_URL:'postgresql://unused:unused@localhost/unused',JWT_ACCESS_SECRET:'a'.repeat(40),JWT_REFRESH_SECRET:'b'.repeat(40),TRACKING_TOKEN_PEPPER:'c'.repeat(40),
  BTG_ENCRYPTION_SECRET:'d'.repeat(40),BTG_ENABLED:'true',BTG_REDIRECT_URI:'https://api.example.test/integrations/btg/callback'});
 const query=async(sql:string,params:unknown[]=[])=>{const r=await pg.query(sql,params);return {...r,rowCount:Math.max(r.affectedRows??0,r.rows.length)};};
 const db={query,connect:async()=>({query,release:()=>{}})} as unknown as Database;
 const manager={userId:user,tenantId:tenant,storeIds:[unit],sessionId:randomUUID(),role:'TENANT_MANAGER' as const};
 const outsider={userId:randomUUID(),tenantId:otherTenant,storeIds:[otherUnit],sessionId:randomUUID(),role:'TENANT_MANAGER' as const};
 const master={userId:admin,sessionId:randomUUID(),role:'PLATFORM_ADMIN' as const};
 // Fake BTG on fixed hosts: each POST is one charge at the bank; a test marks a charge as paid.
 const bank:BankCharge[]=[];let tokenCalls=0;
 const fetcher=(async (url:URL,init?:RequestInit)=>{
  const target=url.toString(),method=init?.method??'GET';
  const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  if(target==='https://id.btgpactual.com/oauth2/token'){tokenCalls++;
   return json({access_token:'platform-token',refresh_token:'platform-refresh',token_type:'Bearer',expires_in:3600,scope:'openid empresas.btgpactual.com/pix-cash-in'});}
  if(target==='https://api.empresas.btgpactual.com/v1/companies/12345678000195/pix-cash-in/locations')return json({data:[{id:'loc1',taxId:'12.345.678/0001-95'}]});
  if(target.includes('/pix-cash-in/instant-collections')&&method==='POST'){
   const body=JSON.parse(init?.body as string) as {amount:{original:number};displayText:string};
   const charge:BankCharge={id:'chg-'+(bank.length+1),txId:'tx-'+(bank.length+1),displayText:body.displayText,amount:body.amount.original,paid:null};bank.push(charge);
   return json({id:charge.id,txId:charge.txId,status:'ACTIVE',pixKey:'chave-da-plataforma',taxId:'12345678000195',displayText:charge.displayText,
    amount:{value:charge.amount,allowCustomerChangeValue:false},emv:'00020126580014BR.GOV.BCB.PIX0136plataforma'.concat(String(bank.length).padStart(4,'0')),location:{id:'loc1'}});
  }
  if(target.includes('/pix-cash-in/instant-collections'))return json({data:bank.map(charge=>({id:charge.id,txId:charge.txId,status:charge.paid?'PAID':'ACTIVE',pixKey:'chave-da-plataforma',taxId:'12345678000195',
   amount:{value:charge.amount,allowCustomerChangeValue:false},location:{id:'loc1'},displayText:charge.displayText,
   ...(charge.paid?{paymentInfo:{endToEndId:charge.paid.endToEndId,paymentDate:new Date().toISOString(),paidAmount:charge.paid.amount}}:{})}))});
  return json({},500);
 }) as typeof fetch;
 const key=()=>({'Idempotency-Key':randomUUID()});
 const chargeOf=async(invoice:string)=>(await query('SELECT id,status,review_reason,provider_id,paid_amount_cents::text AS paid_amount_cents,amount_cents::text AS amount_cents FROM invoice_pix_charges WHERE invoice_id=$1 ORDER BY created_at DESC LIMIT 1',[invoice])).rows[0] as
  {id:string;status:string;review_reason:string|null;provider_id:string|null;paid_amount_cents:string|null;amount_cents:string|number};
 const invoices=async(status:string)=>(await query('SELECT id FROM invoices WHERE store_id=$1 AND status=$2 ORDER BY created_at',[unit,status])).rows.map(r=>r.id as string);
 beforeAll(async()=>{
  await pg.exec(`CREATE EXTENSION citext;CREATE SCHEMA rastreia;SET search_path=rastreia,public;CREATE ROLE rastreia_runtime;GRANT USAGE ON SCHEMA rastreia TO rastreia_runtime;
   CREATE FUNCTION current_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.user_id',true),'')::uuid$$;
   CREATE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.tenant_id',true),'')::uuid$$;
   CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at=now();RETURN NEW;END;$$;
   CREATE TABLE tenants(id uuid PRIMARY KEY,status text DEFAULT 'ACTIVE',name text DEFAULT 'Empresa teste');
   CREATE TABLE users(id uuid PRIMARY KEY,status text DEFAULT 'ACTIVE',password_hash text);
   CREATE TABLE tenant_users(id uuid DEFAULT gen_random_uuid(),tenant_id uuid,user_id uuid,role text,status text DEFAULT 'ACTIVE');
   CREATE TABLE companies(id uuid PRIMARY KEY,tenant_id uuid,name text DEFAULT 'Test company',status text DEFAULT 'ACTIVE',UNIQUE(id,tenant_id));
   CREATE TABLE stores(id uuid PRIMARY KEY,tenant_id uuid,company_id uuid,name text DEFAULT 'Loja teste',status text DEFAULT 'ACTIVE',UNIQUE(id,tenant_id));
   CREATE TABLE user_store_access(tenant_user_id uuid,user_id uuid,store_id uuid);
   CREATE FUNCTION store_in_scope(requested uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM stores WHERE id=requested AND tenant_id=current_tenant_id()) AND current_setting('app.store_ids',true)::jsonb ? requested::text$$;
   CREATE FUNCTION tenant_session_is_current(t uuid,u uuid,r text,ids uuid[]) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM tenant_users WHERE tenant_id=t AND user_id=u AND role=r AND status='ACTIVE')$$;
   CREATE TABLE deliveries(id uuid PRIMARY KEY,store_id uuid);CREATE TABLE delivery_offers(id uuid PRIMARY KEY,store_id uuid);
   CREATE TABLE shift_slots(id uuid PRIMARY KEY,store_id uuid);CREATE TABLE shift_templates(id uuid PRIMARY KEY,store_id uuid);
   CREATE TABLE shift_positions(id uuid PRIMARY KEY,slot_id uuid,status text);
   CREATE TABLE commerce_pix_payments(order_id uuid PRIMARY KEY,company_id uuid,status text,refund_required boolean DEFAULT false,paid_at timestamptz,created_at timestamptz DEFAULT now());
   GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA rastreia TO rastreia_runtime;`);
  for(const name of ['0023_platform_administration.sql'])
   await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/'+name,import.meta.url),'utf8')+'COMMIT;').catch(error=>{throw new Error(name+': '+(error as Error).message);});
  // 0030 defines it with more context than this suite needs.
  await pg.exec(`CREATE FUNCTION is_master() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$SELECT EXISTS(SELECT 1 FROM platform_admins WHERE id=nullif(current_setting('app.platform_admin_id',true),'')::uuid AND status='ACTIVE')$$`);
  for(const name of ['0024_platform_idempotency.sql','0031_unit_billing.sql','0049_company_service_settings.sql','0065_btg_authorization.sql','0066_btg_company_settings.sql','0071_btg_platform_activation.sql','0078_btg_application_edit.sql','0082_platform_billing_receiver.sql','0083_invoice_pix_charges.sql'])
   await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/'+name,import.meta.url),'utf8')+'COMMIT;').catch(error=>{throw new Error(name+': '+(error as Error).message);});
  // Partner commissions (0084) have their own suite; here the hook reached on manual payment is a no-op.
  await pg.exec(`CREATE FUNCTION rastreia.partner_commission_apply(p_invoice uuid) RETURNS void LANGUAGE sql AS $$SELECT 1$$`);
  const hashed=await argon2.hash(password);
  await query("INSERT INTO platform_admins(id,name,email,password_hash) VALUES($1,'Master teste','master@example.test',$2)",[admin,hashed]);
  await query('INSERT INTO tenants(id) VALUES($1),($2)',[tenant,otherTenant]);await query('INSERT INTO users(id,password_hash) VALUES($1,$2),($3,$2)',[user,hashed,outsider.userId]);
  await query("INSERT INTO tenant_users(tenant_id,user_id,role,status) VALUES($1,$2,'TENANT_MANAGER','ACTIVE'),($3,$4,'TENANT_MANAGER','ACTIVE')",[tenant,user,otherTenant,outsider.userId]);
  const otherCompany=randomUUID();
  await query('INSERT INTO companies(id,tenant_id) VALUES($1,$2),($3,$4)',[company,tenant,otherCompany,otherTenant]);
  await query('INSERT INTO stores(id,tenant_id,company_id) VALUES($1,$2,$3),($4,$5,$6)',[unit,tenant,company,otherUnit,otherTenant,otherCompany]);
  await query("INSERT INTO user_store_access(tenant_user_id,user_id,store_id) SELECT id,$2::uuid,$3::uuid FROM tenant_users WHERE tenant_id=$1::uuid AND user_id=$2::uuid AND role='TENANT_MANAGER' LIMIT 1",[tenant,user,unit]);
  await query("INSERT INTO btg_platform_applications(name,mode,client_id,secrets_encrypted,created_by) VALUES('Plataforma','production','platform-client',$1,$2),('Sandbox','sandbox','sandbox-client',$1,$2)",
   [encryptPayload({clientSecret:'platform-secret'},env.BTG_ENCRYPTION_SECRET),admin]);
  // Due on the 28th: the invoice must still be "issued", not overdue, whenever in the month this suite runs.
  await query(`INSERT INTO billing_profiles(tenant_id,store_id,legal_name,trade_name,tax_id_encrypted,financial_email,financial_contact,billing_address,plan_code,recurring_amount,due_day,starts_on,enabled)
   VALUES($1,$2,'Loja teste ME','Loja teste','enc','fin@example.test','Financeiro','{}','BASICO',150.00,28,date_trunc('month',now())::date,true)`,[tenant,unit]);
  app=Fastify();app.decorateRequest('auth');app.decorateRequest('platformAuth');
  app.setErrorHandler((err,_req,res)=>{const e=err as Error&{statusCode?:number};res.code(err instanceof ZodError?422:e.statusCode??500).send({message:e.message,code:(err as {code?:string}).code});});
  await app.register(cookie);await btgActivationRoutes(app,db,env);await btgReceiverRoutes(app,db,env);await btgRoutes(app,db,env,{fetcher});await billingRoutes(app,db,env);
  headers={authorization:`Bearer ${(await createPlatformTokenPair(env,master)).accessToken}`};
  managerHeaders={authorization:`Bearer ${(await createTokenPair(env,manager)).accessToken}`};outsiderHeaders={authorization:`Bearer ${(await createTokenPair(env,outsider)).accessToken}`};
 },30000);
 afterAll(async()=>{await app?.close();await pg.close();});

 it('keeps today behaviour without the receiving account: monthly draft, no charge',async()=>{
  expect(await processBillingBatch(db,unit,env)).toMatchObject({drafts:1,issued:0,charges:0});
  expect((await query('SELECT status FROM invoices WHERE store_id=$1',[unit])).rows).toEqual([{status:'DRAFT'}]);
  expect((await query('SELECT count(*)::int AS n FROM invoice_pix_charges')).rows[0]).toEqual({n:0});
 });
 it('configures the receiver only with the Master password and a production application',async()=>{
  const applications=(await query('SELECT id,mode FROM btg_platform_applications')).rows;
  const production=applications.find(v=>v.mode==='production')!.id as string,sandbox=applications.find(v=>v.mode==='sandbox')!.id as string;
  const body={applicationId:production,taxId:'12.345.678/0001-95',pixKey:'chave-da-plataforma',enabled:true,expectedVersion:0,reason:'Conta da plataforma',confirmationPassword:password};
  expect((await app.inject({method:'PUT',url:'/platform/btg/receiver',headers:{...headers,...key()},payload:{...body,confirmationPassword:'wrong'}})).statusCode).toBe(403);
  expect((await app.inject({method:'PUT',url:'/platform/btg/receiver',headers:{...managerHeaders,...key()},payload:body})).statusCode).toBe(403);
  const refused=await app.inject({method:'PUT',url:'/platform/btg/receiver',headers:{...headers,...key()},payload:{...body,applicationId:sandbox}});
  expect(refused.statusCode,refused.body).toBe(409);
  const ok=await app.inject({method:'PUT',url:'/platform/btg/receiver',headers:{...headers,...key()},payload:body});expect(ok.statusCode,ok.body).toBe(200);
  const view=await app.inject({url:'/platform/btg/receiver',headers});expect(view.json()).toMatchObject({status:'AWAITING_AUTHORIZATION',taxIdMasked:'***0195',pixKey:'chave-da-plataforma'});
  expect(view.body).not.toContain('platform-secret');expect(JSON.stringify((await query('SELECT * FROM btg_platform_receivers')).rows)).not.toContain('platform-secret');
  expect((await withTenantTransaction(db,manager,c=>c.query('SELECT * FROM btg_platform_receivers'))).rows).toHaveLength(0);
 });
 it('authorizes the platform account through the shared OAuth callback, once, without storing the raw token',async()=>{
  const started=await app.inject({method:'POST',url:'/platform/btg/receiver/authorization',headers,payload:{expectedVersion:1,reason:'Autorizar conta',confirmationPassword:password}});
  expect(started.statusCode,started.body).toBe(200);const url=new URL(started.json<{authorizationUrl:string}>().authorizationUrl);
  expect(url.origin).toBe('https://id.btgpactual.com');expect(url.searchParams.get('scope')).toBe('openid empresas.btgpactual.com/pix-cash-in');
  const state=url.searchParams.get('state')!,browser=started.cookies.find(c=>c.name==='__Secure-rastreia-btg')!.value;
  const callback=(query:Record<string,string>)=>app.inject({method:'GET',url:'/integrations/btg/callback',query,cookies:{'__Secure-rastreia-btg':browser}});
  const done=await callback({state,code:'code-1',iss:'https://id.btgpactual.com'});expect(done.statusCode,done.body).toBe(200);expect(done.body).toContain('conta recebedora da plataforma');
  expect(tokenCalls).toBe(1);
  expect((await callback({state,code:'code-1',iss:'https://id.btgpactual.com'})).statusCode).toBe(400);expect(tokenCalls).toBe(1);
  const view=await app.inject({url:'/platform/btg/receiver',headers});expect(view.json()).toMatchObject({status:'READY'});expect(view.body).not.toContain('platform-token');
  expect(JSON.stringify((await query('SELECT * FROM btg_platform_receivers')).rows)).not.toContain('platform-token');
 });
 it('issues automatically and creates the Pix charge once the receiver is ready',async()=>{
  const [draft]=await invoices('DRAFT');
  await query('DELETE FROM invoice_status_history WHERE invoice_id=$1',[draft]);await query('DELETE FROM invoice_items WHERE invoice_id=$1',[draft]);await query('DELETE FROM invoices WHERE id=$1',[draft]);
  expect(await processBillingBatch(db,unit,env)).toMatchObject({drafts:1,issued:1,charges:1});
  const [invoice]=await invoices('ISSUED');expect(await chargeOf(invoice)).toMatchObject({status:'CREATED',amount_cents:'15000'});
  await maintainInvoicePix(db,env,fetcher);
  const charge=await chargeOf(invoice);expect(charge).toMatchObject({status:'PENDING',provider_id:'chg-1'});expect(bank[0]!.displayText).toBe('Rastreia '+charge.id);
  // The QR reaches the tenant without bank identifiers, and nobody outside the unit reads the invoice.
  const listResponse=await app.inject({url:'/me/invoices',headers:managerHeaders});expect(listResponse.statusCode,listResponse.body).toBe(200);
  const listed=listResponse.json<{data:Array<{id:string;pixCharge:Record<string,unknown>|null}>}>().data.find(v=>v.id===invoice)!;
  expect(listed.pixCharge).toMatchObject({status:'PENDING',amountCents:15000});expect(JSON.stringify(listed.pixCharge)).not.toContain('providerId');
  const detail=(await app.inject({url:'/me/invoices/'+invoice,headers:managerHeaders})).json<{pixCharge:{qrDataUrl:string;copyPaste:string}}>();
  expect(detail.pixCharge.qrDataUrl).toMatch(/^data:image\/png;base64,/);expect(detail.pixCharge.copyPaste).toMatch(/^00020126/);
  expect((await app.inject({url:'/me/invoices/'+invoice,headers:outsiderHeaders})).statusCode).toBe(404);
  expect((await app.inject({url:'/me/invoices',headers:outsiderHeaders})).json<{data:unknown[]}>()).not.toHaveProperty('data.0');
 });
 it('never repeats the POST, adopts an uncertain charge and settles exactly once, releasing the block',async()=>{
  await query("INSERT INTO unit_financial_holds(tenant_id,store_id,scheduled_at,blocked_at,reason) VALUES($1,$2,now(),now(),'Teste') ON CONFLICT(store_id) DO UPDATE SET blocked_at=now(),released_at=NULL",[tenant,unit]);
  const [invoice]=await invoices('ISSUED');const {id} = await chargeOf(invoice);
  await query("UPDATE invoice_pix_charges SET status='REQUESTED',provider_id=NULL,failure_reason='CREATE_ERROR',next_check_at=now() WHERE id=$1",[id]);
  await maintainInvoicePix(db,env,fetcher);expect(bank).toHaveLength(1);
  expect(await chargeOf(invoice)).toMatchObject({status:'PENDING',provider_id:'chg-1'});
  await query('UPDATE invoice_pix_charges SET next_check_at=now() WHERE id=$1',[id]);
  bank[0]!.paid={amount:150,endToEndId:'E12345678901234567890'};
  await query('UPDATE invoice_pix_charges SET next_check_at=now() WHERE id=$1',[id]);await maintainInvoicePix(db,env,fetcher);
  await query('UPDATE invoice_pix_charges SET next_check_at=now() WHERE id=$1',[id]);await maintainInvoicePix(db,env,fetcher);
  expect(await chargeOf(invoice)).toMatchObject({status:'PAID',paid_amount_cents:'15000'});
  expect(await invoices('PAID')).toEqual([invoice]);
  expect((await query("SELECT source,amount::text AS amount,external_id,actor_platform_admin_id FROM invoice_payments WHERE provider='BTG'")).rows)
   .toEqual([{source:'PIX',amount:'150.00',external_id:'E12345678901234567890',actor_platform_admin_id:null}]);
  expect((await query('SELECT released_at IS NOT NULL AS released FROM unit_financial_holds WHERE store_id=$1',[unit])).rows[0]).toEqual({released:true});
  const after=(await app.inject({url:'/me/invoices',headers:managerHeaders})).json<{data:Array<{id:string;pixCharge:{status:string}|null}>}>().data.find(v=>v.id===invoice)!;
  expect(after.pixCharge!.status).toBe('PAID');
 });
 const manualInvoice=async(description:string)=>{
  const id=randomUUID();
  await query("INSERT INTO invoices(id,tenant_id,store_id,period,charge_type,description,due_date,status) VALUES($1,$2,$3,date_trunc('month',now())::date,$4,$5,now()::date,'ISSUED')",[id,tenant,unit,description,description]);
  await query("INSERT INTO invoice_items(tenant_id,invoice_id,description,amount) VALUES($1,$2,$3,80.00)",[tenant,id,description]);return id;
 };
 it('keeps a payment with a different amount in review instead of settling',async()=>{
  const invoice=await manualInvoice('AVULSO1');
  expect(await processBillingBatch(db,unit,env)).toMatchObject({charges:1});await maintainInvoicePix(db,env,fetcher);
  const charge=await chargeOf(invoice);expect(charge).toMatchObject({status:'PENDING',provider_id:'chg-2'});expect(bank).toHaveLength(2);
  bank[1]!.paid={amount:70,endToEndId:'E09876543210987654321'};
  await query('UPDATE invoice_pix_charges SET next_check_at=now() WHERE id=$1',[charge.id]);await maintainInvoicePix(db,env,fetcher);
  expect(await chargeOf(invoice)).toMatchObject({status:'REVIEW_REQUIRED',review_reason:'AMOUNT_MISMATCH',paid_amount_cents:'7000'});
  expect(await invoices('PAID')).toHaveLength(1);
  // A blocked charge is only abandoned by the Master, with a reason; then a new one is generated.
  const retry=()=>app.inject({method:'POST',url:`/platform/invoices/${invoice}/pix-charge/retry`,headers:{...headers,...key()},payload:{reason:'Conferido no banco'}});
  const retried=await retry();expect(retried.statusCode,retried.body).toBe(200);expect(retried.json()).toEqual({abandoned:1});
  expect(await processBillingBatch(db,unit,env)).toMatchObject({charges:1});
 });
 it('retires the open code on a manual payment and flags a late Pix instead of crediting twice',async()=>{
  const invoice=await manualInvoice('AVULSO2');
  expect(await processBillingBatch(db,unit,env)).toMatchObject({charges:1});await maintainInvoicePix(db,env,fetcher);
  const charge=await chargeOf(invoice);expect(charge.status).toBe('PENDING');
  const paid=await app.inject({method:'POST',url:`/platform/invoices/${invoice}/register-payment`,headers:{...headers,...key()},
   payload:{amount:'80.00',paidAt:new Date().toISOString(),method:'TRANSFER',reason:'Comprovante conferido'}});
  expect(paid.statusCode,paid.body).toBe(200);
  expect(await chargeOf(invoice)).toMatchObject({status:'CANCELLED'});
  bank[bank.length-1]!.paid={amount:80,endToEndId:'E55555555555555555555'};
  await query('UPDATE invoice_pix_charges SET next_check_at=now() WHERE id=$1',[charge.id]);await maintainInvoicePix(db,env,fetcher);
  expect(await chargeOf(invoice)).toMatchObject({status:'REVIEW_REQUIRED',review_reason:'PAID_AFTER_CLOSED'});
  expect((await query('SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id=$1',[invoice])).rows[0]).toEqual({n:1});
  const detail=(await app.inject({url:'/platform/invoices/'+invoice,headers})).json<{pixCharge:{reviewReason:string;providerId:string}}>();
  expect(detail.pixCharge).toMatchObject({reviewReason:'PAID_AFTER_CLOSED',providerId:'chg-'+bank.length});
 });
 it('keeps the draft when the unit has automatic emission off, even with the receiver ready',async()=>{
  await query(`INSERT INTO billing_profiles(tenant_id,store_id,legal_name,trade_name,tax_id_encrypted,financial_email,financial_contact,billing_address,plan_code,recurring_amount,due_day,starts_on,enabled,auto_issue)
   VALUES($1,$2,'Outra ME','Outra','enc','fin@example.test','Financeiro','{}','BASICO',90.00,28,date_trunc('month',now())::date,true,false)`,[otherTenant,otherUnit]);
  expect(await processBillingBatch(db,otherUnit,env)).toMatchObject({drafts:1,issued:0,charges:0});
  expect((await query('SELECT status FROM invoices WHERE store_id=$1',[otherUnit])).rows).toEqual([{status:'DRAFT'}]);
  expect((await query('SELECT count(*)::int AS n FROM invoice_pix_charges c JOIN invoices i ON i.id=c.invoice_id WHERE i.store_id=$1',[otherUnit])).rows[0]).toEqual({n:0});
 });
 it('renews an expired charge with a new code instead of showing a dead one',async()=>{
  const invoice=await manualInvoice('AVULSO3');
  expect(await processBillingBatch(db,unit,env)).toMatchObject({charges:1});await maintainInvoicePix(db,env,fetcher);
  const first=await chargeOf(invoice);const before=bank.length;expect(first.status).toBe('PENDING');
  await query("UPDATE invoice_pix_charges SET expires_at=now()-interval '1 minute',next_check_at=now() WHERE id=$1",[first.id]);
  await maintainInvoicePix(db,env,fetcher);expect((await chargeOf(invoice)).id===first.id?(await query('SELECT status FROM invoice_pix_charges WHERE id=$1',[first.id])).rows[0]:null).toEqual({status:'EXPIRED'});
  expect(await processBillingBatch(db,unit,env)).toMatchObject({charges:1});await maintainInvoicePix(db,env,fetcher);
  const second=await chargeOf(invoice);expect(second.id).not.toBe(first.id);expect(second).toMatchObject({status:'PENDING'});expect(bank.length).toBe(before+1);
 });
});
