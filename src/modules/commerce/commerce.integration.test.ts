import { randomUUID } from 'node:crypto';
import { retentionSql,specificBuyersSql } from './retention.routes.js';
import {contactQuery,phoneReportSql,queuePhoneOffers} from './retention-contacts.routes.js';
import {claimRetentionNotice} from '../communications/retention-whatsapp.js';
import { financeReport,seedFinanceCategories,createFinanceEntry,settleFinanceEntry,reverseFinanceSettlement,cancelFinanceEntry,initializeFinanceCost,today } from './finance.service.js';
import { financeEntry,financePeriod,financeCategory } from './finance.schemas.js';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import type { Database } from '../../database/pool.js';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../config/env.js';
import { createLiveVideoService,maintainLiveVideo } from './live-video.service.js';
import type { AuthContext, PlatformAuthContext } from '../auth/auth.types.js';
import { withIdempotency } from '../../shared/idempotency.js';
import { cancelSubscription, createPlanVersion, saveCategory, saveProduct, subscribeStore, subscriptionSelect } from './commerce.service.js';
import { planSchema, productSchema, subscriptionSchema } from './commerce.schemas.js';
import { adjustInventory, saveVariant, saveStorefront, variantSelect } from './inventory.service.js';
import { adjustmentSchema } from './inventory.schemas.js';
import { cartRoutes,cartTokenHash } from './cart.routes.js';
import { requestHash } from '../../shared/idempotency.js';
import { applyImport,previewImport,loadImport,importOptionsSchema,type ImportOptions } from './catalog-import.service.js';
import { saveLive,startLive,highlightLive,endLive,liveEntitlement,expireLiveStore,liveDetail } from './live.service.js';
import { fulfillCommerceOrder } from './order-fulfillment.service.js';
import type { createDeliveryInTransaction } from '../deliveries/delivery.service.js';

describe('commerce catalog and live contracts with PGlite PostgreSQL RLS',()=>{
  const pg=new PGlite();
  const tenant=randomUUID(),otherTenant=randomUUID(),store=randomUUID(),otherStore=randomUUID(),sibling=randomUUID();
  const manager=randomUUID(),courier=randomUUID(),operator=randomUUID(),masterId=randomUUID();
  const auth:AuthContext={tenantId:tenant,userId:manager,role:'TENANT_MANAGER',storeIds:[store],sessionId:randomUUID()};
  const master:PlatformAuthContext={userId:masterId,role:'PLATFORM_ADMIN',sessionId:randomUUID()};
  const client={query:async(sql:string,values?:unknown[])=>{
    const result=await pg.query(sql,values);return {...result,rowCount:Math.max(result.affectedRows ?? 0,result.rows.length)};
  }} as unknown as PoolClient;
  const product={name:'Café especial',sku:'CAFE',description:'250 g',categoryId:null,priceCents:2500,costCents:1000,active:true};
  const plan={code:'LIVE4',name:'Live 4',monthlyPriceCents:149000,monthlyLiveLimit:4,maxDurationMinutes:120,
    maxConcurrentViewers:200,expectedVersion:0,reason:'Pacote de teste isolado'};
  async function context<T>(kind:'master'|'manager'|'courier'|'operator',run:()=>Promise<T>,commit=false) {
    await pg.exec('BEGIN;SET LOCAL ROLE rastreia_runtime');
    try {
      await pg.query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true),set_config('app.platform_admin_id',$3,true)",
        [kind==='master'?'':kind==='courier'?courier:kind==='operator'?operator:manager,kind==='master'?'':tenant,kind==='master'?masterId:'']);
      const result=await run();await pg.exec(commit?'COMMIT':'ROLLBACK');return result;
    }catch(error){await pg.exec('ROLLBACK');throw error;}
  }
  beforeAll(async()=>{
    await pg.exec(`CREATE SCHEMA rastreia;SET search_path=rastreia,public;CREATE ROLE rastreia_runtime;
      GRANT USAGE ON SCHEMA rastreia TO rastreia_runtime;
      CREATE FUNCTION current_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.user_id',true),'')::uuid$$;
      CREATE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('app.tenant_id',true),'')::uuid$$;
      CREATE TABLE platform_admins(id uuid PRIMARY KEY);
      CREATE TABLE btg_platform_applications(id uuid PRIMARY KEY);
      CREATE FUNCTION is_master() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$SELECT EXISTS(SELECT 1 FROM platform_admins WHERE id=nullif(current_setting('app.platform_admin_id',true),'')::uuid)$$;
      CREATE TABLE tenants(id uuid PRIMARY KEY,status text DEFAULT 'ACTIVE',timezone text DEFAULT 'America/Sao_Paulo');
      CREATE TABLE companies(id uuid PRIMARY KEY,tenant_id uuid,status text DEFAULT 'ACTIVE');
      CREATE TABLE stores(id uuid PRIMARY KEY,tenant_id uuid,company_id uuid,name text DEFAULT 'Loja teste',status text DEFAULT 'ACTIVE',
        opening_time time,closing_time time,operating_weekdays integer[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6],UNIQUE(id,tenant_id));
      CREATE TABLE deliveries(id uuid PRIMARY KEY,tenant_id uuid,store_id uuid,status text,customer_profile_id uuid,origin text DEFAULT 'MANUAL',
        recipient_name text,recipient_phone text,recipient_whatsapp text,created_at timestamptz DEFAULT now());
      GRANT SELECT ON deliveries TO rastreia_runtime;
      CREATE TABLE users(id uuid PRIMARY KEY,name text DEFAULT 'Gestor teste',status text DEFAULT 'ACTIVE',must_change_password boolean DEFAULT false,customer_login_phone text);
      CREATE TABLE customer_profiles(id uuid PRIMARY KEY,user_id uuid,tenant_id uuid,first_name text,last_name text,whatsapp_normalized text,status text DEFAULT 'ACTIVE',updated_at timestamptz DEFAULT now(),address_line text,address_number text,complement text,neighborhood text,city text,state text,postal_code text,latitude float8,longitude float8);
      CREATE TABLE tenant_users(tenant_id uuid,user_id uuid,role text,status text DEFAULT 'ACTIVE',updated_at timestamptz DEFAULT now());
      CREATE TABLE store_access(user_id uuid,store_id uuid);
      CREATE FUNCTION has_store_access(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT EXISTS(SELECT 1 FROM store_access WHERE user_id=$1 AND store_id=$2)$$;
      CREATE TABLE audit_logs(tenant_id uuid,actor_user_id uuid,action text,entity_type text,entity_id uuid,before_data jsonb,after_data jsonb,ip inet);
      CREATE TABLE platform_audit_logs(actor_platform_admin_id uuid,action text,entity_type text,entity_id uuid,target_tenant_id uuid,before_data jsonb,after_data jsonb,reason text);
      CREATE TABLE idempotency_keys(tenant_id uuid,idempotency_key text,operation text,actor_user_id uuid,request_hash text,response_status integer,response_body jsonb,UNIQUE(tenant_id,idempotency_key,operation));
      GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA rastreia TO rastreia_runtime;`);
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0053_commerce_catalog_live_plans.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0054_commerce_inventory_storefront.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0055_commerce_media_imports.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0056_commerce_guest_carts.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0057_commerce_production_products.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0059_business_activity_preparation_notes.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0060_commerce_checkout_orders.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0061_commerce_live_sessions.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0062_commerce_live_video.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0063_commerce_finance.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0064_commerce_store_identity.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0067_commerce_pix_checkout.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0068_commerce_store_approval.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0073_product_addons.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0074_addon_categories.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0075_retention_rules.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0076_retention_offers.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0077_retention_phone_contacts.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0080_commerce_paid_first.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0081_commerce_card_online.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0086_commerce_order_notes.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0087_checkout_legacy_signature.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.exec('BEGIN;'+await readFile(new URL('../../../migrations/0088_product_addon_groups.sql',import.meta.url),'utf8')+'COMMIT');
    await pg.query('INSERT INTO platform_admins VALUES($1)',[masterId]);
    await pg.query('INSERT INTO tenants(id) VALUES($1),($2)',[tenant,otherTenant]);
    const company=randomUUID();await pg.query('INSERT INTO companies(id,tenant_id) VALUES($1,$2)',[company,tenant]);
    await pg.query('INSERT INTO stores(id,tenant_id,company_id) VALUES($1,$4,$6),($2,$5,$6),($3,$4,$6)',[store,otherStore,sibling,tenant,otherTenant,company]);
    await pg.query('INSERT INTO users(id) VALUES($1),($2),($3)',[manager,courier,operator]);
    await pg.query("INSERT INTO tenant_users(tenant_id,user_id,role) VALUES($1,$2,'TENANT_MANAGER'),($1,$3,'COURIER'),($1,$4,'STORE_OPERATOR')",[tenant,manager,courier,operator]);
    await pg.query('INSERT INTO store_access VALUES($1,$4),($2,$4),($3,$4)',[manager,courier,operator,store]);
  },30000);
  afterAll(()=>pg.close());
  it('finance validates dates, integer cents and category directions',()=>{
    expect(financePeriod.safeParse({from:'2026-02-30',to:'2026-03-01'}).success).toBe(false);
    expect(financePeriod.safeParse({from:'2025-01-01',to:'2026-12-31'}).success).toBe(false);
    expect(financeCategory.safeParse({name:'Aluguel',direction:'IN',dreGroup:'FIXED'}).success).toBe(false);
    expect(financeEntry.safeParse({categoryId:randomUUID(),description:'Despesa teste',amountCents:10.1,competenceDate:today(),dueDate:today()}).success).toBe(false);
  });
  it('retention separates registered buyers from recognized revenue and ranks bought units',()=>context('manager',async()=>{
    const {checkout}=await checkoutFixture();const order=await checkout();
    const report=async(s=store,preview=false)=>(await pg.query(retentionSql,[s,30,2,preview,0])).rows[0];
    expect(await report()).toMatchObject({registered:1,buyers:0,revenue:0});
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    expect(await report()).toMatchObject({buyers:1,revenue:order.subtotalCents,rows:[{orders:1,cadence:null,lastOrderAt:expect.any(String),lastRevenue:order.subtotalCents,activeOffer:false,favorites:[{units:2}]}]});
    expect(await report(store,true)).toMatchObject({candidates:0,rows:[]});
    expect((await pg.query(specificBuyersSql,[store,30,2,false,0,[manager]])).rows[0]).toMatchObject({total:1,rows:[{uid:manager}]});
    expect((await pg.query(specificBuyersSql,[sibling,30,2,false,0,[manager]])).rows[0]).toMatchObject({total:0,rows:[]});
    expect(await report(sibling)).toMatchObject({buyers:0,rows:[]});
  }));
  it('redeems only one favorite unit, preserves freight and replays without a second discount',()=>context('manager',async()=>{
    const f=await approvalFixture(),o=await f.submit(),id=randomUUID();
    await pg.query("INSERT INTO retention_offers(id,store_id,user_id,approved_by,product_id,product_name,store_name,slug,first_name,percent,expires_at,dispatch) VALUES($1,$2,$3,$3,$4,'Café','Loja','loja-carrinho','Cliente',10,now()+interval '1 day','APP')",[id,store,manager,f.v.productId]);
    for(let i=0;i<2;i++)expect((await pg.query<{data:TestOrder&{totalCents:number}}>('SELECT retention_apply($1,$2,250) data',[id,o.id])).rows[0]?.data).toMatchObject({subtotalCents:4750,totalCents:5500});
  }));
  it('rejects a discount different from the one-unit quote',()=>context('manager',async()=>{
    const f=await approvalFixture(),o=await f.submit(),id=randomUUID();
    await pg.query("INSERT INTO retention_offers(id,store_id,user_id,approved_by,product_id,product_name,store_name,slug,first_name,percent,expires_at,dispatch) VALUES($1,$2,$3,$3,$4,'Café','Loja','loja-carrinho','Cliente',10,now()+interval '1 day','APP')",[id,store,manager,f.v.productId]);
    await expect(pg.query('SELECT retention_apply($1,$2,500)',[id,o.id])).rejects.toThrow('Review offer');
  }));
  it('rejects WhatsApp opt-in after a number-wide unsubscribe',()=>context('manager',async()=>{
    await privileged("INSERT INTO retention_whatsapp_stops VALUES('5534999999999',now())");
    await expect(pg.query("INSERT INTO retention_preferences VALUES($1,$2,'5534999999999',true,now())",[store,manager])).rejects.toThrow('Number opted out');
  }));
  it('counts distinct numbers per store without merging people or treating imported proxy numbers as contacts',()=>context('manager',async()=>{
    for(const [phone,origin,unit,status,days] of [
      ['+55 (34) 99999-8888','MANUAL',store,'DELIVERED',5],['34999998888','MANUAL',store,'DELIVERED',1],
      ['34999998888','MANUAL',store,'CANCELLED',2],['34999997777','IFOOD',store,'DELIVERED',1],
      ['12345','MANUAL',store,'DELIVERED',1],['34999998888','MANUAL',sibling,'DELIVERED',1]]){
      await privileged("INSERT INTO deliveries(id,tenant_id,store_id,recipient_name,recipient_phone,status,origin,created_at) VALUES($1,$2,$3,'Contato',$4,$5,$6,now()-make_interval(days=>$7))",[randomUUID(),tenant,unit,phone,status,origin,days]);
    }
    const contacts=async()=>(await pg.query(contactQuery,[store])).rows;
    expect(await contacts()).toMatchObject([{phone:'5534999998888',orders:2,days:1,cadence:4,registered:false,revenue:null,permitted:false,blocked:false}]);
    await pg.query("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,'5534999998888',true,'Protocolo 42',$2)",[store,manager]);
    expect(await contacts()).toMatchObject([{permitted:true}]);
    await pg.query("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,'5534999998888',false,'Revogação 43',$2)",[store,manager]);
    expect(await contacts()).toMatchObject([{permitted:false}]);
  }));
  it('paginates phone contacts, queues a reviewed batch atomically and reports the real dispatch state',()=>context('manager',async()=>{
    const {v}=await cartFixture();
    await privileged(`INSERT INTO deliveries(id,tenant_id,store_id,status,recipient_name,recipient_phone,created_at)
      SELECT gen_random_uuid(),$1,$2,'DELIVERED','Cliente','3499999'||lpad(n::text,4,'0'),now()-interval '5 days' FROM generate_series(1,21) AS n`,[tenant,store]);
    type Row={id:string;phone:string;last_offer:{percent:number;dispatch:string;productName:string}|null};
    const page=async(offset:number,filter='all')=>(await pg.query<{entries:Row[];total:number}>(phoneReportSql,[store,offset,filter,30,2])).rows[0]!;
    const oldest='5534999990021';
    await privileged("UPDATE deliveries SET created_at=now()-interval '60 days' WHERE store_id=$1 AND retention_phone(recipient_phone)=$2",[store,oldest]);
    await privileged("INSERT INTO deliveries(id,tenant_id,store_id,status,recipient_phone,created_at) VALUES($1,$2,$3,'DELIVERED',$4,now()-interval '80 days')",[randomUUID(),tenant,store,oldest]);
    for(const filter of ['repeat','suggested'])expect(await page(0,filter)).toMatchObject({total:1,entries:[{phone:oldest,orders:2,last_order_at:expect.any(String),last_source:'MANUAL',last_revenue:null}]});
    expect((await page(0,'first')).total).toBe(20);
    const first=await page(0),second=await page(20);expect(first.entries).toHaveLength(20);expect(second.entries).toHaveLength(1);
    expect(first.entries[0]?.phone).toBe(oldest);
    expect(new Set([...first.entries,...second.entries].map(x=>x.id)).size).toBe(21);
    const contacts=[first.entries[0]!,second.entries[0]!];const key=(unit:string,phone:string)=>requestHash([unit,phone]);
    const body={kind:'offer' as const,productId:v.productId,validDays:7,percent:100,inactiveDays:1,minOrders:1,recipients:contacts.map(x=>({id:x.id,key:key(store,x.phone)}))};
    const grant=(phone:string)=>pg.query("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,$2,true,'Atendimento 42',$3)",[store,phone,manager]);
    const enqueue=()=>queuePhoneOffers(client,store,manager,true,key,body);
    await grant(contacts[0]!.phone);await expect(enqueue()).rejects.toThrow('não está elegível');expect((await page(0)).entries[0]?.last_offer).toBeNull();
    await grant(contacts[1]!.phone);
    await expect(queuePhoneOffers(client,store,manager,false,key,body)).rejects.toThrow('desativado');
    await expect(queuePhoneOffers(client,store,manager,true,key,{...body,recipients:[body.recipients[0]!,body.recipients[0]!]})).rejects.toThrow('apenas uma vez');
    expect(await enqueue()).toEqual({queued:2});await expect(enqueue()).rejects.toThrow('oferta vigente');
    expect((await page(20)).entries[0]?.last_offer).toMatchObject({dispatch:'QUEUED',percent:100});
    await privileged("UPDATE retention_offers SET dispatch='ACCEPTED' WHERE source_delivery_id=$1",[contacts[0]!.id]);
    expect((await page(0)).entries[0]?.last_offer).toMatchObject({dispatch:'ACCEPTED',percent:100,productName:product.name});
  }));
  it('manual review accepts first-time guests outside suggestions but never overwrites opt-outs or duplicates a live offer',()=>context('manager',async()=>{
    const {v}=await cartFixture(),key=(unit:string,phone:string)=>requestHash([unit,phone]);
    const people=['5534999996701','5534999996702','5534999996703'].map(phone=>({id:randomUUID(),phone,key:key(store,phone)}));
    for(const x of people)await privileged("INSERT INTO deliveries(id,tenant_id,store_id,status,recipient_phone) VALUES($1,$2,$3,'DELIVERED',$4)",[x.id,tenant,store,x.phone]);
    const run=(recipients:typeof people)=>queuePhoneOffers(client,store,manager,true,key,{kind:'offer',selection:'MANAGER_CONFIRMED_OPT_IN',productId:v.productId,validDays:7,percent:10,inactiveDays:60,minOrders:5,recipients});
    await pg.query("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,$2,false,'Solicitação do cliente',$3)",[store,people[1]!.phone,manager]);
    await privileged("INSERT INTO retention_whatsapp_stops(phone_key) VALUES($1)",[people[2]!.phone]);
    for(const blocked of people.slice(1))await expect(run([people[0]!,blocked])).rejects.toThrow('não está elegível');
    expect((await pg.query('SELECT id FROM retention_phone_consents WHERE whatsapp=$1',[people[0]!.phone])).rows).toHaveLength(0);
    expect(await run([people[0]!])).toEqual({queued:1});await expect(run([people[0]!])).rejects.toThrow('oferta vigente');
    await pg.exec('RESET ROLE');expect(await claimRetentionNotice(client)).toMatchObject({whatsapp:people[0]!.phone});
  }));
  it('counts a fulfilled catalog order just once even with a linked delivery',()=>context('manager',async()=>{
    const f=await checkoutFixture(),order=await f.checkout(),id=randomUUID();
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    await privileged("INSERT INTO deliveries(id,tenant_id,store_id,status,recipient_phone) VALUES($1,$2,$3,'DELIVERED','34999999999')",[id,tenant,store]);
    await privileged('UPDATE commerce_orders SET delivery_id=$2 WHERE id=$1',[order.id,id]);
    expect((await pg.query(contactQuery,[store])).rows).toMatchObject([{orders:1,registered:true,catalog_buyer:manager,last_source:'CATALOG',last_revenue:order.subtotalCents,revenue:order.subtotalCents}]);
  }));
  for(const mode of ['valid','revoked','blocked','changed'] as const){
    it('rechecks guest consent and recipient before dispatch: '+mode,()=>context('manager',async()=>{
      const {v}=await cartFixture(),delivery=randomUUID(),id=randomUUID(),phone='5534999998888';
      await privileged("INSERT INTO deliveries(id,tenant_id,store_id,status,recipient_phone) VALUES($1,$2,$3,'DELIVERED',$4)",[delivery,tenant,store,phone]);
      const consent=(await pg.query<{id:string}>("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,$2,true,'Ticket 42',$3) RETURNING id",[store,phone,manager])).rows[0]!.id;
      await pg.query(`INSERT INTO retention_offers(id,store_id,approved_by,product_id,product_name,store_name,slug,first_name,percent,expires_at,dispatch,phone_consent_id,source_delivery_id)
        VALUES($1,$2,$3,$4,'Café','Loja','loja-carrinho','Ana',10,now()+interval '1 day','QUEUED',$5,$6)`,[id,store,manager,v.productId,consent,delivery]);
      if(mode==='revoked')await pg.query("INSERT INTO retention_phone_consents(store_id,whatsapp,enabled,proof_ref,actor_id) VALUES($1,$2,false,'Ticket 43',$3)",[store,phone,manager]);
      if(mode==='blocked')await privileged('INSERT INTO retention_whatsapp_stops(phone_key) VALUES($1)',[phone]);
      if(mode==='changed')await privileged("UPDATE deliveries SET recipient_phone='34999997777' WHERE id=$1",[delivery]);
      await pg.exec('RESET ROLE');const notice=await claimRetentionNotice(client);expect(await claimRetentionNotice(client)).toBeUndefined();
      if(mode!=='valid'){expect(notice).toBeUndefined();expect((await pg.query('SELECT dispatch FROM retention_offers WHERE id=$1',[id])).rows[0]).toMatchObject({dispatch:'SKIPPED'});return;}
      expect(notice).toMatchObject({id,whatsapp:phone});
      await pg.query("INSERT INTO customer_profiles(id,user_id,tenant_id,first_name,last_name,whatsapp_normalized) VALUES($1,$2,$3,'Ana','Teste',$4)",[randomUUID(),manager,tenant,phone.slice(2)]);
      await pg.query('SELECT retention_claim_phone_offer($1)',[id]);expect((await pg.query('SELECT user_id FROM retention_offers WHERE id=$1',[id])).rows[0]).toMatchObject({user_id:null});
      await pg.query('UPDATE users SET customer_login_phone=$2 WHERE id=$1',[manager,phone.slice(2)]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
      await pg.query('SELECT retention_claim_phone_offer($1)',[id]);expect((await pg.query('SELECT user_id FROM retention_offers WHERE id=$1',[id])).rows[0]).toMatchObject({user_id:manager});
    }));
  }
  it('finance freezes weighted cost on confirmation and recognizes only completed sales',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();
    await initializeFinanceCost(client,auth,store,v.id,{expectedVersion:2,unitCostCents:1000,reason:'Custo inicial conferido'});
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:3,delta:10,kind:'ENTRY',reason:'Nova compra conferida',unitCostCents:2000});
    expect(Number((await pg.query<{average_cost_cents:string}>('SELECT average_cost_cents FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]!.average_cost_cents)).toBe(1500);
    const order=await checkout();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    expect((await financeReport(client,store,today(),today())).orders).toBe(0);
    const balance=(await pg.query<{version:number}>('SELECT version FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]!;
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:balance.version,delta:2,kind:'ENTRY',reason:'Compra posterior',unitCostCents:3000});
    await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    const report=await financeReport(client,store,today(),today());expect(report.orders).toBe(1);expect(report.unknownCostItems).toBe(0);expect(report.knownCostCents).toBe(3000);
    expect(report.cash.incomingCents).toBe(0);expect(report.outstanding.receivableCents).toBe(5000);
    expect((await pg.query('SELECT id FROM commerce_finance_entries WHERE order_id=$1',[order.id])).rows).toHaveLength(1);
    expect(JSON.stringify((await pg.query('SELECT commerce_order_read($1) AS data',[order.id])).rows)).not.toContain('financial_unit_cost');
  }));
  it('finance returns cancelled stock at its frozen cost and never recognizes cancelled revenue',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();await initializeFinanceCost(client,auth,store,v.id,{expectedVersion:2,unitCostCents:1000,reason:'Custo inicial conferido'});
    const order=await checkout();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    const b=(await pg.query<{version:number}>('SELECT version FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]!;
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:b.version,delta:2,kind:'ENTRY',reason:'Compra nova conferida',unitCostCents:2000});
    await pg.query("SELECT commerce_order_transition($1,$2,2,'CANCELLED','Cliente desistiu')",[order.id,store]);
    const result=(await pg.query<{average_cost_cents:string;on_hand:number}>('SELECT average_cost_cents,on_hand FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]!;
    expect(result.on_hand).toBe(12);expect(Number(result.average_cost_cents)).toBeCloseTo(1166.666667,5);expect((await financeReport(client,store,today(),today())).orders).toBe(0);
  }));
  it('finance flags missing historical inventory costs instead of inventing profit',()=>context('manager',async()=>{
    const {checkout}=await checkoutFixture();const order=await checkout();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    const report=await financeReport(client,store,today(),today());expect(report.unknownCostItems).toBe(1);expect(report.dre.find(l=>l.code==='NET_PROFIT')?.amountCents).toBeNull();expect(report.inventory.unknownVariants).toBe(1);
  }));
  it('finance freezes made-to-order estimated cost and excludes production from stock projections',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture(true);await pg.query("UPDATE commerce_products SET stock_mode='MADE_TO_ORDER',cost_cents=750 WHERE id=$1",[v.productId]);
    const order=await checkout();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    await pg.query('UPDATE commerce_products SET cost_cents=900 WHERE id=$1',[v.productId]);await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    const report=await financeReport(client,store,today(),today());expect(report.knownCostCents).toBe(1500);expect(report.inventory.units).toBe(0);expect(report.inventory.potentialRevenueCents).toBe(0);
  }));
  it('finance charges inventory losses once and prevents current-cost overrides',()=>context('manager',async()=>{
    const v=await stockFixture();await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:1,delta:10,kind:'ENTRY',reason:'Compra conferida',unitCostCents:1000});
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:2,delta:-2,kind:'LOSS',reason:'Dano no transporte'});
    const report=await financeReport(client,store,today(),today());expect(report.dre.find(l=>l.code==='STOCK_LOSS')?.amountCents).toBe(-2000);expect(report.inventory.knownCostCents).toBe(8000);
    await expect(initializeFinanceCost(client,auth,store,v.id,{expectedVersion:3,unitCostCents:1,reason:'Tentativa de sobrescrita'})).rejects.toMatchObject({statusCode:409});
  }));
  it('finance records imported opening inventory without fictitious DRE profit',()=>context('manager',async()=>{
    const id=await importFixture(),preview=await previewImport(client,store,id,importOptions);await applyImport(client,auth,store,id,preview.previewToken!,'Saldo de abertura');
    const report=await financeReport(client,store,today(),today());expect(report.dre.find(l=>l.code==='STOCK_GAIN')?.amountCents).toBe(0);expect(report.inventory.unknownVariants).toBeGreaterThan(0);expect(report.orders).toBe(0);
  }));
  it('finance keeps a settlement reversal in its actual month and rejects stale duplicate payments',()=>context('manager',async()=>{
    await seedFinanceCategories(client,auth,store);const category=(await pg.query<{id:string}>("SELECT id FROM commerce_finance_categories WHERE store_id=$1 AND name='Aluguel'",[store])).rows[0]!;
    const entry=await createFinanceEntry(client,auth,store,{categoryId:category.id,description:'Aluguel de janeiro',amountCents:2000,competenceDate:'2025-01-01',dueDate:'2025-01-10',document:''});
    const first=await settleFinanceEntry(client,auth,store,entry.id,{expectedVersion:1,amountCents:1000,paidDate:'2025-02-01',method:'PIX',note:''});
    await expect(settleFinanceEntry(client,auth,store,entry.id,{expectedVersion:1,amountCents:1000,paidDate:'2025-02-01',method:'PIX',note:''})).rejects.toMatchObject({statusCode:409});
    await reverseFinanceSettlement(client,auth,store,entry.id,first.id,{expectedVersion:2,reversedDate:'2025-03-01',reason:'Baixa incorreta'});
    const jan=await financeReport(client,store,'2025-01-01','2025-01-31'),feb=await financeReport(client,store,'2025-02-01','2025-02-28'),mar=await financeReport(client,store,'2025-03-01','2025-03-31');
    expect(jan.dre.find(l=>l.code==='FIXED')?.amountCents).toBe(-2000);expect(jan.cash.outgoingCents).toBe(0);expect(feb.cash.outgoingCents).toBe(1000);expect(mar.cash.outgoingCents).toBe(-1000);
  }));
  it('finance separates competence, partial settlements, reversals and inventory purchase cash',()=>context('manager',async()=>{
    await seedFinanceCategories(client,auth,store);await seedFinanceCategories(client,auth,store);
    const cat=(await pg.query<{id:string}>("SELECT id FROM commerce_finance_categories WHERE store_id=$1 AND name='Aluguel'",[store])).rows[0]!;
    const entry=await createFinanceEntry(client,auth,store,{categoryId:cat.id,description:'Aluguel mensal',amountCents:10000,competenceDate:today(),dueDate:today(),document:''});
    const first=await settleFinanceEntry(client,auth,store,entry.id,{expectedVersion:1,amountCents:4000,paidDate:today(),method:'PIX',note:''});
    await expect(settleFinanceEntry(client,auth,store,entry.id,{expectedVersion:2,amountCents:7000,paidDate:today(),method:'PIX',note:''})).rejects.toMatchObject({statusCode:409});
    await expect(cancelFinanceEntry(client,auth,store,entry.id,{expectedVersion:2,reason:'Teste de cancelamento'})).rejects.toMatchObject({statusCode:409});
    let report=await financeReport(client,store,today(),today());expect(report.dre.find(l=>l.code==='FIXED')?.amountCents).toBe(-10000);expect(report.cash.outgoingCents).toBe(4000);expect(report.outstanding.payableCents).toBe(6000);
    await reverseFinanceSettlement(client,auth,store,entry.id,first.id,{expectedVersion:2,reversedDate:today(),reason:'Baixa registrada por engano'});
    report=await financeReport(client,store,today(),today());expect(report.cash.outgoingCents).toBe(0);expect(report.outstanding.payableCents).toBe(10000);
    await cancelFinanceEntry(client,auth,store,entry.id,{expectedVersion:3,reason:'Documento duplicado'});
    const purchase=(await pg.query<{id:string}>("SELECT id FROM commerce_finance_categories WHERE store_id=$1 AND name='Compra de mercadorias / insumos'",[store])).rows[0]!;
    await createFinanceEntry(client,auth,store,{categoryId:purchase.id,description:'Compra de estoque',amountCents:30000,competenceDate:today(),dueDate:today(),document:''});
    report=await financeReport(client,store,today(),today());expect(report.dre.find(l=>l.code==='NET_PROFIT')?.amountCents).toBe(0);expect(report.outstanding.payableCents).toBe(30000);
  }));
  it('finance denies courier/operator and foreign-store access',()=>context('manager',async()=>{
    await seedFinanceCategories(client,auth,store);await expect(financeReport(client,sibling,today(),today())).rejects.toMatchObject({statusCode:404});await expect(financeReport(client,otherStore,today(),today())).rejects.toMatchObject({statusCode:404});
    await pg.query("SELECT set_config('app.user_id',$1,true)",[courier]);expect((await pg.query('SELECT * FROM commerce_finance_categories')).rows).toHaveLength(0);
    await expect(financeReport(client,store,today(),today())).rejects.toMatchObject({statusCode:404});
  }));
  it('finance prevents direct runtime overpayments at the database boundary',()=>context('manager',async()=>{
    await seedFinanceCategories(client,auth,store);const cat=(await pg.query<{id:string}>("SELECT id FROM commerce_finance_categories WHERE store_id=$1 AND name='Aluguel'",[store])).rows[0]!;
    const entry=await createFinanceEntry(client,auth,store,{categoryId:cat.id,description:'Teste de integridade',amountCents:100,competenceDate:today(),dueDate:today(),document:''});
    await expect(pg.query("INSERT INTO commerce_finance_settlements(tenant_id,store_id,entry_id,amount_cents,paid_date,method,created_by) VALUES($1,$2,$3,101,current_date,'PIX',$4)",[tenant,store,entry.id,manager])).rejects.toMatchObject({code:'23514'});
  }));
  it('finance keeps manual external CMV non-cash and out of payables',()=>context('manager',async()=>{
    await seedFinanceCategories(client,auth,store);const cat=(await pg.query<{id:string}>("SELECT id FROM commerce_finance_categories WHERE store_id=$1 AND dre_group='COGS'",[store])).rows[0]!;
    const entry=await createFinanceEntry(client,auth,store,{categoryId:cat.id,description:'Custo de venda externa',amountCents:1200,competenceDate:today(),dueDate:today(),document:''});
    const report=await financeReport(client,store,today(),today());expect(report.dre.find(l=>l.code==='COGS')?.amountCents).toBe(-1200);expect(report.outstanding.payableCents).toBe(0);
    await expect(settleFinanceEntry(client,auth,store,entry.id,{expectedVersion:1,amountCents:1200,paidDate:today(),method:'PIX',note:''})).rejects.toMatchObject({statusCode:409});
  }));
  it('finance never grants item costs to the shared customer order reader',()=>context('manager',async()=>{
    await checkoutFixture();await expect(pg.query('SELECT financial_unit_cost_cents FROM commerce_order_items')).rejects.toMatchObject({code:'42501'});
  }));
  async function liveFixture(){
    const {id:cartId,v}=await cartFixture();
    await pg.query("SELECT set_config('app.platform_admin_id',$1,true)",[masterId]);
    const p=await createPlanVersion(client,master,plan);
    const sub=await subscribeStore(client,master,store,{planVersionId:p!.id as string,startsAt:'2026-01-01T00:00:00Z',endsAt:'2099-01-01T00:00:00Z',reason:'Sessões de teste isolado'});
    await pg.query("SELECT set_config('app.platform_admin_id','',true)");
    const input={title:'Coleção da semana',scheduledAt:null,productIds:[v.productId]};
    const session=await saveLive(client,auth,store,input);
    return {session,input,v,cartId,subscriptionId:sub!.id as string};
  }
  const publicLive=async(token:unknown)=>(await pg.query<{data:{id:string;sequence:number;status:string;featuredProduct:{id:string;variants:unknown[]}|null}|null}>('SELECT commerce_public_live($1) AS data',[token])).rows[0]!.data;
  async function videoFixture(){
    const fixture=await liveFixture();await startLive(client,auth,store,String(fixture.session.id),1);
    await pg.query(`INSERT INTO commerce_live_video(live_id,tenant_id,store_id,channel_arn,owner_id,lease_hash,lease_until,state,provider_online,checked_at,playback_url)
      VALUES($1,$2,$3,'arn:aws:ivs:us-east-1:123456789012:channel/demo',$4,$5,now()+interval '90 seconds','READY',true,now(),'https://example.playback.live-video.net/video.m3u8')`,[fixture.session.id,tenant,store,manager,'a'.repeat(64)]);
    await pg.exec('RESET ROLE;INSERT INTO commerce_live_video_worker VALUES(true,now()) ON CONFLICT(id) DO UPDATE SET seen_at=now();SET LOCAL ROLE rastreia_runtime;');
    return fixture;
  }
  const viewer=async(token:unknown,hash:string,renew=false)=>(await pg.query<{data:Record<string,string>|null}>('SELECT commerce_live_viewer($1,$2,$3) AS data',[token,hash,renew])).rows[0]!.data;
  it('admits and renews an opaque viewer without exposing any studio credential',()=>context('manager',async()=>{
    const {session}=await videoFixture();const result=await viewer(session.publicToken,'b'.repeat(64));
    expect(result?.id).toBeTruthy();expect(JSON.stringify(result)).not.toMatch(/lease_hash|streamKey|owner_id|tenant_id/);
    expect((await viewer(session.publicToken,'b'.repeat(64),true))?.id).toBe(result?.id);
    expect(await viewer(session.publicToken,'b'.repeat(64))).toMatchObject({error:'VIEWER_ALREADY_ISSUED'});
    expect(await viewer('0'.repeat(64),'b'.repeat(64))).toBeNull();
    expect(await viewer(session.publicToken,'invalid')).toBeNull();
  }));
  it('blocks admission without provider confirmation, active worker, public catalog or live contract',()=>context('manager',async()=>{
    const {session}=await videoFixture();
    await pg.query('UPDATE commerce_live_video SET provider_online=false WHERE live_id=$1',[session.id]);
    expect(await viewer(session.publicToken,'b'.repeat(64))).toBeNull();
    await pg.query('UPDATE commerce_live_video SET provider_online=true WHERE live_id=$1',[session.id]);
    await pg.exec("RESET ROLE;UPDATE commerce_live_video_worker SET seen_at=now()-interval '2 minutes';SET LOCAL ROLE rastreia_runtime;");
    expect(await viewer(session.publicToken,'b'.repeat(64))).toBeNull();
    await pg.exec('RESET ROLE;UPDATE commerce_live_video_worker SET seen_at=now();SET LOCAL ROLE rastreia_runtime;');
    await pg.query('UPDATE commerce_storefronts SET published=false WHERE store_id=$1',[store]);
    expect(await viewer(session.publicToken,'b'.repeat(64))).toBeNull();
    await pg.query('UPDATE commerce_storefronts SET published=true WHERE store_id=$1',[store]);
    await endLive(client,auth,store,String(session.id),2);
    expect(await viewer(session.publicToken,'b'.repeat(64))).toBeNull();
  }));
  it('holds audience slots until revocation propagates and never revives an expired lease',()=>context('manager',async()=>{
    const {session}=await videoFixture();
    await pg.exec('RESET ROLE;');
    await pg.query(`INSERT INTO commerce_live_viewers(live_id,lease_hash,lease_until)
      SELECT $1,lpad(n::text,64,'0'),now()-interval '1 minute' FROM generate_series(1,200) AS n`,[session.id]);
    await pg.exec('SET LOCAL ROLE rastreia_runtime;');
    expect(await viewer(session.publicToken,'b'.repeat(64))).toMatchObject({error:'LIVE_AUDIENCE_FULL'});
    expect(await viewer(session.publicToken,'1'.padStart(64,'0'),true)).toMatchObject({error:'VIEWER_EXPIRED'});
    await pg.exec('RESET ROLE;');
    await pg.query("UPDATE commerce_live_viewers SET revoked_at=now(),release_after=now()-interval '1 second' WHERE live_id=$1",[session.id]);
    await pg.exec('SET LOCAL ROLE rastreia_runtime;');
    expect((await viewer(session.publicToken,'b'.repeat(64)))?.id).toBeTruthy();
  }));
  it('isolates video management with FORCE RLS and denies direct viewer reads',()=>context('manager',async()=>{
    await videoFixture();
    await pg.query("SELECT set_config('app.user_id',$1,true)",[courier]);
    expect((await pg.query('SELECT * FROM commerce_live_video')).rows).toHaveLength(0);
    await pg.exec('SAVEPOINT denied_viewers');
    await expect(pg.query('SELECT * FROM commerce_live_viewers')).rejects.toThrow();
    await pg.exec('ROLLBACK TO SAVEPOINT denied_viewers');
  }));
  function videoServiceFixture(){
    // Nested service transactions use savepoints so every test still rolls back its complete fixture.
    const query=async(sql:string,values?:unknown[])=>{
      const mapped=sql==='BEGIN'?'SAVEPOINT video_service':sql==='COMMIT'?'RELEASE SAVEPOINT video_service':sql==='ROLLBACK'?'ROLLBACK TO SAVEPOINT video_service':sql;
      return client.query(mapped,values);
    };
    const db={query,connect:async()=>({query,release:()=>{}})} as unknown as Database;
    const arn='arn:aws:ivs:us-east-1:123456789012:channel/demo';
    const env={IVS_ENABLED:true,IVS_REGION:'us-east-1',IVS_CHANNELS_JSON:JSON.stringify({[store]:arn}),IVS_PLAYBACK_PRIVATE_KEY:'test-only',APP_ORIGINS:'https://example.test'} as AppEnv;
    const provider={channel:vi.fn().mockResolvedValue({arn,ingestEndpoint:'ingest',playbackUrl:'https://test.playback.live-video.net/stream.m3u8'}),key:vi.fn().mockResolvedValue('TEST_KEY_NOT_PERSISTED'),online:vi.fn().mockResolvedValue(true),stop:vi.fn().mockResolvedValue(undefined),revoke:vi.fn().mockResolvedValue(undefined),playback:vi.fn().mockResolvedValue('signed')};
    return {db,env,provider,service:createLiveVideoService(db,env,provider)};
  }
  it('serializes the studio lease and reconnects without consuming another commercial session',()=>context('manager',async()=>{
    const {session}=await videoFixture();await pg.query("UPDATE commerce_live_video SET state='STOPPED' WHERE live_id=$1",[session.id]);
    const {service,provider}=videoServiceFixture();const id=String(session.id),lease='c'.repeat(64);
    expect(await service.connect(auth,store,id,lease)).toMatchObject({streamKey:'TEST_KEY_NOT_PERSISTED'});
    await service.connect(auth,store,id,lease);expect((await liveEntitlement(client,store)).usage.used).toBe(1);
    await expect(service.connect(auth,store,id,'d'.repeat(64))).rejects.toMatchObject({statusCode:409});
    expect(provider.key).toHaveBeenCalledTimes(2);
    await service.heartbeat(auth,store,id,lease);expect((await service.status(auth,store,id)).video).toMatchObject({providerOnline:true});
    const stored=(await pg.query('SELECT row_to_json(v) AS data FROM commerce_live_video v WHERE live_id=$1',[id])).rows[0];
    expect(JSON.stringify(stored)).not.toContain('TEST_KEY_NOT_PERSISTED');expect(JSON.stringify(stored)).not.toContain(lease);
    await expect(service.connect({...auth,storeIds:[]},otherStore,id,lease)).rejects.toMatchObject({statusCode:404});
  }));
  it('keeps durable cleanup intent when AWS fails and retries stopping without losing the session',()=>context('manager',async()=>{
    const {session}=await videoFixture();await pg.query("UPDATE commerce_live_video SET state='STOPPED' WHERE live_id=$1",[session.id]);
    const {service,provider,env,db}=videoServiceFixture();const id=String(session.id),lease='c'.repeat(64);
    provider.key.mockRejectedValueOnce(new Error('Fake AWS timeout'));
    await expect(service.connect(auth,store,id,lease)).rejects.toThrow('Fake AWS timeout');
    expect((await pg.query<{state:string}>('SELECT state FROM commerce_live_video WHERE live_id=$1',[id])).rows[0]?.state).toBe('PREPARING');
    await service.disconnect(auth,store,id);await pg.exec('RESET ROLE');
    provider.stop.mockRejectedValueOnce(new Error('Fake stop failure'));
    await expect(maintainLiveVideo(db,env,provider)).rejects.toThrow();
    expect((await pg.query<{state:string}>('SELECT state FROM commerce_live_video WHERE live_id=$1',[id])).rows[0]?.state).toBe('PREPARING');
    await maintainLiveVideo(db,env,provider);expect(provider.stop).toHaveBeenCalledTimes(2);
    expect((await pg.query<{state:string}>('SELECT state FROM commerce_live_video WHERE live_id=$1',[id])).rows[0]?.state).toBe('STOPPED');
  }));
  it('stops the provider after commercial closure and revokes viewers without erasing their history',()=>context('manager',async()=>{
    const {session}=await videoFixture();const id=String(session.id);await viewer(session.publicToken,'e'.repeat(64));
    await endLive(client,auth,store,id,2);const {provider,env,db}=videoServiceFixture();await pg.exec('RESET ROLE');
    await maintainLiveVideo(db,env,provider);expect(provider.stop).toHaveBeenCalledWith('arn:aws:ivs:us-east-1:123456789012:channel/demo',id);
    expect(provider.revoke).toHaveBeenCalledTimes(1);
    const rows=await pg.query<{revoked_at:string}>('SELECT revoked_at FROM commerce_live_viewers WHERE live_id=$1',[id]);expect(rows.rows).toHaveLength(1);expect(rows.rows[0]?.revoked_at).toBeTruthy();
  }));
  it('persists a live and exposes only published public data through its opaque token',()=>context('manager',async()=>{
    const {session,v}=await liveFixture();expect(session.status).toBe('WAITING');expect(String(session.publicToken)).toMatch(/^[a-f0-9]{64}$/);
    expect((await publicLive(session.publicToken))?.featuredProduct).toBeNull();
    await startLive(client,auth,store,String(session.id),1);const snapshot=await publicLive(session.publicToken);
    expect(snapshot).toMatchObject({status:'LIVE',sequence:2,featuredProduct:{id:v.productId}});
    expect(JSON.stringify(snapshot)).not.toMatch(/costCents|tenantId|publicToken|subscriptionId|createdBy/);
    expect(await publicLive('f'.repeat(64))).toBeNull();
    await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[v.productId]);
    expect((await publicLive(session.publicToken))?.featuredProduct).toBeNull();
  }));
  it('counts exactly four starts per store/month and does not refund a finished session',()=>context('manager',async()=>{
    const {session,input}=await liveFixture();
    for(let n=0;n<4;n++){
      const item=n===0?session:await saveLive(client,auth,store,input);
      await startLive(client,auth,store,String(item.id),1);await endLive(client,auth,store,String(item.id),2);
    }
    expect((await liveEntitlement(client,store)).usage).toMatchObject({used:4,remaining:0,limit:4});
    const fifth=await saveLive(client,auth,store,input);
    await expect(startLive(client,auth,store,String(fifth.id),1)).rejects.toMatchObject({code:'LIVE_QUOTA_EXHAUSTED'});
  }));
  it('replays start without duplicating usage and rejects a competing start',()=>context('manager',async()=>{
    const {session,input}=await liveFixture(),id=String(session.id),run=async()=>({statusCode:200,body:await startLive(client,auth,store,id,1)});
    const first=await withIdempotency(client,auth,'start-live-once','live.start',{id},run);
    expect((await withIdempotency(client,auth,'start-live-once','live.start',{id},run)).body).toEqual(JSON.parse(JSON.stringify(first.body)));
    expect((await liveEntitlement(client,store)).usage.used).toBe(1);
    const other=await saveLive(client,auth,store,input);await expect(startLive(client,auth,store,String(other.id),1)).rejects.toMatchObject({statusCode:409});
    await expect(saveLive(client,auth,store,input,id,2)).rejects.toMatchObject({statusCode:409});
  }));
  it('manages the playlist highlight with version checks and preserves the cart on end',()=>context('manager',async()=>{
    const {session,v,cartId}=await liveFixture();const id=String(session.id);
    await setCart(cartId,v.id,2,1);await startLive(client,auth,store,id,1);
    await expect(highlightLive(client,auth,store,id,{expectedVersion:1,action:'HIDE'})).rejects.toMatchObject({code:'VERSION_CONFLICT'});
    await highlightLive(client,auth,store,id,{expectedVersion:2,action:'HIDE'});expect((await publicLive(session.publicToken))?.featuredProduct).toBeNull();
    await highlightLive(client,auth,store,id,{expectedVersion:3,action:'NEXT'});expect((await publicLive(session.publicToken))?.featuredProduct?.id).toBe(v.productId);
    await expect(highlightLive(client,auth,store,id,{expectedVersion:4,action:'SELECT',productId:randomUUID()})).rejects.toMatchObject({statusCode:404});
    await endLive(client,auth,store,id,4);expect((await publicLive(session.publicToken))?.status).toBe('ENDED');expect((await readCart(cartId))?.totalQuantity).toBe(2);
    await expect(startLive(client,auth,store,id,5)).rejects.toMatchObject({statusCode:409});
  }));
  it('enforces duration even without a worker, then materializes expiration once',()=>context('manager',async()=>{
    const {session}=await liveFixture(),id=String(session.id);await startLive(client,auth,store,id,1);
    await pg.query("UPDATE commerce_live_sessions SET started_at=now()-interval '3 hours',deadline_at=now()-interval '1 hour' WHERE id=$1",[id]);
    expect(await publicLive(session.publicToken)).toMatchObject({status:'ENDED',sequence:3,featuredProduct:null});
    await expireLiveStore(client,store);await expireLiveStore(client,store);expect(await liveDetail(client,store,id)).toMatchObject({status:'ENDED',version:3});
  }));
  it('stops public commercial activity when the package is cancelled',()=>context('manager',async()=>{
    const {session,subscriptionId}=await liveFixture();await startLive(client,auth,store,String(session.id),1);
    await pg.query("SELECT set_config('app.platform_admin_id',$1,true)",[masterId]);await cancelSubscription(client,master,subscriptionId,1,'Cancelamento de teste');await pg.query("SELECT set_config('app.platform_admin_id','',true)");
    expect((await publicLive(session.publicToken))?.status).toBe('ENDED');
    await expect(saveLive(client,auth,store,{title:'Outra sessão',scheduledAt:null,productIds:[]})).rejects.toMatchObject({code:'LIVE_ADDON_REQUIRED'});
  }));
  it('cannot access sibling/foreign sessions or unpublished products',()=>context('manager',async()=>{
    const {session,input,v}=await liveFixture();
    for(const unit of [sibling,otherStore])await expect(saveLive(client,auth,unit,input)).rejects.toMatchObject({statusCode:404});
    await expect(liveDetail(client,sibling,String(session.id))).rejects.toMatchObject({statusCode:404});
    await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[v.productId]);
    await expect(startLive(client,auth,store,String(session.id),1)).rejects.toMatchObject({statusCode:409});
    await pg.query("SELECT set_config('app.user_id',$1,true)",[courier]);expect((await pg.query('SELECT id FROM commerce_live_sessions')).rows).toHaveLength(0);
  }));
  it('replays creation once, and excludes previous-month starts from the current quota',()=>context('manager',async()=>{
    const {session,input}=await liveFixture();
    const run=async()=>({statusCode:200,body:await saveLive(client,auth,store,input)});
    const first=await withIdempotency(client,auth,'create-once','live.create',input,run);
    const retry=await withIdempotency(client,auth,'create-once','live.create',input,run);
    expect(retry.replayed).toBe(true);expect(retry.body).toEqual(JSON.parse(JSON.stringify(first.body)));
    expect((await pg.query('SELECT id FROM commerce_live_sessions')).rows).toHaveLength(2);
    await startLive(client,auth,store,String(session.id),1);await endLive(client,auth,store,String(session.id),2);
    await pg.query("UPDATE commerce_live_sessions SET started_at=(date_trunc('month',now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo')-interval '2 hours' WHERE id=$1",[session.id]);
    expect((await liveEntitlement(client,store)).usage).toMatchObject({used:0,remaining:4});
  }));
  it('uses ordered products, skips unpublished ones, and validates previous/next bounds',()=>context('manager',async()=>{
    const {session,input,v}=await liveFixture();
    const second=await saveProduct(client,auth,store,{...product,name:'Bolsa',sku:'BOLSA'}),third=await saveProduct(client,auth,store,{...product,name:'Calçado',sku:'CALCADO'});
    await pg.query('UPDATE commerce_products SET published=true WHERE id=ANY($1::uuid[])',[[second!.id,third!.id]]);
    await saveLive(client,auth,store,{...input,productIds:[v.productId,String(second!.id),String(third!.id)]},String(session.id),1);
    await startLive(client,auth,store,String(session.id),2);
    await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[second!.id]);
    expect(await highlightLive(client,auth,store,String(session.id),{action:'NEXT',expectedVersion:3})).toMatchObject({currentProductId:third!.id,version:4});
    await expect(highlightLive(client,auth,store,String(session.id),{action:'NEXT',expectedVersion:4})).rejects.toMatchObject({statusCode:409});
    expect(await highlightLive(client,auth,store,String(session.id),{action:'PREVIOUS',expectedVersion:4})).toMatchObject({currentProductId:v.productId,version:5});
  }));
  it('limits duration to the earliest of package duration and subscription expiry',()=>context('manager',async()=>{
    const {session,subscriptionId}=await liveFixture();
    // Fixture owner changes expiry; runtime managers cannot alter contract terms.
    await pg.exec('SET LOCAL ROLE NONE');await pg.query("UPDATE store_live_subscriptions SET ends_at=now()+interval '20 minutes' WHERE id=$1",[subscriptionId]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    await startLive(client,auth,store,String(session.id),1);
    const limit=(await pg.query<{minutes:number}>('SELECT extract(epoch FROM deadline_at-started_at)/60 AS minutes FROM commerce_live_sessions WHERE id=$1',[session.id])).rows[0]!;
    expect(Number(limit.minutes)).toBe(20);
  }));
  type TestCart={id:string;version:number;totalQuantity:number;subtotalCents:number;expired:boolean;storeAvailable:boolean;items:{variantId:string;quantity:number;maxQuantity:number;status:string;unitPriceCents:number;priceChanged:boolean;productName:string}[]};
  const ownerHash=cartTokenHash('a'.repeat(43)),otherHash=cartTokenHash('b'.repeat(43));
  const readCart=async(id:string,hash=ownerHash)=>(await pg.query<{data:TestCart|null}>('SELECT commerce_cart_read($1,$2) AS data',[id,hash])).rows[0]!.data;
  type TestOrder={id:string;status:string;version:number;subtotalCents:number;items:Array<{sku:string;productName:string;preparationNotes:string;attributes:{size:string;color:string}}>};
  async function checkoutFixture(food=false){
    if(food)await pg.query("UPDATE companies SET business_activity='FOOD'");
    const {id,v}=await cartFixture();
    const profile=randomUUID();await pg.query("INSERT INTO customer_profiles(id,user_id,tenant_id,first_name,last_name,whatsapp_normalized,address_line,address_number,city,latitude,longitude) VALUES($1,$2,$3,'Cliente','Teste','34999999999','Rua Teste','10','Cidade',-18,-48)",[profile,manager,tenant]);
    const version=(await pg.query<{stamp:string}>('SELECT updated_at::text AS stamp FROM customer_profiles WHERE id=$1',[profile])).rows[0]!.stamp;
    await setCart(id,v.id,2,1);
    const checkout=async(hash=ownerHash,cartVersion=2)=>(await pg.query<{data:TestOrder}>('SELECT commerce_checkout($1,$2,$3,$4,$5,$6,$7) AS data',[id,hash,cartVersion,requestHash({id,profile}),'DELIVERY',profile,version])).rows[0]!.data;
    return {id,v,profile,checkout,profileVersion:version};
  }
  async function pixFixture(mode='DELIVERY'){
    const fixture=await checkoutFixture();
    await pg.query('INSERT INTO commerce_payment_settings(store_id,tenant_id,enabled,delivery_fee_cents) VALUES($1,$2,true,750)',[store,tenant]);
    const submit=async(paymentVersion:number|null=1)=>(await pg.query<{data:TestOrder&{totalCents:number;deliveryFeeCents:number;payment:{status:string;refundRequired:boolean}}}>(
      'SELECT commerce_checkout_with_payment($1,$2,2,$3,$4,$5,$6,$7) AS data',[fixture.id,ownerHash,requestHash({pix:fixture.id}),mode,fixture.profile,fixture.profileVersion,paymentVersion])).rows[0]!.data;
    return {...fixture,submit};
  }
  async function privileged(sql:string,values:unknown[]=[]){await pg.exec('RESET ROLE');const result=await pg.query(sql,values);await pg.exec('SET LOCAL ROLE rastreia_runtime');return result;}
  async function approvalFixture(method='PIX',mode='DELIVERY',enabled=true){
    const f=await checkoutFixture();await pg.query("UPDATE customer_profiles SET state='MG' WHERE id=$1",[f.profile]);
    await pg.query('INSERT INTO commerce_payment_settings(store_id,tenant_id,enabled,delivery_fee_cents,card_online_enabled) VALUES($1,$2,$3,750,$4)',[store,tenant,enabled,method==='CARD_ONLINE']);
    const submit=async(note:string|null=null)=> (await pg.query<{data:TestOrder&{customerNotes:string;deliveryId:string|null;paymentMethod:string;flowVersion:number;approvalKind:'STORE'|'AUTOMATIC';canCancel:boolean;totalCents:number;payment:{status:string}|null}}>(
      'SELECT commerce_checkout_for_approval($1,$2,2,$3,$4,$5,$6,1,$7,$8) AS data',[f.id,ownerHash,requestHash({approval:f.id,method,note}),mode,f.profile,f.profileVersion,method,note])).rows[0]!.data;
    return {...f,submit};
  }
  async function bridge(id:string){
    const create=vi.fn<typeof createDeliveryInTransaction>().mockImplementation(async(c,a,input)=>{
      const deliveryId=randomUUID();await c.query("INSERT INTO deliveries(id,tenant_id,store_id,status) VALUES($1,$2,$3,'AWAITING_COURIER')",[deliveryId,a.tenantId,input.storeId]);
      return {id:deliveryId} as Awaited<ReturnType<typeof createDeliveryInTransaction>>;
    });
    await pg.exec('RESET ROLE');await fulfillCommerceOrder(client,id,create);await pg.exec('SET LOCAL ROLE rastreia_runtime');return create;
  }
  it('paid-first: checkout creates the charge reservation immediately and never dispatches before payment',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();expect(o).toMatchObject({status:'WAITING_PAYMENT',flowVersion:3,paymentMethod:'PIX',approvalKind:'AUTOMATIC'});
    expect(await f.submit()).toEqual(o);
    expect((await privileged('SELECT status FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({status:'CREATED'});
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:10,reserved:2});
    expect(await bridge(o.id)).not.toHaveBeenCalled();
  }));
  it('paid-first: the manager cannot confirm an unpaid Pix and bank settlement releases automatically',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();
    await pg.exec('SAVEPOINT pf');await expect(pg.query("SELECT commerce_order_transition($1,$2,2,'CONFIRMED','')",[o.id,store])).rejects.toMatchObject({code:'22023'});await pg.exec('ROLLBACK TO SAVEPOINT pf');
    expect(await bridge(o.id)).not.toHaveBeenCalled();
    expect((await privileged('SELECT round(extract(epoch FROM expires_at-now())) AS seconds FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({seconds:'900'});
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-paidfirst-'+o.id]);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.status).toBe('CONFIRMED');
    const create=await bridge(o.id);expect(create).toHaveBeenCalledOnce();expect(create.mock.calls[0]![2].deliveryInstructions).toContain('PAGO — não cobrar novamente.');
    expect(await bridge(o.id)).not.toHaveBeenCalled();await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-paidfirst-'+o.id]);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:8,reserved:0});
  }));
  it('approval: card includes fixed fee even with Pix disabled, creates one delivery and no payment settlement',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_PRESENT','DELIVERY',false);const o=await f.submit();expect(o.totalCents).toBe(5750);
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store]);
    const create=await bridge(o.id);expect(create).toHaveBeenCalledOnce();expect(create.mock.calls[0]![2]).toMatchObject({storeId:store,recipientWhatsapp:'34999999999',addressNumber:'10'});
    expect(create.mock.calls[0]![2].deliveryInstructions).toContain('COBRAR NA MAQUININHA: R$ 57,50');expect(await bridge(o.id)).not.toHaveBeenCalled();
    expect((await privileged('SELECT * FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows).toHaveLength(0);
    expect((await financeReport(client,store,today(),today())).cash.incomingCents).toBe(0);
  }));
  it('approval: delivery completion syncs history and revenue once, leaving card as a receivable',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_PRESENT');const o=await f.submit();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store]);await bridge(o.id);
    await privileged("UPDATE deliveries SET status='DELIVERED' WHERE id=(SELECT delivery_id FROM commerce_orders WHERE id=$1)",[o.id]);await bridge(o.id);await bridge(o.id);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.status).toBe('COMPLETED');
    const report=await financeReport(client,store,today(),today());expect(report.orders).toBe(1);expect(report.cash.incomingCents).toBe(0);expect(report.outstanding.receivableCents).toBe(5750);
    expect((await pg.query('SELECT on_hand FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:8});
  }));
  it('approval: pickup has no fee/delivery and requires ready before completion',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_PRESENT','PICKUP');const o=await f.submit();expect(o.totalCents).toBe(5000);
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store]);expect(await bridge(o.id)).not.toHaveBeenCalled();
    await pg.query("SELECT commerce_order_transition($1,$2,2,'READY_PICKUP','')",[o.id,store]);
    expect((await pg.query<{data:TestOrder}>("SELECT commerce_order_transition($1,$2,3,'COMPLETED','') AS data",[o.id,store])).rows[0]!.data.status).toBe('COMPLETED');
  }));
  it('paid-first: rejection while awaiting payment releases stock and expires the unpaid charge',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();await pg.query("SELECT commerce_order_transition($1,$2,2,'CANCELLED','Sem disponibilidade')",[o.id,store]);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:10,reserved:0});expect(await bridge(o.id)).not.toHaveBeenCalled();
    expect((await privileged('SELECT status FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({status:'EXPIRED'});
  }));
  it('approval: timeout before approval creates no charge and releases stock',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();await privileged("UPDATE commerce_orders SET reservation_expires_at=now()-interval '1 minute' WHERE id=$1",[o.id]);await privileged('SELECT commerce_expire_store_orders($1)',[store]);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.status).toBe('EXPIRED');
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({reserved:0});
  }));
  it('paid-first: late money after cancellation requires review and never dispatches',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();await pg.query("SELECT commerce_order_transition($1,$2,2,'CANCELLED','Cliente desistiu')",[o.id,store]);
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-rejected-'+o.id]);expect(await bridge(o.id)).not.toHaveBeenCalled();
    expect((await privileged('SELECT status,refund_required FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toMatchObject({status:'REVIEW_REQUIRED',refund_required:true});
  }));
  it('approval: cancelled delivery synchronizes cancellation and returns stock once',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_PRESENT');const o=await f.submit();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store]);await bridge(o.id);
    await privileged("UPDATE deliveries SET status='CANCELLED' WHERE id=(SELECT delivery_id FROM commerce_orders WHERE id=$1)",[o.id]);await bridge(o.id);await bridge(o.id);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:10,reserved:0});
  }));
  it('approval: blocks completing delivery orders directly from commerce',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_PRESENT');const o=await f.submit();await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store]);
    await expect(pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[o.id,store])).rejects.toMatchObject({code:'22023'});
  }));
  it('approval: another unit cannot approve',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();await expect(pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,sibling])).rejects.toMatchObject({code:'42501'});
  }));
  it('approval: cannot choose unavailable Pix',()=>context('manager',async()=>{
    const f=await approvalFixture('PIX','DELIVERY',false);await expect(f.submit()).rejects.toMatchObject({code:'22023'});
  }));
  it('approval: private worker writers are never executable by runtime clients',()=>context('manager',async()=>{
    expect((await pg.query("SELECT has_function_privilege('rastreia_runtime','commerce_apply_approved_state(uuid,text,text,uuid)','EXECUTE') AS allowed")).rows[0]).toEqual({allowed:false});
    expect((await pg.query("SELECT has_function_privilege('rastreia_runtime','commerce_pix_settle(uuid,bigint,text,timestamptz)','EXECUTE') AS allowed")).rows[0]).toEqual({allowed:false});
  }));
  it('paid-first: completing the auto-released delivery recognizes revenue without a second cash entry',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-completed-'+o.id]);await bridge(o.id);
    await privileged("UPDATE deliveries SET status='DELIVERED' WHERE id=(SELECT delivery_id FROM commerce_orders WHERE id=$1)",[o.id]);await bridge(o.id);await bridge(o.id);
    const report=await financeReport(client,store,today(),today());expect(report.orders).toBe(1);expect(report.cash.incomingCents).toBe(5750);expect(report.outstanding.receivableCents).toBe(0);
  }));
  it('paid-first: a closed store holds the paid order until its manager confirms',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();
    await privileged(`UPDATE stores SET opening_time='00:00',closing_time='00:01',operating_weekdays=ARRAY[(extract(dow FROM now() AT TIME ZONE 'America/Sao_Paulo')::int+1)%7] WHERE id=$1`,[store]);
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-closed-'+o.id]);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.status).toBe('RECEIVED');
    expect(await bridge(o.id)).not.toHaveBeenCalled();
    await pg.query("SELECT commerce_order_transition($1,$2,3,'CONFIRMED','')",[o.id,store]);
    expect(await bridge(o.id)).toHaveBeenCalledOnce();
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:8,reserved:0});
  }));
  it('paid-first: card online creates the link reservation, settles like Pix and releases automatically',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_ONLINE');const o=await f.submit();
    expect(o).toMatchObject({status:'WAITING_PAYMENT',flowVersion:3,paymentMethod:'CARD_ONLINE',approvalKind:'AUTOMATIC',cardOnline:true});
    expect((await privileged('SELECT status FROM commerce_card_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({status:'CREATED'});
    expect(await bridge(o.id)).not.toHaveBeenCalled();
    await privileged('SELECT commerce_card_settle($1,5750,$2,now())',[o.id,'C-settled-'+o.id]);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.status).toBe('CONFIRMED');
    const create=await bridge(o.id);expect(create).toHaveBeenCalledOnce();expect(create.mock.calls[0]![2].deliveryInstructions).toContain('PAGO — não cobrar novamente.');
    const report=await financeReport(client,store,today(),today());expect(report.cash.incomingCents).toBe(5750);
  }));
  it('paid-first: divergent card money lands in review with refund and never dispatches',()=>context('manager',async()=>{
    const o=await (await approvalFixture('CARD_ONLINE')).submit();
    await privileged('SELECT commerce_card_settle($1,1000,$2,now())',[o.id,'C-divergent-'+o.id]);
    expect(await bridge(o.id)).not.toHaveBeenCalled();
    const row=await privileged('SELECT status,refund_required,paid_amount_cents FROM commerce_card_payments WHERE order_id=$1',[o.id]);
    expect(row.rows[0]).toEqual({status:'REVIEW_REQUIRED',refund_required:true,paid_amount_cents:1000});
  }));
  it('paid-first: an unpaid card order expires with the reservation and the customer can cancel before paying',()=>context('manager',async()=>{
    const f=await approvalFixture('CARD_ONLINE');const o=await f.submit();
    expect((await pg.query<{data:{canCancel:boolean}}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data.canCancel).toBe(true);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_customer_cancel($1,$2) AS data',[o.id,'Desisti da compra agora'])).rows[0]!.data.status).toBe('CANCELLED');
    expect((await privileged('SELECT status FROM commerce_card_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({status:'EXPIRED'});
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({reserved:0});
    await privileged("UPDATE commerce_orders SET reservation_expires_at=now()-interval '1 minute' WHERE id=$1",[o.id]);
    await privileged('SELECT commerce_expire_store_orders($1)',[store]);
    expect((await pg.query("SELECT status FROM commerce_orders WHERE id=$1",[o.id])).rows[0]).toEqual({status:'CANCELLED'});
  }));
  it('paid-first: the customer cancels an unpaid order once; nobody else can',()=>context('manager',async()=>{
    const f=await approvalFixture();const o=await f.submit();
    await pg.exec('SAVEPOINT pf2');await pg.query("SELECT set_config('app.user_id',$1,true)",[courier]);
    await expect(pg.query('SELECT commerce_customer_cancel($1,$2)',[o.id,'Não quero mais o pedido'])).rejects.toMatchObject({code:'P0002'});
    await pg.exec('ROLLBACK TO SAVEPOINT pf2');
    expect((await pg.query<{data:{canCancel:boolean;approvalKind:string;flowVersion:number}}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data).toMatchObject({canCancel:true,approvalKind:'AUTOMATIC',flowVersion:3});
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_customer_cancel($1,$2) AS data',[o.id,'Não quero mais o pedido'])).rows[0]!.data.status).toBe('CANCELLED');
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[f.v.id])).rows[0]).toEqual({on_hand:10,reserved:0});
    expect((await privileged('SELECT status FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({status:'EXPIRED'});
    await pg.exec('SAVEPOINT pf3');await expect(pg.query('SELECT commerce_customer_cancel($1,$2)',[o.id,'Tentativa repetida aqui'])).rejects.toMatchObject({code:'22023'});await pg.exec('ROLLBACK TO SAVEPOINT pf3');
    expect(await bridge(o.id)).not.toHaveBeenCalled();
  }));
  it('paid-first: the store clears the refund marker only after the late payment review',()=>context('manager',async()=>{
    const o=(await (await approvalFixture()).submit());
    await pg.query("SELECT commerce_order_transition($1,$2,2,'CANCELLED','Cliente desistiu')",[o.id,store]);
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-refund-'+o.id]);
    expect((await privileged('SELECT refund_required FROM commerce_pix_payments WHERE order_id=$1',[o.id])).rows[0]).toEqual({refund_required:true});
    await pg.exec('SAVEPOINT pf4');await expect(pg.query('SELECT commerce_refund_mark($1,$2)',[o.id,sibling])).rejects.toMatchObject({code:'42501'});await pg.exec('ROLLBACK TO SAVEPOINT pf4');
    expect((await pg.query<{data:TestOrder&{payment:{refundRequired:boolean}}}>('SELECT commerce_refund_mark($1,$2) AS data',[o.id,store])).rows[0]!.data).toMatchObject({status:'CANCELLED',payment:{refundRequired:false}});
    await pg.exec('SAVEPOINT pf5');await expect(pg.query('SELECT commerce_refund_mark($1,$2)',[o.id,store])).rejects.toMatchObject({code:'22023'});await pg.exec('ROLLBACK TO SAVEPOINT pf5');
  }));
  it('Pix snapshots fixed delivery fee, reserves 15 minutes and replays one order',()=>context('manager',async()=>{
    const {submit,v}=await pixFixture();const order=await submit();expect(order).toMatchObject({status:'WAITING_PAYMENT',subtotalCents:5000,deliveryFeeCents:750,totalCents:5750,payment:{status:'CREATED'}});
    expect(await submit()).toEqual(order);
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:2});
    expect((await pg.query('SELECT extract(epoch FROM reservation_expires_at-created_at)::int AS seconds FROM commerce_orders WHERE id=$1',[order.id])).rows[0]).toEqual({seconds:900});
    expect((await pg.query("SELECT id FROM commerce_orders WHERE status IN ('RECEIVED','CONFIRMED')")).rows).toHaveLength(0);
  }));
  it('Pix pickup has zero delivery fee',()=>context('manager',async()=>{const {submit}=await pixFixture('PICKUP');expect(await submit()).toMatchObject({deliveryFeeCents:0,totalCents:5000});}));
  it('old checkout cannot bypass Pix and stale fee quote cannot create an order',()=>context('manager',async()=>{
    const {checkout,submit}=await pixFixture();
    for(const run of [()=>checkout(),()=>submit(0)]){await pg.exec('SAVEPOINT pix_check');await expect(run()).rejects.toMatchObject({code:'40001'});await pg.exec('ROLLBACK TO SAVEPOINT pix_check');}
    expect((await pg.query('SELECT id FROM commerce_orders')).rows).toHaveLength(0);
  }));
  it('manager cannot accept unpaid Pix and runtime cannot mark payment paid',()=>context('manager',async()=>{
    const {submit}=await pixFixture();const o=await submit();
    await pg.exec('SAVEPOINT pix_check');await expect(pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[o.id,store])).rejects.toMatchObject({code:'22023'});await pg.exec('ROLLBACK TO SAVEPOINT pix_check');
    await pg.exec('SAVEPOINT pix_check');await expect(pg.query('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-test-confirmation'])).rejects.toMatchObject({code:'42501'});await pg.exec('ROLLBACK TO SAVEPOINT pix_check');
  }));
  it('confirmed Pix is settled once, releases to store and is revenue only on completion',()=>context('manager',async()=>{
    const {submit,v}=await pixFixture();const o=await submit();
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-confirmed-'+o.id]);
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-confirmed-'+o.id]);
    const report=await financeReport(client,store,today(),today());expect(report.orders).toBe(0);expect(report.cash.incomingCents).toBe(5750);
    expect((await pg.query('SELECT count(*)::int AS n FROM commerce_finance_settlements')).rows[0]).toEqual({n:1});
    await privileged("UPDATE commerce_orders SET reservation_expires_at=now()-interval '1 hour' WHERE id=$1",[o.id]);
    await privileged('SELECT commerce_expire_store_orders($1)',[store]);
    expect((await pg.query('SELECT status FROM commerce_orders WHERE id=$1',[o.id])).rows[0]).toEqual({status:'RECEIVED'});
    await pg.query("SELECT commerce_order_transition($1,$2,2,'CONFIRMED','')",[o.id,store]);await pg.query("SELECT commerce_order_transition($1,$2,3,'COMPLETED','')",[o.id,store]);
    expect((await pg.query('SELECT revenue_cents FROM commerce_finance_sales WHERE order_id=$1',[o.id])).rows[0]).toEqual({revenue_cents:5750});
    expect((await financeReport(client,store,today(),today())).cash.incomingCents).toBe(5750);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:8,reserved:0});
  }));
  it('expiry releases stock once and a late Pix never resurrects the order',()=>context('manager',async()=>{
    const {submit,v}=await pixFixture();const o=await submit();
    await privileged("UPDATE commerce_orders SET reservation_expires_at=now()-interval '1 minute' WHERE id=$1",[o.id]);
    await privileged('SELECT commerce_expire_store_orders($1)',[store]);await privileged('SELECT commerce_expire_store_orders($1)',[store]);
    await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-late-'+o.id]);
    const detail=(await pg.query<{data:unknown}>('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]!.data;
    expect(detail).toMatchObject({status:'EXPIRED',payment:{status:'REVIEW_REQUIRED',refundRequired:true}});
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:0});
    expect((await financeReport(client,store,today(),today())).cash.incomingCents).toBe(5750);
  }));
  it('paid cancellation flags refund without claiming to return money',()=>context('manager',async()=>{
    const {submit}=await pixFixture();const o=await submit();await privileged('SELECT commerce_pix_settle($1,5750,$2,now())',[o.id,'E-cancel-'+o.id]);
    const r=await pg.query<{data:unknown}>("SELECT commerce_order_transition($1,$2,2,'CANCELLED','Cliente desistiu') AS data",[o.id,store]);
    expect(r.rows[0]!.data).toMatchObject({status:'CANCELLED',payment:{refundRequired:true}});
    expect((await financeReport(client,store,today(),today())).cash.incomingCents).toBe(5750);
    await expect(pg.query("UPDATE commerce_finance_settlements SET reversed_date=current_date,reverse_reason='Não houve devolução' ")).rejects.toMatchObject({code:'42501'});
  }));
  it('payment settings and DTO stay scoped to the store and customer',()=>context('manager',async()=>{
    const {submit}=await pixFixture();const o=await submit();
    await privileged("UPDATE commerce_pix_payments SET provider_id='private-bank-id',tax_id='12345678900000' WHERE order_id=$1",[o.id]);
    const json=JSON.stringify((await pg.query('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]);expect(json).not.toMatch(/private-bank-id|12345678900000/);
    await pg.query("SELECT set_config('app.user_id',$1,true)",[courier]);
    expect((await pg.query('SELECT * FROM commerce_payment_settings')).rows).toHaveLength(0);
    expect((await pg.query('SELECT commerce_order_read($1) AS data',[o.id])).rows[0]).toEqual({data:null});
  }));
  it('does not oversell the same stock across different customer carts',()=>context('manager',async()=>{
    const {v,profile,profileVersion,checkout}=await checkoutFixture();
    const second=(await pg.query<{id:string}>("SELECT commerce_cart_open('loja-carrinho',$1) AS id",[otherHash])).rows[0]!.id;
    await pg.query('SELECT commerce_cart_change($1,$2,$3,9,1,$4,$5,false)',[second,otherHash,v.id,randomUUID(),requestHash({second})]);
    await checkout();await pg.exec('SAVEPOINT competing_cart');
    await expect(pg.query('SELECT commerce_checkout($1,$2,2,$3,\'DELIVERY\',$4,$5)',[second,otherHash,requestHash({second}),profile,profileVersion])).rejects.toMatchObject({code:'23514'});
    await pg.exec('ROLLBACK TO SAVEPOINT competing_cart');
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:2});expect((await pg.query('SELECT id FROM commerce_orders')).rows).toHaveLength(1);
  }));
  it('cancels a pending order without a stock debit and completes confirmed orders without another debit',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();const order=await checkout();
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CANCELLED','Cliente desistiu')",[order.id,store]);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:10,reserved:0});
    expect((await pg.query("SELECT id FROM commerce_inventory_movements WHERE reason LIKE 'Pedido catálogo%'")).rows).toHaveLength(0);
  }));
  it('completes a confirmed order without a second inventory movement',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();const order=await checkout();
    await pg.query("SELECT commerce_order_transition($1,$2,1,'CONFIRMED','')",[order.id,store]);
    await pg.query("SELECT commerce_order_transition($1,$2,2,'COMPLETED','')",[order.id,store]);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:8,reserved:0});
    expect((await pg.query("SELECT id FROM commerce_inventory_movements WHERE reason LIKE 'Pedido catálogo%'")).rows).toHaveLength(1);
  }));
  it('converts one cart exactly once, reserves stock and freezes the order snapshot',()=>context('manager',async()=>{
    const {id,v,checkout}=await checkoutFixture();const order=await checkout();expect(await checkout()).toEqual(order);
    expect(order).toMatchObject({status:'RECEIVED',subtotalCents:v.priceCents*2});
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:10,reserved:2});
    await pg.query("UPDATE commerce_products SET name='Novo nome',price_cents=999 WHERE id=$1",[v.productId]);
    expect((await pg.query<{data:TestOrder}>('SELECT commerce_order_read($1) AS data',[order.id])).rows[0]!.data).toEqual(order);
    expect((await readCart(id)) as unknown).toMatchObject({checkoutOrderId:order.id});
    await expect(setCart(id,v.id,3,2)).rejects.toMatchObject({code:'55000'});
  }));
  it('snapshots variants and preparation notes without reserving made-to-order stock',()=>context('manager',async()=>{
    const {id,v,profile}=await checkoutFixture(true);
    await pg.query("UPDATE commerce_variants SET attributes='{"+ '"size":"Grande","color":""' +"}' WHERE id=$1",[v.id]);
    await pg.query('SELECT commerce_cart_change_with_notes($1,$2,$3,2,2,$4,$5,false,$6)',[id,ownerHash,v.id,randomUUID(),requestHash({notes:'sem alface'}),'Sem alface']);
    const stamp=(await pg.query<{stamp:string}>('SELECT updated_at::text AS stamp FROM customer_profiles WHERE id=$1',[profile])).rows[0]!.stamp;
    const order=(await pg.query<{data:TestOrder}>('SELECT commerce_checkout($1,$2,3,$3,\'PICKUP\',$4,$5) AS data',[id,ownerHash,requestHash({id}),profile,stamp])).rows[0]!.data;
    expect(order.items[0]).toMatchObject({preparationNotes:'Sem alface',attributes:{size:'Grande',color:''}});
    expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:0});
    expect(JSON.stringify(order)).not.toMatch(/unit_cost|costCents|latitude|longitude|token_hash/);
  }));
  for(const failure of ['owner','version','price','stock','inactive','profile','password'] as const)it(`rejects checkout ${failure} without creating an order`,()=>context('manager',async()=>{
    const {v,profile,checkout}=await checkoutFixture();
    if(failure==='price')await pg.query('UPDATE commerce_variants SET price_cents=1 WHERE id=$1',[v.id]);
    if(failure==='stock')await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:2,delta:-10,kind:'EXIT',reason:'Saldo consumido'});
    if(failure==='inactive')await pg.query('UPDATE commerce_products SET active=false WHERE id=$1',[v.productId]);
    if(failure==='profile')await pg.query("UPDATE customer_profiles SET updated_at=updated_at+interval '1 second' WHERE id=$1",[profile]);
    if(failure==='password')await pg.query('UPDATE users SET must_change_password=true WHERE id=$1',[manager]);
    await expect(checkout(failure==='owner'?otherHash:ownerHash,failure==='version'?99:2)).rejects.toMatchObject({code:failure==='owner'?'P0002':failure==='stock'?'23514':failure==='inactive'?'P0001':failure==='password'?'42501':'40001'});
  }));
  it('confirms stock once and restores it on cancellation with an audit trail',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();const order=await checkout();
    const change=async(status:string,version:number)=>(await pg.query<{data:TestOrder}>('SELECT commerce_order_transition($1,$2,$3,$4,$5) AS data',[order.id,store,version,status,'Solicitação do cliente'])).rows[0]!.data;
    expect((await change('CONFIRMED',1)).status).toBe('CONFIRMED');
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:8,reserved:0});
    expect((await change('CANCELLED',2)).status).toBe('CANCELLED');
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:10,reserved:0});
    await expect(change('CONFIRMED',3)).rejects.toMatchObject({code:'22023'});
  }));
  it('expires reservations and prevents late confirmation',()=>context('manager',async()=>{
    const {v,checkout}=await checkoutFixture();const order=await checkout();
    await pg.exec('RESET ROLE');await pg.query("UPDATE commerce_orders SET reservation_expires_at=now()-interval '1 second' WHERE id=$1",[order.id]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    const result=(await pg.query<{data:TestOrder}>('SELECT commerce_order_transition($1,$2,1,\'CONFIRMED\',\'\') AS data',[order.id,store])).rows[0]!.data;
    expect(result.status).toBe('EXPIRED');expect((await pg.query('SELECT reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:0});
  }));
  it('hides customer orders from unrelated identities and store scopes',()=>context('manager',async()=>{
    const {checkout}=await checkoutFixture();const order=await checkout();
    await pg.query("SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)",[courier,otherTenant]);
    expect((await pg.query('SELECT * FROM commerce_orders')).rows).toHaveLength(0);
    expect((await pg.query<{data:unknown}>('SELECT commerce_order_read($1) AS data',[order.id])).rows[0]!.data).toBeNull();
    await expect(pg.query('SELECT commerce_order_transition($1,$2,1,\'CONFIRMED\',\'\')',[order.id,store])).rejects.toMatchObject({code:'42501'});
  }));
  it('shares addon prices across linked products and rejects cross-store links',()=>context('manager',async()=>{
    const group={name:'Extras',active:true,isAddon:true,addons:[{name:'Bacon',priceCents:300}]};
    const category=await saveCategory(client,auth,store,group);
    const input={...product,stockMode:'MADE_TO_ORDER' as const,addonCategoryId:category.id};
    for(const sku of ['L1','L2'])expect(await saveProduct(client,auth,store,{...input,sku})).toMatchObject({addons:group.addons});
    await expect(saveProduct(client,auth,sibling,input)).rejects.toMatchObject({statusCode:404});
    await expect(saveProduct(client,auth,store,{...input,addonCategoryId:randomUUID()})).rejects.toMatchObject({statusCode:409});
    await expect(saveProduct(client,auth,store,{...product,categoryId:category.id})).rejects.toMatchObject({statusCode:409});
    await saveCategory(client,auth,store,{...group,addons:[{name:'Bacon',priceCents:400}]},category.id,1);
    expect((await pg.query('SELECT v.price_cents FROM commerce_variants v JOIN commerce_products p ON p.id=v.product_id WHERE p.addon_category_id=$1 AND v.active AND v.addon_keys IS NOT NULL',[category.id])).rows).toEqual([{price_cents:2900},{price_cents:2900}]);
    await expect(saveCategory(client,auth,store,{...group,active:false},category.id,2)).rejects.toMatchObject({statusCode:409});
  }));
  it('builds one variant per combination across linked addon categories and shows them grouped',()=>context('manager',async()=>{
    await cartFixture(); // publica a vitrine 'loja-carrinho' usada na leitura pública abaixo
    const flavors:{id:string}=await saveCategory(client,auth,store,{name:'Sabores',active:true,isAddon:true,addons:[{name:'Laranja',priceCents:0},{name:'Limão',priceCents:100}]});
    const sizes:{id:string}=await saveCategory(client,auth,store,{name:'Tamanhos',active:true,isAddon:true,addons:[{name:'300ml',priceCents:0},{name:'500ml',priceCents:200}]});
    const created=await saveProduct(client,auth,store,{...product,name:'Suco',sku:'SUCO',stockMode:'STOCKED',addonCategoryIds:[flavors.id,sizes.id]});
    await privileged('UPDATE commerce_products SET published=true WHERE id=$1',[created!.id]);
    expect(created).toMatchObject({addonCategoryIds:[flavors.id,sizes.id],addons:[{name:'Laranja',priceCents:0},{name:'Limão',priceCents:100},{name:'300ml',priceCents:0},{name:'500ml',priceCents:200}]});
    const combos=(await pg.query<{name:string;addon_keys:string[];price_cents:number}>('SELECT name,addon_keys,price_cents FROM commerce_variants WHERE product_id=$1 AND active AND addon_keys IS NOT NULL ORDER BY name',[created!.id as string])).rows;
    expect(combos).toEqual([
      {name:'Laranja + 300ml',addon_keys:['Laranja','300ml'],price_cents:2500},
      {name:'Laranja + 500ml',addon_keys:['Laranja','500ml'],price_cents:2700},
      {name:'Limão + 300ml',addon_keys:['Limão','300ml'],price_cents:2600},
      {name:'Limão + 500ml',addon_keys:['Limão','500ml'],price_cents:2800},
    ]);
    const listing=(await pg.query<{data:{data:Array<{name:string;addons:unknown;addonGroups:Array<{categoryId:string;categoryName:string;options:unknown}>;variants:Array<{addonKeys:string[]|null}>}>}}>("SELECT commerce_public_products('loja-carrinho','',null,10,0) AS data")).rows[0]!.data.data.find(item=>item.name==='Suco')!;
    expect(listing.addonGroups).toEqual([
      {categoryId:flavors.id,categoryName:'Sabores',options:[{name:'Laranja',priceCents:0},{name:'Limão',priceCents:100}]},
      {categoryId:sizes.id,categoryName:'Tamanhos',options:[{name:'300ml',priceCents:0},{name:'500ml',priceCents:200}]},
    ]);
    expect(listing.addons).toEqual([{name:'Laranja',priceCents:0},{name:'Limão',priceCents:100},{name:'300ml',priceCents:0},{name:'500ml',priceCents:200}]);
    expect(listing.variants.filter(v=>v.addonKeys).length).toBe(4);
    // Editar as opções de uma categoria regenera as combinações de todos os vinculados.
    await saveCategory(client,auth,store,{name:'Sabores',active:true,isAddon:true,addons:[{name:'Laranja',priceCents:50},{name:'Limão',priceCents:100}]},flavors.id,1);
    const updated=(await pg.query<{name:string;price_cents:number}>('SELECT name,price_cents FROM commerce_variants WHERE product_id=$1 AND active AND \'Laranja\'=ANY(addon_keys) ORDER BY name',[created!.id as string])).rows;
    expect(updated).toEqual([{name:'Laranja + 300ml',price_cents:2550},{name:'Laranja + 500ml',price_cents:2750}]);
    expect(productSchema.safeParse({...product,addonCategoryIds:[randomUUID(),randomUUID(),randomUUID(),randomUUID()]}).success).toBe(false);
  }));
  it('refuses broken addon group links and regenerates nothing for an inactive category',()=>context('manager',async()=>{
    const flavors:{id:string}=await saveCategory(client,auth,store,{name:'Sabores',active:true,isAddon:true,addons:[{name:'Laranja',priceCents:0}]});
    const sizes:{id:string}=await saveCategory(client,auth,store,{name:'Tamanhos',active:true,isAddon:true,addons:[{name:'300ml',priceCents:0}]});
    const repeated:{id:string}=await saveCategory(client,auth,store,{name:'Extras',active:true,isAddon:true,addons:[{name:'Laranja',priceCents:0}]});
    const created=await saveProduct(client,auth,store,{...product,stockMode:'MADE_TO_ORDER',addonCategoryIds:[flavors.id,sizes.id]});
    const edit=(addonCategoryIds:string[])=>saveProduct(client,auth,store,{...product,stockMode:'MADE_TO_ORDER',addonCategoryIds},created!.id as string,created!.version as number);
    await expect(edit([flavors.id,flavors.id])).rejects.toMatchObject({statusCode:409});
    await expect(edit([flavors.id,sizes.id,flavors.id,randomUUID()])).rejects.toMatchObject({statusCode:409});
    await expect(edit([flavors.id,repeated.id])).rejects.toMatchObject({statusCode:409});
    // Vínculo para categoria de outra loja não existe na consulta desta unidade.
    await privileged("INSERT INTO commerce_categories(id,tenant_id,store_id,name,active,is_addon,addons) VALUES($1,$2,$3,'Alheia',true,true,$4::jsonb)",[randomUUID(),otherTenant,otherStore,'[{"name":"Outra","priceCents":0}]']);
    const foreign:string=(await privileged("SELECT id FROM commerce_categories WHERE store_id=$1",[otherStore])).rows[0]!.id;
    await expect(edit([foreign])).rejects.toMatchObject({statusCode:409});
    // Categoria vinculada desativada: o produto fica sem combinações e não pode ser arquivada.
    await privileged('UPDATE commerce_categories SET active=false WHERE id=$1',[sizes.id]);
    expect((await pg.query<{n:number}>('SELECT count(*)::int AS n FROM commerce_variants WHERE product_id=$1 AND active AND addon_keys IS NOT NULL',[created!.id as string])).rows[0]!.n).toBe(0);
    await expect(saveCategory(client,auth,store,{name:'Tamanhos',active:false,isAddon:true,addons:[{name:'300ml',priceCents:0}]},sizes.id,1)).rejects.toMatchObject({statusCode:409});
  }));
  it('keeps inline extras on stocked items after the made to order restriction',()=>context('manager',async()=>{
    const stocked=await saveProduct(client,auth,store,{...product,stockMode:'STOCKED',addons:[{name:'Canela',priceCents:150}]});
    const combos=(await pg.query<{name:string;price_cents:number}>('SELECT name,price_cents FROM commerce_variants WHERE product_id=$1 AND active AND addon_keys IS NOT NULL ORDER BY name',[stocked!.id as string])).rows;
    expect(combos).toEqual([{name:'Com Canela',price_cents:2650}]);
  }));
  it('prices free and paid extras together and carries the selected preparation into checkout',()=>context('manager',async()=>{
    const {id,v,checkout}=await checkoutFixture(true);
    const addons=[{name:'Molho',priceCents:0},{name:'Bacon',priceCents:300}];
    await saveProduct(client,auth,store,{...product,stockMode:'MADE_TO_ORDER',addons},v.productId,1);
    const listing=(await pg.query<{data:{data:Array<{addons:unknown;variants:Array<{id:string;addonKeys:string[]|null;priceCents:number}>}>}}>("SELECT commerce_public_products('loja-carrinho','',null,10,0) AS data")).rows[0]!.data.data[0]!;
    expect(listing.addons).toEqual(addons);
    expect(listing.variants.find(v=>v.addonKeys?.join()==='Molho')?.priceCents).toBe(2500);
    const both=listing.variants.find(v=>v.addonKeys?.length===2)!;expect(both.priceCents).toBe(2800);
    await setCart(id,v.id,0,2);
    await pg.query('SELECT commerce_cart_change_with_notes($1,$2,$3,2,3,$4,$5,false,$6)',[id,ownerHash,both.id,randomUUID(),requestHash({test:'extras'}),'Sem alface']);
    const order=await checkout(ownerHash,4);
    expect(order.subtotalCents).toBe(5600);
    expect(order.items[0]).toMatchObject({variantName:'Com Bacon + Molho',preparationNotes:'Sem alface'});
  }));
  it('uses company activity for new products without rewriting existing stock settings',()=>context('manager',async()=>{
    const existing=await saveProduct(client,auth,store,product);
    await pg.query("UPDATE companies SET business_activity='FOOD'");
    const food=await saveProduct(client,auth,store,{...product,sku:'LANCHE'});
    expect(food).toMatchObject({stockMode:'MADE_TO_ORDER',acceptsNotes:true});
    const beverage=await saveProduct(client,auth,store,{...product,sku:'BEBIDA',stockMode:'STOCKED',acceptsNotes:false});
    expect(beverage).toMatchObject({stockMode:'STOCKED',acceptsNotes:false});
    // Uma edição que não fala de observações mantém o que o produto já tinha.
    expect(await saveProduct(client,auth,store,product,existing!.id as string,1)).toMatchObject({stockMode:'STOCKED',acceptsNotes:true});
  }));
  it('lets any business accept item observations, and turn them off per product',()=>context('manager',async()=>{
    const accepts=await saveProduct(client,auth,store,{...product,acceptsNotes:true});
    expect(accepts).toMatchObject({acceptsNotes:true});
    const declined=await saveProduct(client,auth,store,{...product,acceptsNotes:false},accepts!.id as string,1);
    expect(declined).toMatchObject({acceptsNotes:false});
    expect(await saveProduct(client,auth,store,product,accepts!.id as string,declined!.version as number)).toMatchObject({acceptsNotes:false});
    expect(await saveProduct(client,auth,store,{...product,sku:'SEM-NOTA'})).toMatchObject({acceptsNotes:true});
  }));
  it('stores the note for the whole order, returns it to the customer and refuses a too long one',()=>context('manager',async()=>{
    const f=await approvalFixture();const first=await f.submit('  Deixar na portaria  ');
    expect(first.customerNotes).toBe('Deixar na portaria');
    // A observação faz parte do pedido repetido: a mesma requisição devolve o pedido como foi criado.
    expect((await f.submit('  Deixar na portaria  ')).id).toBe(first.id);
    // Repetir o mesmo carrinho com outra observação é recusado, como qualquer repetição divergente.
    await expect(f.submit('Outra observação')).rejects.toMatchObject({code:'23505'});
  }));
  it('refuses a note for the whole order above 500 characters',()=>context('manager',async()=>{
    const f=await approvalFixture();
    await expect(f.submit('a'.repeat(501))).rejects.toMatchObject({code:'22023'});
  }));
  it('keeps the order note empty when the customer sends none',()=>context('manager',async()=>{
    expect((await (await approvalFixture()).submit()).customerNotes).toBe('');
  }));
  it('keeps the nine argument checkout of the API published before the note working',()=>context('manager',async()=>{
    // Mesma chamada da API publicada antes da 0086: cria o pedido, sem observação.
    const f=await approvalFixture();
    const legacy=await pg.query<{data:TestOrder&{customerNotes:string}}>(
      'SELECT commerce_checkout_for_approval($1,$2,2,$3,$4,$5,$6,1,$7) AS data',[f.id,ownerHash,requestHash({approval:f.id,method:'PIX',note:null}),'DELIVERY',f.profile,f.profileVersion,'PIX']);
    expect(legacy.rows[0]!.data).toMatchObject({status:'WAITING_PAYMENT',customerNotes:''});
  }));
  it('persists preparation notes with cart ownership, optimistic locking and idempotent retries',()=>context('manager',async()=>{
    await pg.query("UPDATE companies SET business_activity='FOOD'");
    const {id,v}=await cartFixture();
    const write=async(notes:string|null,version:number,key=randomUUID(),hash=ownerHash)=>(await pg.query<{data:TestCart&{items:Array<{preparationNotes:string;acceptsNotes:boolean}>}}>(
      'SELECT commerce_cart_change_with_notes($1,$2,$3,2,$4,$5,$6,false,$7) AS data',[id,hash,v.id,version,key,requestHash({notes,version}),notes])).rows[0]!.data;
    const key=randomUUID();const saved=await write('Sem alface',1,key);
    expect(saved.items[0]).toMatchObject({preparationNotes:'Sem alface',acceptsNotes:true});
    expect(await write('Sem alface',1,key)).toEqual(saved);
    const changed=await write('Molho à parte',2);expect(changed.version).toBe(3);
    expect((await write('Sem alface',1,key)).items[0]?.preparationNotes).toBe('Molho à parte');
    // Quantity-only clients and explicit refresh must preserve the saved notes.
    expect((await write(null,3)).items[0]?.preparationNotes).toBe('Molho à parte');
    const read=await setCart(id,null,null,4,randomUUID(),true);
    expect(read.items[0]).toMatchObject({preparationNotes:'Molho à parte'});
    expect(read.subtotalCents).toBe(v.priceCents*2);
  }));
  for(const kind of ['owner','disabled','length','version'] as const)it(`rejects invalid preparation notes: ${kind}`,()=>context('manager',async()=>{
    if(kind!=='disabled')await pg.query("UPDATE companies SET business_activity='FOOD'");
    const {id,v}=await cartFixture();
    // Todo produto aceita observações agora; a loja desliga para este.
    if(kind==='disabled')await pg.query('UPDATE commerce_products SET accepts_notes=false WHERE id=$1',[v.productId]);
    await expect(pg.query('SELECT commerce_cart_change_with_notes($1,$2,$3,1,$4,$5,$6,false,$7)',
      [id,kind==='owner'?otherHash:ownerHash,v.id,kind==='version'?99:1,randomUUID(),requestHash({kind}),kind==='length'?'a'.repeat(501):'Sem alface']))
      .rejects.toMatchObject({code:kind==='owner'?'P0002':kind==='version'?'40001':'22023'});
  }));
  async function cartFixture(){
    const v=await stockFixture();await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:1,delta:10,kind:'ENTRY',reason:'Saldo do catálogo'});
    await saveStorefront(client,auth,store,{slug:'loja-carrinho',title:'Loja carrinho',description:'',published:true,expectedVersion:0});
    await pg.query('UPDATE commerce_products SET published=true WHERE id=$1',[v.productId]);
    const id=(await pg.query<{id:string}>("SELECT commerce_cart_open('loja-carrinho',$1) AS id",[ownerHash])).rows[0]!.id;return {id,v};
  }
  async function setCart(id:string,variant:string|null,quantity:number|null,version:number,key=randomUUID(),refresh=false,hash=ownerHash){
    return (await pg.query<{data:TestCart}>('SELECT commerce_cart_change($1,$2,$3,$4,$5,$6,$7,$8) AS data',[id,hash,variant,quantity,version,key,requestHash({variant,quantity,version,refresh}),refresh])).rows[0]!.data;
  }
  it('keeps a guest cart on the server and replays additions without doubling or reserving stock',()=>context('manager',async()=>{
    const {id,v}=await cartFixture(),key=randomUUID();const first=await setCart(id,v.id,2,1,key);
    expect(first.totalQuantity).toBe(2);expect(first.subtotalCents).toBe(v.priceCents*2);expect(first.version).toBe(2);
    expect(await setCart(id,v.id,2,1,key)).toEqual(first);expect((await readCart(id))?.items).toHaveLength(1);
    const opened=(await pg.query<{id:string}>("SELECT commerce_cart_open('loja-carrinho',$1) AS id",[ownerHash])).rows[0]!.id;expect(opened).toBe(id);
    expect((await pg.query<{reserved:number;on_hand:number}>('SELECT reserved,on_hand FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({reserved:0,on_hand:10});
    const publicData=JSON.stringify(first);for(const field of ['costCents','cost_cents','tenant_id','token_hash','sku'])expect(publicData).not.toContain(field);
  }));
  const publicProducts=async()=> (await pg.query<{data:{total:number;data:{stockMode:string;variants:{available:boolean}[]}[]}}>(
    "SELECT commerce_public_products('loja-carrinho','',NULL,20,0) AS data")).rows[0]!.data;
  it('keeps zero-stock products visible but allows production items in the cart without physical balance',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:2,delta:-10,kind:'EXIT',reason:'Esvaziar saldo de teste'});
    const stocked=await publicProducts();expect(stocked.total).toBe(1);expect(stocked.data[0]!.variants[0]!.available).toBe(false);
    const changed=await saveProduct(client,auth,store,{...product,stockMode:'MADE_TO_ORDER'},v.productId,1);
    expect(changed?.stockMode).toBe('MADE_TO_ORDER');
    const made=await publicProducts();expect(made.data[0]!.stockMode).toBe('MADE_TO_ORDER');expect(made.data[0]!.variants[0]!.available).toBe(true);
    const cart=await setCart(id,v.id,99,1);expect(cart.items[0]).toMatchObject({status:'AVAILABLE',maxQuantity:99});
    expect(cart.subtotalCents).toBe(v.priceCents*99);
    expect((await pg.query('SELECT on_hand,reserved FROM commerce_inventory_balances WHERE variant_id=$1',[v.id])).rows[0]).toEqual({on_hand:0,reserved:0});
    // A legacy client or an import omitting stockMode must preserve the manager choice.
    const preserved=await saveProduct(client,auth,store,product,v.productId,2);expect(preserved?.stockMode).toBe('MADE_TO_ORDER');
    await saveProduct(client,auth,store,{...product,stockMode:'STOCKED'},v.productId,3);
    expect((await readCart(id))!.items[0]).toMatchObject({status:'INSUFFICIENT_STOCK',maxQuantity:0});
    await expect(setCart(id,v.id,1,2)).rejects.toMatchObject({code:'23514'});
  }));
  it.each(['product','variant','category','store'])('still hides production items when %s is disabled',kind=>context('manager',async()=>{
    const {id,v}=await cartFixture();
    await saveProduct(client,auth,store,{...product,stockMode:'MADE_TO_ORDER'},v.productId,1);
    await setCart(id,v.id,1,1);
    if(kind==='product')await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[v.productId]);
    if(kind==='variant')await pg.query('UPDATE commerce_variants SET active=false WHERE id=$1',[v.id]);
    if(kind==='store')await pg.query('UPDATE commerce_storefronts SET published=false WHERE store_id=$1',[store]);
    if(kind==='category'){
      const category=await saveCategory(client,auth,store,{name:'Categoria arquivada',active:false});
      await pg.query('UPDATE commerce_products SET category_id=$2 WHERE id=$1',[v.productId,category.id]);
    }
    expect((await publicProducts()).total).toBe(0);expect((await readCart(id))!.items[0]!.status).toBe('UNAVAILABLE');
    await expect(setCart(id,v.id,2,2)).rejects.toMatchObject({code:'P0001'});
  }));
  it('accepts only known availability modes and defaults old product creations to stock',()=>context('manager',async()=>{
    expect(productSchema.safeParse({...product,stockMode:'UNLIMITED'}).success).toBe(false);
    expect((await saveProduct(client,auth,store,product))?.stockMode).toBe('STOCKED');
  }));
  it('does not reveal carts by guessed ID or allow a token from another guest',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await setCart(id,v.id,1,1);expect(await readCart(id,otherHash)).toBeNull();
    await expect(setCart(id,v.id,2,2,randomUUID(),false,otherHash)).rejects.toMatchObject({code:'P0002'});
  }));
  it('rejects stale changes instead of overwriting another tab',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await setCart(id,v.id,2,1);await expect(setCart(id,v.id,3,1)).rejects.toMatchObject({code:'40001'});
  }));
  it('rejects reuse of a mutation key with another quantity',()=>context('manager',async()=>{
    const {id,v}=await cartFixture(),key=randomUUID();await setCart(id,v.id,2,1,key);await expect(setCart(id,v.id,3,1,key)).rejects.toMatchObject({code:'23505'});
  }));
  it('recalculates current prices and retains items after stock falls or publication is removed',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await setCart(id,v.id,2,1);
    await pg.query('UPDATE commerce_variants SET price_cents=3100 WHERE id=$1',[v.id]);
    const repriced=(await readCart(id))!;expect(repriced.subtotalCents).toBe(6200);expect(repriced.items[0]!.priceChanged).toBe(true);
    await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:2,delta:-9,kind:'LOSS',reason:'Avaria no estoque'});
    expect((await readCart(id))!.items[0]!.status).toBe('INSUFFICIENT_STOCK');
    await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[v.productId]);
    const unavailable=(await readCart(id))!;expect(unavailable.items).toHaveLength(1);expect(unavailable.items[0]!.status).toBe('UNAVAILABLE');
    expect((await setCart(id,v.id,0,2)).items).toEqual([]);
  }));
  it('supports explicit review without discarding lines after 30 days',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await setCart(id,v.id,2,1);await pg.exec('RESET ROLE');await pg.query("UPDATE commerce_guest_carts SET expires_at=now()-interval '1 day' WHERE id=$1",[id]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    expect((await readCart(id))?.expired).toBe(true);const renewed=await setCart(id,null,null,2,randomUUID(),true);expect(renewed.expired).toBe(false);expect(renewed.items[0]!.quantity).toBe(2);
  }));
  it('rejects unavailable quantities and variants belonging to another store',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await expect(setCart(id,v.id,11,1)).rejects.toMatchObject({code:'23514'});
  }));
  it('requires public product eligibility even when an internal variant ID is known',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await pg.query('UPDATE commerce_products SET published=false WHERE id=$1',[v.productId]);await expect(setCart(id,v.id,1,1)).rejects.toMatchObject({code:'P0001'});
  }));
  it('separates carts and variants by store even for the same guest device',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await pg.exec('RESET ROLE');
    await pg.query("INSERT INTO commerce_storefronts(tenant_id,store_id,slug,title,published) VALUES($1,$2,'loja-irma','Loja irmã',true)",[tenant,sibling]);
    const otherProduct=(await pg.query<{id:string}>("INSERT INTO commerce_products(tenant_id,store_id,name,sku,price_cents,cost_cents,active,published) VALUES($1,$2,'Outro produto','OUTRO',2000,1000,true,true) RETURNING id",[tenant,sibling])).rows[0]!.id;
    const otherVariant=(await pg.query<{id:string}>('SELECT id FROM commerce_variants WHERE product_id=$1',[otherProduct])).rows[0]!.id;
    await pg.query('UPDATE commerce_inventory_balances SET on_hand=10 WHERE variant_id=$1',[otherVariant]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    const otherCart=(await pg.query<{id:string}>("SELECT commerce_cart_open('loja-irma',$1) AS id",[otherHash])).rows[0]!.id;
    expect(otherCart).not.toBe(id);await setCart(id,v.id,1,1);expect((await readCart(otherCart,otherHash))?.items).toEqual([]);
    await expect(setCart(id,otherVariant,1,2)).rejects.toMatchObject({code:'P0001'});
  }));
  it('keeps carts recoverable when the storefront is hidden',()=>context('manager',async()=>{
    const {id,v}=await cartFixture();await setCart(id,v.id,1,1);await pg.query('UPDATE commerce_storefronts SET published=false WHERE store_id=$1',[store]);
    const hidden=(await readCart(id))!;expect(hidden.storeAvailable).toBe(false);expect(hidden.items).toHaveLength(1);expect(hidden.items[0]!.status).toBe('UNAVAILABLE');
  }));
  it('denies direct runtime reads of guest credentials and all cart tables',()=>context('manager',async()=>{
    await expect(pg.query('SELECT * FROM commerce_guest_carts')).rejects.toMatchObject({code:'42501'});
  }));
  const importOptions:ImportOptions=importOptionsSchema.parse({mapping:{sku:0,name:1,price:2,stock:3,category:4},matchKey:'sku',mode:'upsert'});
  async function importFixture(rows=[['NOVO','Produto novo','29,90','10','Bebidas']]){
    return (await pg.query<{id:string}>(`INSERT INTO commerce_import_jobs(tenant_id,store_id,file_name,file_hash,source,created_by) VALUES($1,$2,'catalogo.csv',$3,$4,$5) RETURNING id`,[tenant,store,randomUUID(),JSON.stringify({columns:['SKU','Nome','Preço','Estoque','Categoria'],rows}),manager])).rows[0]!.id;
  }
  it('previews without changing products and atomically imports stock, categories and drafts once',()=>context('manager',async()=>{
    const id=await importFixture(),preview=await previewImport(client,store,id,importOptions);
    expect((await pg.query('SELECT id FROM commerce_products')).rows).toHaveLength(0);expect(preview.preview?.[0]?.action).toBe('INSERT');
    const applied=await applyImport(client,auth,store,id,preview.previewToken!,'Carga inicial conferida');expect(applied.result).toEqual({inserted:1,updated:0,ignored:0,errors:0});
    const replay=await applyImport(client,auth,store,id,preview.previewToken!,'Repetição após timeout');expect(replay.result).toEqual(applied.result);
    expect((await pg.query<{published:boolean}>('SELECT published FROM commerce_products')).rows).toEqual([{published:false}]);
    expect((await pg.query<{on_hand:number}>('SELECT on_hand FROM commerce_inventory_balances')).rows).toEqual([{on_hand:10}]);
    expect((await pg.query('SELECT id FROM commerce_inventory_movements')).rows).toHaveLength(1);
    expect((await pg.query('SELECT id FROM commerce_categories')).rows).toHaveLength(1);
  }));
  it('rejects invalid rows until explicitly ignored, without partial catalog writes',()=>context('manager',async()=>{
    const id=await importFixture([['SKU1','Bom produto','10,00','4','Grupo'],['SKU2','Ruim','-1','4','Grupo']]);
    const preview=await previewImport(client,store,id,importOptions);expect(preview.preview?.map(r=>r.action)).toEqual(['INSERT','ERROR']);
    await expect(applyImport(client,auth,store,id,preview.previewToken!,'Conferência teste')).rejects.toMatchObject({statusCode:409});
    expect((await pg.query('SELECT id FROM commerce_products')).rows).toHaveLength(0);
    const corrected=await previewImport(client,store,id,{...importOptions,skipRows:[3]});
    const result=await applyImport(client,auth,store,id,corrected.previewToken!,'Ignorar linha inválida');expect(result.result?.inserted).toBe(1);expect(result.result?.ignored).toBe(1);
  }));
  it('requires a fresh preview after concurrent product or inventory changes',()=>context('manager',async()=>{
    const p=await saveProduct(client,auth,store,{...product,sku:'NOVO'}),id=await importFixture(),preview=await previewImport(client,store,id,importOptions);
    await saveProduct(client,auth,store,{...product,sku:'NOVO',priceCents:5000},String(p!.id),1);
    await expect(applyImport(client,auth,store,id,preview.previewToken!,'Carga conferida')).rejects.toMatchObject({statusCode:409});
    const next=await previewImport(client,store,id,importOptions);const variant=(await pg.query<{id:string}>('SELECT id FROM commerce_variants WHERE product_id=$1',[p!.id])).rows[0]!;
    await adjustInventory(client,auth,store,{variantId:variant.id,expectedVersion:1,delta:2,kind:'ENTRY',reason:'Entrada concorrente'});
    await expect(applyImport(client,auth,store,id,next.previewToken!,'Carga conferida')).rejects.toMatchObject({statusCode:409});
  }));
  it('matches barcodes, preserves unmapped fields and reports duplicate codes',()=>context('manager',async()=>{
    const p=await saveProduct(client,auth,store,{...product,barcode:'0001234567890'});
    const id=await importFixture([['NOVO','Nome atualizado','19,99','0001234567890',''],['DUP','Duplicado','20','0001234567890','']]);
    const options={...importOptions,mapping:{sku:0,name:1,price:2,barcode:3},matchKey:'barcode' as const};
    const preview=await previewImport(client,store,id,options);expect(preview.preview?.[0]?.productId).toBe(p!.id);expect(preview.preview?.[0]?.input?.costCents).toBe(1000);expect(preview.preview?.[1]?.action).toBe('ERROR');
    const fixed=await previewImport(client,store,id,{...options,skipRows:[3]});await applyImport(client,auth,store,id,fixed.previewToken!,'Revisão por código');
    expect((await pg.query<{sku:string;barcode:string}>('SELECT sku,barcode FROM commerce_products')).rows).toEqual([{sku:'NOVO',barcode:'0001234567890'}]);
  }));
  it('limits imports to the authorized unit and prevents hash duplication',()=>context('manager',async()=>{
    const id=await importFixture();await expect(loadImport(client,sibling,id)).rejects.toMatchObject({statusCode:404});await expect(loadImport(client,otherStore,id)).rejects.toMatchObject({statusCode:404});
    await expect(pg.query(`INSERT INTO commerce_import_jobs(tenant_id,store_id,file_name,file_hash,source,created_by) SELECT tenant_id,store_id,file_name,file_hash,source,created_by FROM commerce_import_jobs WHERE id=$1`,[id])).rejects.toMatchObject({code:'23505'});
  }));
  it('supports insert-only and update-only modes without silently creating skipped products',()=>context('manager',async()=>{
    await saveProduct(client,auth,store,{...product,sku:'NOVO'});const id=await importFixture([['NOVO','Existente','12,00','4','Bebidas'],['OUTRO','Novo produto','13,00','2','Bebidas']]);
    const insert=await previewImport(client,store,id,{...importOptions,mode:'insert'});expect(insert.preview?.map(r=>r.action)).toEqual(['IGNORE','INSERT']);
    const update=await previewImport(client,store,id,{...importOptions,mode:'update'});expect(update.preview?.map(r=>r.action)).toEqual(['UPDATE','IGNORE']);
    await applyImport(client,auth,store,id,update.previewToken!,'Atualização conferida');expect((await pg.query('SELECT id FROM commerce_products')).rows).toHaveLength(1);
  }));
  it('rejects expired and superseded previews and reused mapped columns',()=>context('manager',async()=>{
    const id=await importFixture(),first=await previewImport(client,store,id,importOptions);
    const second=await previewImport(client,store,id,importOptions);await expect(applyImport(client,auth,store,id,first.previewToken!,'Teste de versão')).rejects.toMatchObject({statusCode:409});
    await pg.query("UPDATE commerce_import_jobs SET preview_expires_at=now()-interval '1 minute' WHERE id=$1",[id]);
    await expect(applyImport(client,auth,store,id,second.previewToken!,'Teste de expiração')).rejects.toMatchObject({statusCode:409});
    await expect(previewImport(client,store,id,{...importOptions,mapping:{sku:0,name:0,price:2}})).rejects.toMatchObject({statusCode:409});
  }));
  it('rolls back the whole batch if persistence fails after the first product',async()=>{
    await expect(context('manager',async()=>{
      const id=await importFixture([['ATOMIC1','Produto um','10','2','Grupo'],['ATOMIC2','Produto dois','10','2','Grupo']]),preview=await previewImport(client,store,id,importOptions);
      let inserts=0;const failing={query:async(sql:string,values?:unknown[])=>{if(sql.includes('INSERT INTO commerce_products(')&&++inserts===2)throw new Error('Simulated DB failure');return client.query(sql,values);}} as unknown as PoolClient;
      await applyImport(failing,auth,store,id,preview.previewToken!,'Teste atômico');
    })).rejects.toThrow('Simulated DB failure');
    expect((await pg.query("SELECT id FROM commerce_products WHERE sku LIKE 'ATOMIC%'")).rows).toHaveLength(0);
  });
  it('denies courier access to imports and image metadata',()=>context('courier',async()=>{
    expect((await pg.query('SELECT * FROM commerce_import_jobs')).rows).toEqual([]);expect((await pg.query('SELECT * FROM commerce_product_images')).rows).toEqual([]);
    await expect(importFixture()).rejects.toMatchObject({code:'42501'});
  }));
  it('public images require published product/store and expose no storage keys in listings',()=>context('manager',async()=>{
    const p=await saveProduct(client,auth,store,product),id=randomUUID();
    await pg.query(`INSERT INTO commerce_product_images(id,tenant_id,store_id,product_id,object_key,thumbnail_key,checksum,alt,width,height,bytes,created_by) VALUES($1,$2,$3,$4,'private/full.webp','private/thumb.webp','hash','Foto teste',100,100,100,$5)`,[id,tenant,store,p!.id,manager]);
    await saveStorefront(client,auth,store,{slug:'loja-fotos',title:'Loja fotos',description:'',published:true,expectedVersion:0});
    const key=async()=>(await pg.query<{key:string|null}>("SELECT commerce_public_image('loja-fotos',$1,false) AS key",[id])).rows[0]!.key;
    expect(await key()).toBeNull();await pg.query('UPDATE commerce_products SET published=true WHERE id=$1',[p!.id]);expect(await key()).toBe('private/full.webp');
    const data=(await pg.query<{data:unknown}>("SELECT commerce_public_products('loja-fotos','',NULL,20,0) AS data")).rows[0]!.data;
    expect(JSON.stringify(data)).toContain('Foto teste');expect(JSON.stringify(data)).not.toContain('private/');
    await pg.query('UPDATE commerce_product_images SET archived=true WHERE id=$1',[id]);expect(await key()).toBeNull();
  }));
  it('creates and updates products without rounding prices',()=>context('manager',async()=>{
    const category=await saveCategory(client,auth,store,{name:'Bebidas',active:true});
    const created=await saveProduct(client,auth,store,{...product,categoryId:category.id as string});
    expect(created?.priceCents).toBe(2500);expect(created?.categoryName).toBe('Bebidas');
    const updated=await saveProduct(client,auth,store,{...product,priceCents:2599},created!.id as string,1);
    expect(updated?.version).toBe(2);expect(updated?.priceCents).toBe(2599);
    await expect(saveProduct(client,auth,store,product,created!.id as string,1)).rejects.toMatchObject({code:'VERSION_CONFLICT'});
  }));
  it('archives without deleting and prevents SKU duplicates',()=>context('manager',async()=>{
    const created=await saveProduct(client,auth,store,product);
    await saveProduct(client,auth,store,{...product,active:false},created!.id as string,1);
    expect((await pg.query<{active:boolean}>('SELECT active FROM commerce_products')).rows[0]!.active).toBe(false);
    await expect(saveProduct(client,auth,store,{...product,sku:'cafe'})).rejects.toMatchObject({code:'23505'});
  }));
  it('denies another tenant and another store in the same tenant',()=>context('manager',async()=>{
    await expect(saveProduct(client,auth,otherStore,product)).rejects.toMatchObject({statusCode:404});
    await expect(saveProduct(client,auth,sibling,product)).rejects.toMatchObject({statusCode:404});
  }));
  for(const role of ['courier','operator'] as const)it(`denies ${role} even with operational store access`,()=>context(role,async()=>{
    await expect(saveProduct(client,auth,store,product)).rejects.toMatchObject({statusCode:404});
    expect((await pg.query('SELECT * FROM commerce_products')).rows).toHaveLength(0);
  }));
  it('rejects forged tenant at the RLS boundary',()=>context('manager',async()=>{
    await expect(pg.query('INSERT INTO commerce_categories(tenant_id,store_id,name) VALUES($1,$2,$3)',[otherTenant,store,'Forjada'])).rejects.toMatchObject({code:'42501'});
  }));
  it('cannot associate a category from another store',async()=>{
    const category=randomUUID();await pg.query('INSERT INTO commerce_categories(id,tenant_id,store_id,name) VALUES($1,$2,$3,$4)',[category,tenant,sibling,'Outra']);
    await context('manager',async()=>{await expect(saveProduct(client,auth,store,{...product,categoryId:category})).rejects.toMatchObject({statusCode:409});});
  });
  it('replays an idempotent write without a second product',()=>context('manager',async()=>{
    const execute=async()=>({statusCode:200,body:await saveProduct(client,auth,store,product)});
    const first=await withIdempotency(client,auth,'same-key-123','catalog.create',product,execute);
    const replay=await withIdempotency(client,auth,'same-key-123','catalog.create',product,execute);
    expect(replay.body).toEqual(first.body);expect(replay.replayed).toBe(true);
    expect((await pg.query('SELECT id FROM commerce_products')).rows).toHaveLength(1);
    await expect(withIdempotency(client,auth,'same-key-123','catalog.create',{...product,priceCents:1},execute)).rejects.toMatchObject({statusCode:409});
  }));
  it('keeps subscribed prices immutable across plan versions and prevents overlaps',()=>context('master',async()=>{
    const first=await createPlanVersion(client,master,plan);
    const input={planVersionId:first!.id as string,startsAt:'2026-01-01T00:00:00Z',endsAt:'2099-01-01T00:00:00Z',reason:'Contratação para teste'};
    const subscribed=await subscribeStore(client,master,store,input);
    const next=await createPlanVersion(client,master,{...plan,expectedVersion:1,monthlyPriceCents:199000});
    expect(next?.version).toBe(2);
    expect((await pg.query<{monthly_price_cents:number}>('SELECT monthly_price_cents FROM live_plan_versions WHERE id=$1',[first!.id])).rows[0]!.monthly_price_cents).toBe(149000);
    await expect(subscribeStore(client,master,store,{...input,planVersionId:next!.id as string})).rejects.toMatchObject({statusCode:409});
    await cancelSubscription(client,master,subscribed!.id as string,1,'Cancelamento solicitado');
    await expect(subscribeStore(client,master,store,{...input,planVersionId:next!.id as string})).resolves.toMatchObject({monthlyPriceCents:199000});
  }));
  it('manager cannot grant a live subscription or create a global plan',()=>context('manager',async()=>{
    await expect(createPlanVersion(client,master,plan)).rejects.toMatchObject({code:'42501'});
  }));
  it('database denies changes to price fields of an existing version',()=>context('master',async()=>{
    const row=await createPlanVersion(client,master,plan);
    await expect(pg.query('UPDATE live_plan_versions SET monthly_price_cents=1 WHERE id=$1',[row!.id])).rejects.toMatchObject({code:'42501'});
  }));
  it('exposes only contracted terms for an authorized store, never sibling or other tenant contracts',async()=>{
    let planId='';
    await context('master',async()=>{
      const created=await createPlanVersion(client,master,{...plan,code:'SCOPE'});planId=created!.id as string;
      for(const unit of [store,sibling,otherStore])await subscribeStore(client,master,unit,{planVersionId:planId,startsAt:'2026-01-01T00:00:00Z',endsAt:'2099-01-01T00:00:00Z',reason:'Isolamento por unidade'});
    },true);
    await context('manager',async()=>{
      const visible=await client.query(subscriptionSelect);expect(visible.rows).toHaveLength(1);expect(visible.rows[0].storeId).toBe(store);
      expect((await pg.query('SELECT id FROM live_plan_versions')).rows).toHaveLength(1);
      await expect(pg.query(`INSERT INTO store_live_subscriptions(tenant_id,store_id,plan_version_id,starts_at,ends_at,reason,created_by)
        VALUES($1,$2,$3,'2100-01-01','2100-02-01','Auto contratação',$4)`,[tenant,store,planId,masterId])).rejects.toMatchObject({code:'42501'});
    });
    await context('courier',async()=>{expect((await client.query(subscriptionSelect)).rows).toHaveLength(0);expect((await pg.query('SELECT id FROM live_plan_versions')).rows).toHaveLength(0);});
  });
  it('validates integer money, confirmed limits, payload ownership and dates',()=>{
    expect(productSchema.safeParse({...product,priceCents:0.1}).success).toBe(false);
    expect(productSchema.safeParse({...product,tenantId:otherTenant}).success).toBe(false);
    expect(planSchema.safeParse({...plan,maxDurationMinutes:121}).success).toBe(false);
    expect(planSchema.safeParse({...plan,maxConcurrentViewers:201}).success).toBe(false);
    expect(subscriptionSchema.safeParse({planVersionId:randomUUID(),startsAt:'2026-11-02T00:00:00Z',endsAt:'2026-11-01T00:00:00Z',reason:'Teste válido'}).success).toBe(false);
  });
  async function stockFixture(){
    const created=await saveProduct(client,auth,store,product);
    return (await client.query<import('./inventory.service.js').VariantRow>(`${variantSelect} WHERE v.product_id=$1`,[created!.id])).rows[0]!;
  }
  it('creates a default variant and a zero balance without publishing',()=>context('manager',async()=>{
    const v=await stockFixture();expect(v.onHand).toBe(0);expect(v.reserved).toBe(0);expect(v.isDefault).toBe(true);
    expect((await pg.query<{published:boolean}>('SELECT published FROM commerce_products')).rows[0]!.published).toBe(false);
    await saveProduct(client,auth,store,{...product,priceCents:2999},v.productId,1);
    expect((await client.query(`${variantSelect} WHERE v.id=$1`,[v.id])).rows[0]!.priceCents).toBe(2999);
  }));
  it('creates independent variants and archives without discarding their stock',()=>context('manager',async()=>{
    const v=await stockFixture();const input={name:'Azul / M',sku:'CAM-A-M',attributes:{color:'Azul',size:'M'},priceCents:3500,costCents:1500,minimumStock:2,active:true};
    const created=await saveVariant(client,auth,store,v.productId,input);
    await adjustInventory(client,auth,store,{variantId:created!.id,expectedVersion:1,delta:5,kind:'ENTRY',reason:'Estoque inicial'});
    const archived=await saveVariant(client,auth,store,v.productId,{...input,active:false},created!.id,1);
    expect(archived!.onHand).toBe(5);expect(archived!.active).toBe(false);
    await expect(saveVariant(client,auth,sibling,v.productId,input)).rejects.toMatchObject({statusCode:404});
  }));
  it('keeps movements consistent and replays stock adjustment only once',()=>context('manager',async()=>{
    const v=await stockFixture();const input={variantId:v.id,expectedVersion:1,delta:7,kind:'ENTRY' as const,reason:'Recebimento de compra'};
    const run=async()=>({statusCode:200,body:await adjustInventory(client,auth,store,input)});
    const first=await withIdempotency(client,auth,'stock-adjustment-test','inventory',input,run);
    const replay=await withIdempotency(client,auth,'stock-adjustment-test','inventory',input,run);
    expect(replay.replayed).toBe(true);expect(replay.body).toEqual(first.body);
    const next=await adjustInventory(client,auth,store,{...input,expectedVersion:2,delta:-2,kind:'LOSS',reason:'Avaria no transporte'});
    expect(next.onHand).toBe(5);expect(next.stockVersion).toBe(3);
    const moves=(await pg.query<{delta:number}>('SELECT delta FROM commerce_inventory_movements')).rows;
    expect(moves.length).toBe(2);expect(moves.reduce((sum,m)=>sum+m.delta,0)).toBe(5);
  }));
  it('rejects stale stock updates',()=>context('manager',async()=>{
    const v=await stockFixture();const input={variantId:v.id,expectedVersion:1,delta:5,kind:'ENTRY' as const,reason:'Entrada inicial'};
    await adjustInventory(client,auth,store,input);
    await expect(adjustInventory(client,auth,store,input)).rejects.toMatchObject({code:'VERSION_CONFLICT'});
  }));
  it('rejects stock below reserved quantities',()=>context('manager',async()=>{
    const v=await stockFixture();await expect(adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:1,delta:-1,kind:'EXIT',reason:'Saída sem saldo'})).rejects.toMatchObject({statusCode:409});
  }));
  it('cannot bypass immutable stock ledger with a direct balance update',()=>context('manager',async()=>{
    const v=await stockFixture();await expect(pg.query('UPDATE commerce_inventory_balances SET on_hand=100 WHERE variant_id=$1',[v.id])).rejects.toMatchObject({code:'42501'});
  }));
  it('cannot rewrite inventory movement history',()=>context('manager',async()=>{
    const v=await stockFixture();await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:1,delta:3,kind:'ENTRY',reason:'Estoque contado'});
    await expect(pg.query("UPDATE commerce_inventory_movements SET reason='Outra razão'")).rejects.toMatchObject({code:'42501'});
  }));
  it('denies adjustment by courier even through the database function',()=>context('courier',async()=>{
    await expect(pg.query("SELECT commerce_adjust_inventory($1,$2,1,1,'ENTRY','Tentativa inválida')",[randomUUID(),store])).rejects.toMatchObject({code:'42501'});
  }));
  it('scopes logo edits and only serves identity for an active published storefront',()=>context('manager',async()=>{
    await saveStorefront(client,auth,store,{slug:'loja-identidade',title:'Loja identidade',description:'',published:true,expectedVersion:0});
    await pg.query("UPDATE commerce_storefronts SET logo_key='private/store-logo.webp',logo_version=1 WHERE store_id=$1",[store]);
    expect((await pg.query<{key:string}>("SELECT commerce_public_logo('loja-identidade') AS key")).rows[0]!.key).toBe('private/store-logo.webp');
    const projection=(await pg.query<{data:Record<string,unknown>}>("SELECT commerce_public_store('loja-identidade') AS data")).rows[0]!.data;
    expect(projection.logoVersion).toBe(1);expect(JSON.stringify(projection)).not.toContain('private/');
    await pg.query("SELECT set_config('app.tenant_id',$1,true)",[otherTenant]);
    expect((await pg.query("UPDATE commerce_storefronts SET logo_key='malicious' WHERE store_id=$1 RETURNING store_id",[store])).rows).toHaveLength(0);
    await pg.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
    await pg.query('UPDATE commerce_storefronts SET published=false WHERE store_id=$1',[store]);
    expect((await pg.query<{key:string|null}>("SELECT commerce_public_logo('loja-identidade') AS key")).rows[0]!.key).toBeNull();
  }));
  it('publishes only explicit active items and removes them immediately on unpublish',()=>context('manager',async()=>{
    const v=await stockFixture();const settings={slug:'loja-de-teste',title:'Catálogo teste',description:'Descrição pública',published:false,expectedVersion:0};
    await saveStorefront(client,auth,store,settings);
    expect((await pg.query<{data:unknown}>('SELECT commerce_public_store($1) AS data',[settings.slug])).rows[0]!.data).toBeNull();
    await saveStorefront(client,auth,store,{...settings,published:true,expectedVersion:1});
    expect((await pg.query<{data:{total:number}}>("SELECT commerce_public_products($1,'',NULL,20,0) AS data",[settings.slug])).rows[0]!.data.total).toBe(0);
    await pg.query('UPDATE commerce_products SET published=true WHERE id=$1',[v.productId]);
    const visible=(await pg.query<{data:{data:Array<Record<string,unknown>>;total:number}}>("SELECT commerce_public_products($1,'',NULL,20,0) AS data",[settings.slug])).rows[0]!.data;
    expect(visible.total).toBe(1);const serialized=JSON.stringify(visible);
    for(const field of ['costCents','cost_cents','tenantId','storeId','onHand','reserved','sku','actor'])expect(serialized).not.toContain(field);
    await saveStorefront(client,auth,store,{...settings,published:false,expectedVersion:2});
    expect((await pg.query<{data:{total:number}}>("SELECT commerce_public_products($1,'',NULL,20,0) AS data",[settings.slug])).rows[0]!.data.total).toBe(0);
  }));
  it('allows anonymous projections without access to the private variant tables',()=>context('manager',async()=>{
    const v=await stockFixture();await saveStorefront(client,auth,store,{slug:'catalogo-publico',title:'Loja pública',description:'',published:true,expectedVersion:0});
    await pg.query('UPDATE commerce_products SET published=true WHERE id=$1',[v.productId]);
    await pg.query("SELECT set_config('app.user_id','',true),set_config('app.tenant_id','',true)");
    expect((await pg.query('SELECT * FROM commerce_variants')).rows).toHaveLength(0);
    expect((await pg.query<{data:{total:number}}>("SELECT commerce_public_products('catalogo-publico','',NULL,20,0) AS data")).rows[0]!.data.total).toBe(1);
  }));
  it('hides archived products, categories and variants and does not leak private attributes',()=>context('manager',async()=>{
    const category=await saveCategory(client,auth,store,{name:'Categoria pública',active:true});
    const p=await saveProduct(client,auth,store,{...product,categoryId:String(category.id)});
    await saveStorefront(client,auth,store,{slug:'catalogo-filtrado',title:'Loja filtrada',description:'',published:true,expectedVersion:0});
    await pg.query('UPDATE commerce_products SET published=true WHERE id=$1',[p!.id]);
    const read=async()=>(await pg.query<{data:{total:number;data:unknown[]}}>("SELECT commerce_public_products('catalogo-filtrado','',NULL,20,0) AS data")).rows[0]!.data;
    await pg.query(`UPDATE commerce_variants SET attributes='{"color":"Azul","internalNote":"Private test data"}'::jsonb WHERE product_id=$1`,[p!.id]);
    expect(JSON.stringify(await read())).not.toContain('Private test data');expect((await read()).total).toBe(1);
    await pg.query('UPDATE commerce_categories SET active=false WHERE id=$1',[category.id]);expect((await read()).total).toBe(0);
    await pg.query('UPDATE commerce_categories SET active=true WHERE id=$1',[category.id]);
    await pg.query('UPDATE commerce_products SET active=false WHERE id=$1',[p!.id]);expect((await read()).total).toBe(0);
    await pg.query('UPDATE commerce_products SET active=true WHERE id=$1',[p!.id]);
    await pg.query('UPDATE commerce_variants SET active=false WHERE product_id=$1',[p!.id]);expect((await read()).total).toBe(0);
    expect((await pg.query<{data:{categories:unknown[]}}>("SELECT commerce_public_store('catalogo-filtrado') AS data")).rows[0]!.data.categories).toEqual([]);
  }));
  it('blocks reserved inventory depletion even with a valid physical balance',()=>context('manager',async()=>{
    const v=await stockFixture();await adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:1,delta:10,kind:'ENTRY',reason:'Contagem física'});
    // Fixture simulates a future reservation service; runtime itself cannot do this update.
    await pg.exec('RESET ROLE');await pg.query('UPDATE commerce_inventory_balances SET reserved=8 WHERE variant_id=$1',[v.id]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    await expect(adjustInventory(client,auth,store,{variantId:v.id,expectedVersion:2,delta:-3,kind:'EXIT',reason:'Saída de teste'})).rejects.toMatchObject({statusCode:409});
  }));
  it('removes the public catalog when its store is suspended',()=>context('manager',async()=>{
    await stockFixture();await saveStorefront(client,auth,store,{slug:'loja-suspensa',title:'Loja suspensa',description:'',published:true,expectedVersion:0});
    await pg.exec('RESET ROLE');await pg.query("UPDATE stores SET status='SUSPENDED' WHERE id=$1",[store]);await pg.exec('SET LOCAL ROLE rastreia_runtime');
    expect((await pg.query<{data:unknown}>("SELECT commerce_public_store('loja-suspensa') AS data")).rows[0]!.data).toBeNull();
  }));
  it('keeps storefront slugs stable and validates manual adjustments',()=>context('manager',async()=>{
    const settings={slug:'loja-estavel',title:'Loja teste',description:'',published:false,expectedVersion:0};await saveStorefront(client,auth,store,settings);
    await expect(saveStorefront(client,auth,store,{...settings,slug:'outro-link',expectedVersion:1})).rejects.toMatchObject({statusCode:409});
    const input={variantId:randomUUID(),expectedVersion:1,delta:1,kind:'ENTRY',reason:'Entrada teste',confirmationPassword:'senha-de-teste'};
    expect(adjustmentSchema.safeParse({...input,delta:0}).success).toBe(false);
    expect(adjustmentSchema.safeParse({...input,delta:-1}).success).toBe(false);
    expect(adjustmentSchema.safeParse({...input,delta:1.5}).success).toBe(false);
  }));
  it('runs create, add, retry, recovery and removal through HTTP with the real SQL cart functions',async()=>{
    const {v}=await context('manager',()=>cartFixture(),true);
    const app=Fastify();app.setErrorHandler((error,_req,reply)=>{const e=error as Error&{statusCode?:number};reply.code(error instanceof ZodError?422:e.statusCode??500).send({message:e.message});});
    const db={connect:async()=>({query:client.query.bind(client),release:()=>{}})} as unknown as Database;
    await cartRoutes(app,db);const headers={'x-commerce-cart-token':'c'.repeat(43),'idempotency-key':'http-cart-create'};
    try{
      const created=await app.inject({method:'POST',url:'/public/commerce/stores/loja-carrinho/carts',headers,payload:{}});expect(created.statusCode).toBe(200);
      const cartId=created.json().id as string,path=`/public/commerce/carts/${cartId}/items/${v.id}`;
      const request={method:'PUT' as const,url:path,headers:{...headers,'idempotency-key':'http-cart-first-add'},payload:{quantity:2,expectedVersion:1}};
      const first=await app.inject(request),retry=await app.inject(request);expect(first.statusCode).toBe(200);expect(retry.json()).toEqual(first.json());expect(first.json().subtotalCents).toBe(v.priceCents*2);
      const restored=await app.inject({url:`/public/commerce/carts/${cartId}`,headers});expect(restored.json().totalQuantity).toBe(2);
      expect((await app.inject({url:`/public/commerce/carts/${cartId}`,headers:{'x-commerce-cart-token':'d'.repeat(43)}})).statusCode).toBe(404);
      const removed=await app.inject({...request,headers:{...headers,'idempotency-key':'http-cart-remove'},payload:{quantity:0,expectedVersion:2}});expect(removed.statusCode).toBe(200);expect(removed.json().items).toEqual([]);
    }finally{await app.close();}
  });
});
