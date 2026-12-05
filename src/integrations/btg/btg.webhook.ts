import { createHash,timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withTransaction,type Database } from '../../database/pool.js';
import { decryptPayload } from '../../shared/encrypted-payload.js';

export const BTG_PIX_WEBHOOK='/integrations/btg/pix/webhook';
const identifier=z.string().min(1).max(200);
const envelope=z.object({webhookId:z.uuid().transform(v=>v.toLowerCase()),event:z.string().min(1).max(120),data:z.unknown()});
const pixPaid=z.object({id:identifier,txId:identifier,status:z.literal('PAID'),pixKey:z.string().min(1).max(140),
 location:z.object({id:identifier}),payee:z.object({taxId:z.string().regex(/^\d{14}$/)}),displayText:z.string().max(500).optional()});
const cardPaid=z.object({id:identifier,name:z.string().min(1).max(100),amount:z.number().positive(),status:z.literal('PAID'),
 linkUrl:z.string().min(8).max(2048),type:z.literal('SINGLE')});
type PixEvent=z.infer<typeof pixPaid>;
type CardEvent=z.infer<typeof cardPaid>;
export type WebhookEvent={kind:'pix';data:PixEvent}|{kind:'card';data:CardEvent};
interface Configuration {companyId:string;secret:string;applicationId?:string;product:'pix'|'card';}
export interface BtgWebhookStore {
 configuration(this:void,webhookId:string):Promise<Configuration|null>;
 enqueue(this:void,event:WebhookEvent,companyId:string,applicationId:string,webhookId:string):Promise<void>;
}
const digest=(value:string)=>createHash('sha256').update(value).digest();
function authenticated(header:string|undefined,secret:string){
 const match=header?.match(/^Bearer ([\x21-\x7e]{32,2048})$/i);
 return !!match&&secret.length>=32&&timingSafeEqual(digest(match[1]!),digest(secret));
}
export function createBtgWebhookStore(db:Database,env:AppEnv):BtgWebhookStore {
 return {
  async configuration(webhookId){
   const available=(await db.query<{available:boolean}>("SELECT to_regclass('rastreia.btg_platform_applications') IS NOT NULL AS available")).rows[0]?.available;
   if(available){
    const central=(await db.query<{id:string;secrets_encrypted:string;product:'pix'|'card'}>("SELECT id,secrets_encrypted,'pix' AS product FROM rastreia.btg_platform_applications WHERE webhook_id=$1 AND mode='production' UNION ALL SELECT id,secrets_encrypted,'card' AS product FROM rastreia.btg_platform_applications WHERE payment_link_webhook_id=$1 AND mode='production'",[webhookId])).rows[0];
    if(central){
     const secrets=decryptPayload<Record<string,string>>(central.secrets_encrypted,env.BTG_ENCRYPTION_SECRET);
     return {companyId:'',applicationId:central.id,product:central.product,secret:secrets[central.product==='pix'?'webhookSecret':'paymentLinkWebhookSecret']??''};
    }
   }
   const row=(await db.query<{company_id:string;secret_config_encrypted:string|null}>(`SELECT s.company_id,s.secret_config_encrypted
    FROM rastreia.company_service_settings s JOIN rastreia.companies c ON c.id=s.company_id AND c.tenant_id=s.tenant_id
    WHERE s.provider='BTG' AND s.enabled AND c.status='ACTIVE' AND s.public_config->>'mode'='production'
    AND NOT (s.public_config ? 'platformApplicationId')
    AND lower(s.public_config->>'webhookId')=$1 LIMIT 1`,[webhookId])).rows[0];
   if(!row?.secret_config_encrypted)return null;
   const secrets=decryptPayload<Record<string,string>>(row.secret_config_encrypted,env.BTG_ENCRYPTION_SECRET);
   return {companyId:row.company_id,secret:secrets['webhookSecret']??'',product:'pix'};
  },
  async enqueue(event,companyId,applicationId,webhookId){
   await withTransaction(db,async c=>{
    await c.query("SET LOCAL statement_timeout='4000ms'");
    await c.query("SET LOCAL lock_timeout='2000ms'");
    if(event.kind==='pix'){
     // Never trust order/company IDs from tags. Resolve only this authenticated company's saved charge.
     const orderId=event.data.displayText?.match(/^Rastreia ([0-9a-f-]{36})$/i)?.[1];
     const matches=(await c.query<{order_id:string;company_id:string}>(`SELECT p.order_id,p.company_id FROM rastreia.commerce_pix_payments p
      JOIN rastreia.company_service_settings s ON s.company_id=p.company_id AND s.provider='BTG' AND s.enabled
      JOIN rastreia.companies company ON company.id=p.company_id AND company.status='ACTIVE'
      WHERE (($8::uuid IS NULL AND p.company_id=$1::uuid AND NOT(s.public_config ? 'platformApplicationId'))
       OR ($8::uuid IS NOT NULL AND s.public_config->>'platformApplicationId'=$8::text AND p.settings_version=s.version))
      AND p.tax_id=$2 AND p.pix_key=$3 AND p.paid_at IS NULL
      AND p.created_at>now()-interval '7 days'
      AND ((p.provider_id=$4) OR (p.provider_id IS NULL AND p.order_id::text=$7))
      AND (p.tx_id IS NULL OR p.tx_id=$5) AND (p.location_id IS NULL OR p.location_id=$6)
      LIMIT 2 FOR UPDATE OF p`,[companyId||null,event.data.payee.taxId,event.data.pixKey,event.data.id,event.data.txId,event.data.location.id,orderId??null,applicationId||null])).rows;
     if(matches.length!==1)return;
     const match=matches[0]!;
     const key=createHash('sha256').update(JSON.stringify([webhookId,'instant-collection.paid',event.data.id,event.data.txId])).digest('hex');
     const receipt=await c.query(`INSERT INTO rastreia.btg_pix_webhook_receipts(company_id,event_key,order_id) VALUES($1,$2,$3)
      ON CONFLICT(company_id,event_key) DO NOTHING RETURNING order_id`,[match.company_id,key,match.order_id]);
     if(receipt.rowCount)await c.query('UPDATE rastreia.commerce_pix_payments SET next_check_at=LEAST(next_check_at,now()) WHERE order_id=$1',[match.order_id]);
     return;
    }
    // Payment link: the bank already paid; still only accelerate the worker's authenticated query.
    const matches=(await c.query<{order_id:string;company_id:string}>(`SELECT p.order_id,p.company_id FROM rastreia.commerce_card_payments p
     JOIN rastreia.company_service_settings s ON s.company_id=p.company_id AND s.provider='BTG' AND s.enabled
     JOIN rastreia.companies company ON company.id=p.company_id AND company.status='ACTIVE'
     WHERE (($2::uuid IS NULL AND p.company_id=$1::uuid AND NOT(s.public_config ? 'platformApplicationId'))
      OR ($2::uuid IS NOT NULL AND s.public_config->>'platformApplicationId'=$2::text AND p.settings_version=s.version))
     AND p.provider_id=$3 AND p.paid_at IS NULL AND p.created_at>now()-interval '7 days'
     LIMIT 2 FOR UPDATE OF p`,[companyId||null,applicationId||null,event.data.id])).rows;
    if(matches.length!==1)return;
    const match=matches[0]!;
    const key=createHash('sha256').update(JSON.stringify([webhookId,'payment-link.paid',event.data.id])).digest('hex');
    const receipt=await c.query(`INSERT INTO rastreia.btg_card_webhook_receipts(company_id,event_key,order_id) VALUES($1,$2,$3)
     ON CONFLICT(company_id,event_key) DO NOTHING RETURNING order_id`,[match.company_id,key,match.order_id]);
    if(receipt.rowCount)await c.query('UPDATE rastreia.commerce_card_payments SET next_check_at=LEAST(next_check_at,now()) WHERE order_id=$1',[match.order_id]);
    // No payment state, inventory, fulfillment or finance is changed from a webhook payload.
   });
  },
 };
}
export async function btgWebhookRoutes(app:FastifyInstance,db:Database,env:AppEnv,store=createBtgWebhookStore(db,env)){
 app.post(BTG_PIX_WEBHOOK,{bodyLimit:32768,config:{rateLimit:{max:120,timeWindow:'1 minute'}}},async(req,reply)=>{
  reply.header('Cache-Control','no-store');
  if(!env.BTG_ENABLED||!env.BTG_ENCRYPTION_SECRET)return reply.code(503).send({error:'BTG_WEBHOOK_UNAVAILABLE'});
  if(!/^Bearer [\x21-\x7e]{32,2048}$/i.test(req.headers.authorization??''))return reply.code(401).send({error:'BTG_WEBHOOK_UNAUTHORIZED'});
  const parsed=envelope.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'BTG_WEBHOOK_INVALID'});
  try{
   const config=await store.configuration(parsed.data.webhookId);
   if(!config||!authenticated(req.headers.authorization,config.secret))return reply.code(401).send({error:'BTG_WEBHOOK_UNAUTHORIZED'});
   const event=parsed.data.event;
   let parsedEvent:WebhookEvent|null=null;
   if(config.product==='pix'&&event==='instant-collection.paid'){
    const data=pixPaid.safeParse(parsed.data.data);if(!data.success)return reply.code(400).send({error:'BTG_WEBHOOK_INVALID'});
    parsedEvent={kind:'pix',data:data.data};
   }else if(config.product==='card'&&event==='payment-link.paid'){
    const data=cardPaid.safeParse(parsed.data.data);if(!data.success)return reply.code(400).send({error:'BTG_WEBHOOK_INVALID'});
    parsedEvent={kind:'card',data:data.data};
   }
   if(!parsedEvent)return reply.code(200).send({received:true});
   await store.enqueue(parsedEvent,config.companyId,config.applicationId??'',parsed.data.webhookId);
   return reply.code(200).send({received:true});
  }catch{
   req.log.warn({reason:'BTG_WEBHOOK_RETRY'},'BTG webhook could not be queued');
   return reply.code(503).send({error:'BTG_WEBHOOK_RETRY'});
  }
 });
}
