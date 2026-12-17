import type { FastifyInstance,FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withRuntimeTransaction,withTenantTransaction,type Database } from '../../database/pool.js';
import { assertIdentity,setIdentity } from '../auth/identity.service.js';
import { authenticate,requireRoles } from '../auth/auth.guard.js';
import { AppError,conflict,notFound } from '../../shared/errors.js';
import { parseIdempotencyKey,requestHash,withIdempotency } from '../../shared/idempotency.js';
import { cartTokenHash,cartError } from './cart.routes.js';
import { requireCommerceStore } from './commerce.service.js';
import { confirmationPasswordSchema,confirmManagerPassword } from '../auth/confirm-manager-password.js';
import { pixConnection,storePaymentSettings } from './pix.service.js';
import { cardConnection } from './card.service.js';
import QRCode from 'qrcode';
import { writeAudit } from '../../shared/audit.js';
import {whatsappRecipient} from '../communications/tracking-whatsapp.service.js';

export const checkoutSchema=z.object({expectedVersion:z.number().int().positive(),paymentVersion:z.number().int().nonnegative(),paymentMethod:z.enum(['PIX','CARD_PRESENT']),fulfillment:z.enum(['DELIVERY','PICKUP']),
  profileId:z.uuid(),profileVersion:z.string().min(10).max(80).refine(value=>!Number.isNaN(Date.parse(value)), 'Confira a versão do cadastro.'),consent:z.literal(true),
  // Uma observação para o pedido inteiro: o cliente escreve no fechamento, e a loja e o entregador leem.
  customerNotes:z.string().trim().max(500).optional(),
  offer:z.object({id:z.uuid(),discount:z.number().int().positive()}).strict().optional()}).strict();
export const orderTransitionSchema=z.object({expectedVersion:z.number().int().positive(),status:z.enum(['CONFIRMED','CANCELLED','READY_PICKUP','COMPLETED']),reason:z.string().trim().max(500).default('')}).strict()
  .refine(v=>v.status!=='CANCELLED'||v.reason.length>=5,{message:'Informe o motivo do cancelamento.',path:['reason']});
const pageSchema=z.object({limit:z.coerce.number().int().min(1).max(50).default(20),offset:z.coerce.number().int().min(0).max(10000).default(0)});
function orderError(error:unknown):never {
  const code=(error as {code?:string}).code;
  if(code==='42501')throw new AppError(403,'CUSTOMER_OR_STORE_REQUIRED','Entre com sua conta de cliente ou confira sua permissão na loja.');
  if(code==='40001')throw new AppError(409,'ORDER_REVIEW_REQUIRED','Os dados foram alterados. Atualize os itens e confira os dados antes de confirmar.');
  if(['22023','22007','22008'].includes(code??''))throw new AppError(422,'ORDER_INVALID','Confira os itens, o endereço e a etapa do pedido.');
  return cartError(error);
}
export async function orderRoutes(app:FastifyInstance,db:Database,env:AppEnv){
  const identity=async<T>(req:FastifyRequest,run:(c:PoolClient)=>Promise<T>)=>{
    const auth=await assertIdentity(db,env,req.headers.authorization);
    return withRuntimeTransaction(db,async c=>{await setIdentity(c,auth.userId);
      const user=(await c.query<{must_change_password:boolean}>('SELECT must_change_password FROM users WHERE id=$1',[auth.userId])).rows[0];
      if(user?.must_change_password)throw conflict('Defina sua senha pessoal antes de continuar.');return run(c);});
  };
  const offerSelect=`SELECT id,store_name AS "storeName",slug,product_name AS "productName",product_id AS "productId",
    percent,expires_at AS "expiresAt",order_id IS NOT NULL AS used,expires_at<=now() AS expired
    FROM retention_offers WHERE user_id=current_user_id()`;
  app.get('/customer/commerce/offers/:id',async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');
    return identity(req,async c=>{const row=(await c.query(offerSelect+' AND id=$1',[id])).rows[0];if(!row)throw notFound();return row;});
  });
  app.post('/customer/commerce/offers/:id/claim',{config:{rateLimit:{max:15,timeWindow:'1 minute'}}},async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');
    return identity(req,async c=>{await c.query('SELECT retention_claim_phone_offer($1)',[id]);
      const row=(await c.query(offerSelect+' AND id=$1',[id])).rows[0];if(!row)throw notFound();return row;});
  });
  app.get('/customer/commerce/offers',async(req,reply)=>{
    reply.header('Cache-Control','no-store');return identity(req,async c=>({
      offers:(await c.query(offerSelect+' AND expires_at>now() AND order_id IS NULL ORDER BY expires_at LIMIT 100')).rows,
      stores:(await c.query(`SELECT DISTINCT ON(o.store_id) o.store_id AS id,commerce_order_read(o.id)->>'storeName' AS name,
        coalesce(p.enabled,false) AS enabled FROM commerce_orders o LEFT JOIN retention_preferences p
        ON p.user_id=o.customer_user_id AND p.store_id=o.store_id WHERE o.customer_user_id=current_user_id() ORDER BY o.store_id,o.created_at DESC`)).rows
    }));
  });
  app.patch('/customer/commerce/offers/preferences/:storeId',async(req,reply)=>{
    const {storeId}=z.object({storeId:z.uuid()}).parse(req.params),{enabled}=z.object({enabled:z.boolean()}).strict().parse(req.body);
    reply.header('Cache-Control','no-store');return identity(req,async c=>{
      if(!enabled){await c.query('UPDATE retention_preferences SET enabled=false,updated_at=now() WHERE user_id=current_user_id() AND store_id=$1',[storeId]);return {enabled};}
      const row=(await c.query(`SELECT cp.whatsapp_normalized phone FROM customer_profiles cp WHERE cp.user_id=current_user_id() AND cp.status='ACTIVE'
        AND EXISTS(SELECT 1 FROM commerce_orders o WHERE o.customer_user_id=cp.user_id AND o.tenant_id=cp.tenant_id AND o.store_id=$1)
        ORDER BY cp.updated_at DESC,cp.id LIMIT 1`,[storeId])).rows[0];
      const phone=whatsappRecipient(row?.phone??'');if(!phone)throw conflict('Confira o WhatsApp do cadastro antes de autorizar.');
      await c.query(`INSERT INTO retention_preferences(store_id,user_id,whatsapp,enabled) VALUES($1,current_user_id(),$2,true)
        ON CONFLICT(store_id,user_id) DO UPDATE SET whatsapp=excluded.whatsapp,enabled=true,updated_at=now()`,[storeId,phone]).catch((e:unknown)=>{if((e as {code?:string}).code==='23514')throw conflict('As ofertas estão bloqueadas para este número.');throw e;});return {enabled};
    });
  });
  app.get('/customer/commerce/checkout-profile',async(req,reply)=>{
    reply.header('Cache-Control','no-store');return identity(req,async c=>{
      const row=(await c.query(`SELECT id AS "profileId",updated_at::text AS "profileVersion",first_name||' '||last_name AS name,whatsapp_normalized AS whatsapp,
        address_line AS "addressLine",address_number AS "addressNumber",complement,neighborhood,city,state,postal_code AS "postalCode"
        FROM customer_profiles WHERE user_id=current_user_id() AND status='ACTIVE' ORDER BY updated_at DESC,id LIMIT 1`)).rows[0];
      if(!row)throw notFound('Ative seu cadastro de cliente antes de enviar pedidos.');return row;
    });
  });
  app.post('/customer/commerce/carts/:id/checkout',{config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params),input=checkoutSchema.parse(req.body);
    parseIdempotencyKey(req.headers['idempotency-key']);const owner=cartTokenHash(req.headers['x-commerce-cart-token']);
    reply.header('Cache-Control','no-store');
    try{return await identity(req,async c=>{const order=(await c.query('SELECT commerce_checkout_for_approval($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS data',
      [id,owner,input.expectedVersion,requestHash(input),input.fulfillment,input.profileId,input.profileVersion,input.paymentVersion,input.paymentMethod,input.customerNotes??null])).rows[0]!.data;
      return input.offer?(await c.query('SELECT retention_apply($1,$2,$3) AS data',[input.offer.id,order.id,input.offer.discount])).rows[0]!.data:order;
    });}catch(e){return orderError(e);}
  });
  app.get('/customer/commerce/carts/:id/payment-quote',async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params),owner=cartTokenHash(req.headers['x-commerce-cart-token']);reply.header('Cache-Control','no-store');
    return identity(req,async c=>{const data=(await c.query('SELECT commerce_payment_quote($1,$2) AS data',[id,owner])).rows[0]?.data;if(!data)throw notFound();return data;});
  });
  // Read-only polling. Only the worker can create/reconcile charges; browsers cannot assert payment.
  app.get('/customer/commerce/orders/:id/payment',{config:{rateLimit:{max:30,timeWindow:'1 minute'}}},async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');
    const order=await identity(req,async c=>(await c.query("SELECT commerce_order_read(id)||jsonb_build_object('serverTime',clock_timestamp()) AS data FROM commerce_orders WHERE id=$1 AND customer_user_id=current_user_id()",[id])).rows[0]?.data as {payment?:{copyPaste?:string};status:string}|undefined);
    if(!order)throw notFound();
    return {...order,qrDataUrl:order.payment?.copyPaste?await QRCode.toDataURL(order.payment.copyPaste,{width:320,margin:2,errorCorrectionLevel:'M'}):null};
  });
  app.get('/customer/commerce/orders',async(req,reply)=>{
    const f=pageSchema.extend({status:z.enum(['ALL','ACTIVE']).default('ALL')}).parse(req.query);reply.header('Cache-Control','no-store');return identity(req,async c=>({data:(await c.query(
      "SELECT commerce_order_read(id)||jsonb_build_object('serverTime',clock_timestamp()) AS data FROM commerce_orders WHERE customer_user_id=current_user_id() AND ($3::boolean OR status NOT IN ('COMPLETED','CANCELLED','EXPIRED')) ORDER BY created_at DESC,id LIMIT $1 OFFSET $2",[f.limit,f.offset,f.status==='ALL'])).rows.map((r:{data:unknown})=>r.data)}));
  });
  app.get('/customer/commerce/orders/:id',async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');return identity(req,async c=>{
      const data=(await c.query("SELECT commerce_order_read(id)||jsonb_build_object('serverTime',clock_timestamp()) AS data FROM commerce_orders WHERE id=$1 AND customer_user_id=current_user_id()",[id])).rows[0]?.data;
      if(!data)throw notFound('Pedido não encontrado.');return data;
    });
  });
  app.post('/customer/commerce/orders/:id/cancel',{config:{rateLimit:{max:5,timeWindow:'1 minute'}}},async(req,reply)=>{
    const {id}=z.object({id:z.uuid()}).parse(req.params);
    const {reason}=z.object({reason:z.string().trim().min(5).max(500)}).strict().parse(req.body);parseIdempotencyKey(req.headers['idempotency-key']);
    reply.header('Cache-Control','no-store');
    try{return await identity(req,async c=>(await c.query('SELECT commerce_customer_cancel($1,$2) AS data',[id,reason])).rows[0]!.data);}catch(e){return orderError(e);}
  });
  const manager=[authenticate(env,db),requireRoles('TENANT_MANAGER')];
  app.get('/commerce/stores/:storeId/orders/:id',{preHandler:manager},async(req,reply)=>{
    const {storeId,id}=z.object({storeId:z.uuid(),id:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');
    return withTenantTransaction(db,req.auth,async c=>{await requireCommerceStore(c,storeId);
      const order=(await c.query('SELECT commerce_order_read(id) AS data FROM commerce_orders WHERE store_id=$1 AND id=$2',[storeId,id])).rows[0]?.data;
      if(!order)throw notFound('Pedido não encontrado.');return order;
    });
  });
  app.get('/commerce/stores/:storeId/payment-settings',{preHandler:manager},async(req,reply)=>{
    const {storeId}=z.object({storeId:z.uuid()}).parse(req.params);reply.header('Cache-Control','no-store');
    return withTenantTransaction(db,req.auth,async c=>{await requireCommerceStore(c,storeId);return storePaymentSettings(c,storeId);});
  });
  app.post('/commerce/stores/:storeId/payment-settings',{preHandler:[...manager,confirmManagerPassword(db)],config:{rateLimit:{max:5,timeWindow:'1 minute'}}},async(req,reply)=>{
    const {storeId}=z.object({storeId:z.uuid()}).parse(req.params);
    const input=z.object({enabled:z.boolean(),deliveryFeeCents:z.number().int().min(0).max(1000000),cardOnline:z.boolean().default(false),cardMaxInstallments:z.number().int().min(1).max(24).default(1),expectedVersion:z.number().int().nonnegative(),confirmationPassword:confirmationPasswordSchema}).strict().parse(req.body);
    const companyId=await withTenantTransaction(db,req.auth,async c=>{await requireCommerceStore(c,storeId);return (await c.query<{company_id:string}>('SELECT company_id FROM stores WHERE id=$1',[storeId])).rows[0]!.company_id;});
    if(input.enabled){const connection=await pixConnection(db,env,companyId);await connection.api.validateAccount();}
    if(input.cardOnline)await cardConnection(db,env,companyId);
    reply.header('Cache-Control','no-store');
    return withTenantTransaction(db,req.auth,async c=>{
      await requireCommerceStore(c,storeId);await c.query("SELECT pg_advisory_xact_lock(hashtext('commerce-orders:'||$1))",[storeId]);
      const current=await storePaymentSettings(c,storeId);if(current.version!==input.expectedVersion)throw conflict('A taxa foi alterada. Recarregue e confira antes de salvar.');
      await c.query(`INSERT INTO commerce_payment_settings(store_id,tenant_id,enabled,delivery_fee_cents,card_online_enabled,card_max_installments) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(store_id) DO UPDATE SET enabled=EXCLUDED.enabled,delivery_fee_cents=EXCLUDED.delivery_fee_cents,card_online_enabled=EXCLUDED.card_online_enabled,
        card_max_installments=EXCLUDED.card_max_installments,version=commerce_payment_settings.version+1,updated_at=now()`,
        [storeId,req.auth.tenantId,input.enabled,input.deliveryFeeCents,input.cardOnline,input.cardMaxInstallments]);
      await writeAudit(c,{tenantId:req.auth.tenantId,actorUserId:req.auth.userId,action:'commerce.payment-settings.updated',entityType:'store',entityId:storeId,beforeData:current,
        afterData:{enabled:input.enabled,deliveryFeeCents:input.deliveryFeeCents,cardOnline:input.cardOnline,cardMaxInstallments:input.cardMaxInstallments}});
      return storePaymentSettings(c,storeId);
    });
  });
  app.get('/commerce/stores/:storeId/orders',{preHandler:manager},async(req,reply)=>{
    const {storeId}=z.object({storeId:z.uuid()}).parse(req.params);const f=pageSchema.extend({status:z.enum(['ACTIVE','ALL','PAYMENT_REVIEW']).default('ACTIVE')}).parse(req.query);
    reply.header('Cache-Control','no-store');return withTenantTransaction(db,req.auth,async c=>{await requireCommerceStore(c,storeId);
      return {data:(await c.query(`SELECT commerce_order_read(id) AS data FROM commerce_orders WHERE store_id=$1 AND ($2='ALL'
        OR ($2='ACTIVE' AND status IN ('RECEIVED','WAITING_PAYMENT','CONFIRMED','READY_PICKUP'))
        OR ($2='PAYMENT_REVIEW' AND (commerce_order_read(id)#>>'{payment,status}'='REVIEW_REQUIRED' OR commerce_order_read(id)#>>'{payment,refundRequired}'='true')))
        ORDER BY created_at DESC,id LIMIT $3 OFFSET $4`,[storeId,f.status,f.limit,f.offset])).rows.map((r:{data:unknown})=>r.data)};
    });
  });
  app.patch('/commerce/stores/:storeId/orders/:id',{preHandler:manager},async(req,reply)=>{
    const ids=z.object({storeId:z.uuid(),id:z.uuid()}).parse(req.params),input=orderTransitionSchema.parse(req.body),key=parseIdempotencyKey(req.headers['idempotency-key']);
    try{const result=await withTenantTransaction(db,req.auth,c=>withIdempotency(c,req.auth,key,'commerce.order.transition',{...ids,...input},async()=>({statusCode:200,body:(await c.query(
      'SELECT commerce_order_transition($1,$2,$3,$4,$5) AS data',[ids.id,ids.storeId,input.expectedVersion,input.status,input.reason])).rows[0]!.data})));
      return reply.header('Cache-Control','no-store').header('Idempotency-Replayed',String(result.replayed)).code(result.statusCode).send(result.body);
    }catch(e){return orderError(e);}
  });
  app.post('/commerce/stores/:storeId/orders/:id/refund-mark',{preHandler:[...manager,confirmManagerPassword(db)],config:{rateLimit:{max:5,timeWindow:'1 minute'}}},async(req,reply)=>{
    const ids=z.object({storeId:z.uuid(),id:z.uuid()}).parse(req.params);parseIdempotencyKey(req.headers['idempotency-key']);
    reply.header('Cache-Control','no-store');
    try{return await withTenantTransaction(db,req.auth,async c=>{
      await requireCommerceStore(c,ids.storeId);
      return (await c.query('SELECT commerce_refund_mark($1,$2) AS data',[ids.id,ids.storeId])).rows[0]!.data;});}
    catch(e){return orderError(e);}
  });
}
