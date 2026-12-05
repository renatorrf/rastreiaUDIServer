import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../../database/pool.js';
import type { AppEnv } from '../../config/env.js';
import { customerAccountRoutes } from './customer-account.routes.js';
import { signInCustomer } from '../auth/identity.service.js';
import { AppError } from '../../shared/errors.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

// Real PostgreSQL in memory; never reads .env or touches the deployed database.
describe('customer self-registration and address book', () => {
  let pg: PGlite; let database: Database; let app: FastifyInstance;
  const tenant=randomUUID(),otherTenant=randomUUID(),store=randomUUID(),otherStore=randomUUID();
  const env={TRACKING_TOKEN_PEPPER:'isolated-test-pepper',JWT_ACCESS_SECRET:'isolated-access-secret',JWT_REFRESH_SECRET:'isolated-refresh-secret',
    ACCESS_TOKEN_TTL_SECONDS:900,REFRESH_TOKEN_TTL_SECONDS:86400} as AppEnv;
  const address={label:'Casa',recipientName:'Ana Souza',addressLine:'Avenida Brasil',addressNumber:'2662',complement:'apto 12',neighborhood:'Centro',
    city:'Uberlândia',state:'mg',postalCode:'38400000',latitude:-18.9,longitude:-48.2};
  const signUp=(whatsapp:string,over:Record<string,unknown>={})=>app.inject({method:'POST',url:'/public/customers/sign-up',
    payload:{storeSlug:'loja-teste',firstName:'Ana',lastName:'Souza',whatsapp,password:'Ab3Def7H',consent:true,address,...over}});
  const bearer=(token:string)=>({authorization:`Bearer ${token}`});
  const labels=async(token:string)=>{const body=(await app.inject({method:'GET',url:'/customer/addresses',headers:bearer(token)})).json<{data:Array<{label:string}>}>();return body.data.map(a=>a.label);};
  const labelsOf=(response:{json:()=>unknown})=>(response.json() as {data:Array<{label:string}>}).data.map(a=>a.label);

  beforeAll(async()=>{
    pg=new PGlite({extensions:{citext}});
    const client={query:async(sql:string,params:unknown[]=[])=>{const result=await pg.query(sql,params);return {...result,rowCount:result.affectedRows||result.rows.length};},release:()=>{}};
    database={connect:async()=>client} as unknown as Database;
    await pg.exec(`CREATE EXTENSION citext;CREATE SCHEMA rastreia;SET search_path=rastreia,public;
      CREATE ROLE rastreia_runtime;GRANT USAGE ON SCHEMA rastreia TO rastreia_runtime;
      CREATE TYPE user_status AS ENUM('ACTIVE','INACTIVE');CREATE TYPE delivery_status AS ENUM('DRAFT','AWAITING_COURIER','ASSIGNED','AWAITING_PICKUP','COLLECTED','IN_ROUTE','NEXT_STOP','DELIVERED','CANCELLED','DELIVERY_FAILED','RETURN_STARTED','RETURNED');
      CREATE TABLE tenants(id uuid PRIMARY KEY,timezone text DEFAULT 'America/Sao_Paulo');
      CREATE TABLE users(id uuid PRIMARY KEY,name text,email citext NOT NULL UNIQUE,password_hash text NOT NULL,status user_status DEFAULT 'ACTIVE',email_verified_at timestamptz,updated_at timestamptz DEFAULT now());
      CREATE TABLE tenant_users(user_id uuid,tenant_id uuid);
      CREATE TABLE courier_profiles(id uuid,user_id uuid,status text);
      CREATE TABLE courier_service_preferences(courier_profile_id uuid,registration_status text);
      CREATE TABLE identity_sessions(id uuid PRIMARY KEY,user_id uuid,token_hash text,expires_at timestamptz,revoked_at timestamptz);
      CREATE TABLE stores(id uuid PRIMARY KEY,name text,contact_phone text);
      CREATE TABLE deliveries(id uuid PRIMARY KEY,tenant_id uuid,store_id uuid,recipient_name text,recipient_phone text,recipient_whatsapp text,
        address_line text,address_number text,complement text,neighborhood text,city text,state text,postal_code text,latitude float8,longitude float8,address_confidence numeric,
        external_reference text,status delivery_status DEFAULT 'AWAITING_COURIER',created_at timestamptz DEFAULT now(),delivered_at timestamptz);
      CREATE TABLE tracking_tokens(id uuid PRIMARY KEY,tenant_id uuid,delivery_id uuid,token_hash text,expires_at timestamptz,revoked_at timestamptz);
      CREATE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULLIF(current_setting('app.tenant_id',true),'')::uuid$$;
      CREATE FUNCTION current_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT NULLIF(current_setting('app.user_id',true),'')::uuid$$;
      CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at=now();RETURN NEW;END$$;
      CREATE FUNCTION identity_by_email(text) RETURNS uuid LANGUAGE sql AS $$SELECT NULL::uuid$$;
      CREATE FUNCTION identity_units(uuid) RETURNS TABLE(id uuid) LANGUAGE sql AS $$SELECT NULL::uuid WHERE false$$;
      ALTER TABLE users ENABLE ROW LEVEL SECURITY;ALTER TABLE users FORCE ROW LEVEL SECURITY;
      CREATE POLICY user_identity ON users USING(id=current_user_id());
      ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;ALTER TABLE deliveries FORCE ROW LEVEL SECURITY;
      CREATE POLICY delivery_tenant ON deliveries USING(tenant_id=current_tenant_id());
      GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA rastreia TO rastreia_runtime;`);
    for(const migration of ['0042_customer_portal','0044_customer_identity_qualification','0045_customer_registration_context','0046_customer_delivery_history_link','0047_customer_order_history','0050_customer_whatsapp_login']){
      await pg.exec('BEGIN;'+await readFile(new URL(`../../../migrations/${migration}.sql`,import.meta.url),'utf8')+'COMMIT;');
    }
    await pg.exec(`ALTER TABLE deliveries ADD COLUMN route_id uuid,ADD COLUMN courier_profile_id uuid,ADD COLUMN origin text,
      ADD COLUMN external_order_id uuid,ADD COLUMN delivery_instructions text,ADD COLUMN promised_window_start timestamptz,ADD COLUMN promised_window_end timestamptz,
      ADD COLUMN collected_at timestamptz,ADD COLUMN out_for_delivery_at timestamptz,ADD COLUMN cancelled_at timestamptz,ADD COLUMN failed_at timestamptz,
      ADD COLUMN failure_reason text,ADD COLUMN version int DEFAULT 1,ADD COLUMN updated_at timestamptz DEFAULT now(),ADD COLUMN updated_by uuid;
      CREATE TABLE outbox_events(tenant_id uuid,aggregate_type text,aggregate_id uuid,event_type text,payload jsonb);
      CREATE TABLE audit_logs(tenant_id uuid,actor_user_id uuid,action text,entity_type text,entity_id uuid,before_data jsonb,after_data jsonb,ip inet);
      CREATE TABLE idempotency_keys(tenant_id uuid,idempotency_key text,operation text,actor_user_id uuid,request_hash text,response_status int,response_body jsonb,UNIQUE(tenant_id,idempotency_key,operation));
      GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA rastreia TO rastreia_runtime;`);
    await pg.exec(await readFile(new URL('../../../migrations/0051_delivery_customer_alerts.sql',import.meta.url),'utf8'));
    await pg.exec(`ALTER TABLE tenants ADD COLUMN status text DEFAULT 'ACTIVE';
      ALTER TABLE tenant_users ADD COLUMN role text, ADD COLUMN status text DEFAULT 'ACTIVE';
      CREATE TABLE platform_admins(id uuid PRIMARY KEY);
      CREATE TABLE companies(id uuid PRIMARY KEY,tenant_id uuid,status text DEFAULT 'ACTIVE');
      ALTER TABLE stores ADD COLUMN tenant_id uuid,ADD COLUMN company_id uuid,ADD COLUMN status text DEFAULT 'ACTIVE',ADD UNIQUE(id,tenant_id);
      CREATE FUNCTION has_store_access(uuid,uuid) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;
      CREATE FUNCTION is_master() RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;`);
    for(const migration of ['0053_commerce_catalog_live_plans','0054_commerce_inventory_storefront','0055_commerce_media_imports',
      '0056_commerce_guest_carts','0058_customer_order_catalog','0079_customer_accounts_addresses']){
      await pg.exec('BEGIN;'+await readFile(new URL(`../../../migrations/${migration}.sql`,import.meta.url),'utf8')+'COMMIT;');
    }
    await pg.query('INSERT INTO tenants(id) VALUES($1),($2)',[tenant,otherTenant]);
    await pg.query('INSERT INTO companies(id,tenant_id) VALUES($1,$2),($3,$4)',[randomUUID(),tenant,randomUUID(),otherTenant]);
    await pg.query("INSERT INTO stores(id,name,contact_phone,tenant_id,company_id) SELECT $1,'Loja teste','34988887777',c.tenant_id,c.id FROM companies c WHERE c.tenant_id=$2",[store,tenant]);
    await pg.query("INSERT INTO stores(id,name,contact_phone,tenant_id,company_id) SELECT $1,'Outra loja','34988887778',c.tenant_id,c.id FROM companies c WHERE c.tenant_id=$2",[otherStore,otherTenant]);
    await pg.query("INSERT INTO commerce_storefronts(store_id,tenant_id,slug,title,published) VALUES($1,$2,'loja-teste','Loja teste',true),($3,$4,'loja-dois','Outra loja',true)",[store,tenant,otherStore,otherTenant]);
    app=Fastify();
    app.setErrorHandler((error:Error&{statusCode?:number;code?:string},_request,reply)=>reply.code(error instanceof ZodError?400:error instanceof AppError?error.statusCode:500)
      .send({error:{code:error instanceof AppError?error.code:'VALIDATION_ERROR',message:error.message}}));
    await customerAccountRoutes(app,database,env);
  },30000);
  afterAll(async()=>{await app?.close();await pg?.close();});

  it('creates the account, the store profile and the first address; the chosen password signs in',async()=>{
    const response=await signUp('+55 (34) 9 9999-1234');
    expect(response.statusCode).toBe(201);expect(response.json()).toEqual({accountCreated:true,whatsapp:'34999991234'});
    expect(response.headers['cache-control']).toBe('no-store');
    const session=await signInCustomer(database,env,'34999991234','Ab3Def7H');
    expect(session.customer.tenantId).toBe(tenant);
    const rows=await pg.query(`SELECT p.user_id,p.first_name,p.last_name,p.address_line,p.address_number,p.complement,p.state,p.consent_at,a.label,a.is_default
      FROM customer_profiles p JOIN users u ON u.id=p.user_id JOIN customer_addresses a ON a.user_id=u.id
      WHERE u.id=$1 AND u.customer_login_phone='34999991234' AND u.must_change_password=false`,[session.user.id]);
    expect(rows.rows).toEqual([{user_id:session.user.id,first_name:'Ana',last_name:'Souza',address_line:'Avenida Brasil',address_number:'2662',
      complement:'apto 12',state:'MG',label:'Casa',is_default:true,consent_at:expect.any(Date)}]);
  });

  it('never takes over an account that already exists for the phone',async()=>{
    const response=await signUp('34999991234',{firstName:'Outro',address:{...address,addressLine:'Rua Assaltada'}});
    expect(response.statusCode).toBe(409);expect(response.json().error.code).toBe('CONFLICT');
    expect((await pg.query("SELECT count(*)::int AS total FROM users WHERE customer_login_phone='34999991234'")).rows[0].total).toBe(1);
    expect((await pg.query("SELECT count(*)::int AS total FROM customer_profiles WHERE address_line='Rua Assaltada'")).rows[0].total).toBe(0);
  });

  it('rejects unknown stores, malformed input and unusable phones without creating anything',async()=>{
    expect((await signUp('34999990001',{storeSlug:'loja-inexistente'})).statusCode).toBe(404);
    expect((await signUp('34999990001',{address:{...address,state:'Minas'}})).statusCode).toBe(400);
    expect((await signUp('34999990001',{consent:false})).statusCode).toBe(400);
    const phone=await signUp('+55 (00) 0000-0000');
    expect(phone.statusCode).toBe(422);expect(phone.json().error.code).toBe('CUSTOMER_DATA_INVALID');
    expect((await pg.query("SELECT count(*)::int AS total FROM users WHERE customer_login_phone IN ('34999990001','0000000000')")).rows[0].total).toBe(0);
  });

  it('keeps the address book private to its owner and bounded',async()=>{
    const ana=await signInCustomer(database,env,'34999991234','Ab3Def7H');
    expect((await app.inject({method:'GET',url:'/customer/addresses'})).statusCode).toBe(401);
    const list=await app.inject({method:'GET',url:'/customer/addresses',headers:bearer(ana.accessToken)});
    expect(list.statusCode).toBe(200);expect(labelsOf(list)).toEqual(['Casa']);
    const created=await app.inject({method:'POST',url:'/customer/addresses',headers:bearer(ana.accessToken),
      payload:{...address,label:'Trabalho',addressLine:'Rua das Flores',isDefault:true}});
    expect(created.statusCode).toBe(201);const work=created.json();
    expect(work).toMatchObject({label:'Trabalho',addressLine:'Rua das Flores',isDefault:true,latitude:-18.9});
    const updated=await app.inject({method:'POST',url:'/customer/addresses',headers:bearer(ana.accessToken),
      payload:{...address,id:work.id,label:'Trabalho',addressLine:'Rua das Flores',complement:'sala 3'}});
    expect(updated.statusCode).toBe(200);expect(updated.json()).toMatchObject({id:work.id,complement:'sala 3',isDefault:true});
    expect(await labels(ana.accessToken)).toEqual(['Trabalho','Casa']);
    expect((await signUp('34999995678',{address:{...address,label:'Ponto',recipientName:'Bruno Lima',addressLine:'Rua das Pedras'}})).statusCode).toBe(201);
    const bruno=await signInCustomer(database,env,'34999995678','Ab3Def7H');
    const foreign=await app.inject({method:'DELETE',url:`/customer/addresses/${work.id}`,headers:bearer(bruno.accessToken)});
    expect(foreign.statusCode).toBe(404);
    expect(await labels(bruno.accessToken)).toEqual(['Ponto']);
    expect((await app.inject({method:'DELETE',url:`/customer/addresses/${work.id}`,headers:bearer(ana.accessToken)})).json()).toEqual({deleted:true});
    expect((await app.inject({method:'DELETE',url:`/customer/addresses/${work.id}`,headers:bearer(ana.accessToken)})).statusCode).toBe(404);
    for(let index=1;index<=9;index+=1){
      const saved=await app.inject({method:'POST',url:'/customer/addresses',headers:bearer(bruno.accessToken),
        payload:{...address,label:`Endereço ${index}`,recipientName:'Bruno Lima',addressLine:`Rua Numero ${index}`}});
      expect(saved.statusCode).toBe(201);
    }
    const overflow=await app.inject({method:'POST',url:'/customer/addresses',headers:bearer(bruno.accessToken),
      payload:{...address,label:'Mais um',recipientName:'Bruno Lima',addressLine:'Rua Sem Limite'}});
    expect(overflow.statusCode).toBe(409);
  });

  it('prefers the store profile and creates it from a saved address for another store',async()=>{
    const ana=await signInCustomer(database,env,'34999991234','Ab3Def7H');const headers=bearer(ana.accessToken);
    const token='k'.repeat(43),hash=createHash('sha256').update(token).digest('hex');
    const cartId=(await pg.query<{id:string}>('SELECT commerce_cart_open($1,$2) AS id',['loja-dois',hash])).rows[0]!.id;
    const url=`/customer/commerce/carts/${cartId}/checkout-profile`;
    expect((await app.inject({method:'GET',url,headers:{...headers,'x-commerce-cart-token':'x'.repeat(43)}})).statusCode).toBe(404);
    expect((await app.inject({method:'GET',url})).statusCode).toBe(401);
    const fallback=await app.inject({method:'GET',url,headers:{...headers,'x-commerce-cart-token':token}});
    expect(fallback.statusCode).toBe(200);
    expect(fallback.json()).toMatchObject({name:'Ana Souza',whatsapp:'34999991234',addressLine:'Avenida Brasil',addressNumber:'2662',addressComplete:true});
    const home=fallback.json().profileId;
    const saved=await app.inject({method:'POST',url:'/customer/addresses',headers,
      payload:{...address,label:'Casa 2',addressLine:'Rua das Limas',addressNumber:'10',complement:null}});
    const chosen=await app.inject({method:'PUT',url:`/customer/commerce/carts/${cartId}/checkout-address`,headers:{...headers,'x-commerce-cart-token':token},
      payload:{addressId:saved.json().id}});
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json()).toMatchObject({name:'Ana Souza',whatsapp:'34999991234',addressLine:'Rua das Limas',addressNumber:'10',addressComplete:true});
    expect(chosen.json().profileId).not.toBe(home);
    const profiles=await pg.query('SELECT id,tenant_id,address_line FROM customer_profiles WHERE user_id=$1 ORDER BY tenant_id',[ana.user.id]);
    expect(profiles.rows).toEqual(expect.arrayContaining([
      {id:home,tenant_id:tenant,address_line:'Avenida Brasil'},{id:chosen.json().profileId,tenant_id:otherTenant,address_line:'Rua das Limas'}]));
    const again=await app.inject({method:'GET',url,headers:{...headers,'x-commerce-cart-token':token}});
    expect(again.json().profileId).toBe(chosen.json().profileId);
    const stranger=await app.inject({method:'PUT',url:`/customer/commerce/carts/${cartId}/checkout-address`,headers:{...bearer((await signInCustomer(database,env,'34999995678','Ab3Def7H')).accessToken),'x-commerce-cart-token':token},
      payload:{addressId:saved.json().id}});
    expect(stranger.statusCode).toBe(404);
  });
});
