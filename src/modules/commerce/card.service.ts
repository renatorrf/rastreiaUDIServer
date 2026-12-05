import type { AppEnv } from '../../config/env.js';
import { withTransaction,type Database } from '../../database/pool.js';
import { resolveCompanyService,companyServiceConfigured } from '../company-settings/company-settings.service.js';
import { decryptPayload,encryptPayload } from '../../shared/encrypted-payload.js';
import { AppError } from '../../shared/errors.js';
import { BTG_SCOPE,btgPaymentLinkScope,tokenSchema,type BtgTokens } from '../../integrations/btg/btg.oauth.js';
import { BtgPaymentLinkClient } from '../../integrations/btg/btg.payment-link.js';

type SavedTokens=BtgTokens&{companyId:string;tenantId:string;mode:string;clientId:string};
const unavailable=()=>new AppError(409,'CARD_CONFIGURATION_REQUIRED','Habilite o cartão online, informe a conta de recebimento BTG e autorize o acesso antes de receber com cartão.');
/** Trusted server only, mirroring pixConnection for the payment-link product. */
export async function cardConnection(db:Database,env:AppEnv,companyId:string,fetcher:typeof fetch=fetch){
 if(!env.BTG_ENABLED||!env.BTG_ENCRYPTION_SECRET)throw unavailable();
 return withTransaction(db,async c=>{
  const company=(await c.query<{tenant_id:string;tax_id_encrypted:string;status:string}>('SELECT tenant_id,tax_id_encrypted,status FROM rastreia.companies WHERE id=$1',[companyId])).rows[0];
  await c.query("SELECT id FROM rastreia.company_service_settings WHERE company_id=$1 AND provider='BTG' FOR SHARE",[companyId]);
  const config=await resolveCompanyService(c,env,companyId,'BTG');
  const account=String(config.values['activationAccountNumber']??'').trim(),branch=String(config.values['activationAccountBranch']??'').trim();
  // Sandbox links are still real charges against the BTG Pay product; never release orders from a mocked environment.
  if(!company||company.status!=='ACTIVE'||!company.tax_id_encrypted||!companyServiceConfigured(config)||config.values['mode']!=='production'
   ||!config.values['paymentLinkEnabled']||!account||!branch)throw unavailable();
  const taxId=decryptPayload<{taxId:string}>(company.tax_id_encrypted,env.MESSAGE_PAYLOAD_SECRET||env.TRACKING_TOKEN_PEPPER).taxId.replace(/\D/g,'');
  if(!/^\d{14}$/.test(taxId))throw unavailable();
  const row=(await c.query<{tokens_encrypted:string;expires_at:Date;settings_version:number}>("SELECT tokens_encrypted,expires_at,settings_version FROM rastreia.btg_authorizations WHERE company_id=$1 AND mode='production' FOR UPDATE",[companyId])).rows[0];
  if(!row||row.settings_version!==config.version)throw unavailable();
  let tokens=decryptPayload<SavedTokens>(row.tokens_encrypted,env.BTG_ENCRYPTION_SECRET);
  if(tokens.companyId!==companyId||tokens.tenantId!==company.tenant_id||tokens.mode!=='production'||tokens.clientId!==config.values['clientId'])throw unavailable();
  if(new Date(row.expires_at).getTime()<Date.now()+60000){
   try{
    const response=await fetcher('https://id.btgpactual.com/oauth2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded',
     Authorization:`Basic ${Buffer.from(`${String(config.values['clientId'])}:${String(config.values['clientSecret'])}`).toString('base64')}`},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:tokens.refresh_token})});
    if(!response.ok)throw unavailable();
    const refreshed=tokenSchema.parse(await response.json());
    const required=[...BTG_SCOPE.split(' '),btgPaymentLinkScope(env)];
    if(!required.every(s=>refreshed.scope.split(' ').includes(s)))throw unavailable();
    tokens={...tokens,...refreshed};
    await c.query("UPDATE rastreia.btg_authorizations SET tokens_encrypted=$2,expires_at=$3,updated_at=now() WHERE company_id=$1 AND mode='production'",
     [companyId,encryptPayload(tokens,env.BTG_ENCRYPTION_SECRET),new Date(Date.now()+refreshed.expires_in*1000)]);
   }catch{throw unavailable();}
  }
  if(!tokens.scope.split(' ').includes(btgPaymentLinkScope(env)))throw unavailable();
  return {api:new BtgPaymentLinkClient(tokens.access_token,taxId,'production',fetcher),taxId,account,branch,version:config.version};
 });
}
interface CardRow {order_id:string;company_id:string;status:string;expires_at:Date;created_at:Date;settings_version:number|null;tax_id:string|null;
 provider_id:string|null;link_name:string|null;paid_at:Date|null;amount:string;order_status:string;}
export async function processCardOrder(db:Database,env:AppEnv,id:string,fetcher:typeof fetch=fetch){
 if(!env.BTG_ENABLED)return;
 const c=await db.connect();let locked=false;
 try{
  locked=(await c.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtext('commerce-card:'||$1)) AS locked",[id])).rows[0]!.locked;if(!locked)return;
  const p=(await c.query<CardRow>(`SELECT p.*,o.subtotal_cents+o.delivery_fee_cents AS amount,o.status AS order_status FROM rastreia.commerce_card_payments p JOIN rastreia.commerce_orders o ON o.id=p.order_id
   WHERE p.order_id=$1 AND p.paid_at IS NULL AND p.next_check_at<=now()`,[id])).rows[0];if(!p)return;
  await c.query("UPDATE rastreia.commerce_card_payments SET next_check_at=now()+CASE WHEN expires_at<=now() THEN interval '10 minutes' ELSE interval '30 seconds' END WHERE order_id=$1",[id]);
  const connection=await cardConnection(db,env,p.company_id,fetcher);
  if(p.status==='CREATED'){
   if(new Date(p.expires_at).getTime()<=Date.now()+30000||p.order_status!=='WAITING_PAYMENT')return;
   await c.query("UPDATE rastreia.commerce_card_payments SET status='REQUESTED',settings_version=$2,tax_id=$3 WHERE order_id=$1",[id,connection.version,connection.taxId]);
   try{
    const name=`Rastreia pedido ${id.slice(0,18)}`;
    const link=await connection.api.create({name,amountCents:Number(p.amount),description:`Pedido catalogo #${id.slice(0,8)}`,
     expiresAt:new Date(p.expires_at),maxInstallments:await maxInstallments(db,id),maxPayments:1});
    await c.query(`UPDATE rastreia.commerce_card_payments SET status=CASE WHEN expires_at>now() THEN 'PENDING' ELSE 'EXPIRED' END,
     provider_id=$2,link_name=$3,link_url=$4 WHERE order_id=$1`,[id,link.paymentLinkId,link.name,link.linkUrl]);
   }catch{
    // A timeout may have created the link. Never POST again for this order.
    await c.query("UPDATE rastreia.commerce_card_payments SET status='REVIEW_REQUIRED',review_reason='CREATE_OUTCOME_UNKNOWN' WHERE order_id=$1",[id]);
   }
   return;
  }
  if(!p.provider_id||!p.tax_id)return;
  if(connection.taxId!==p.tax_id)throw unavailable();
  const collections=await connection.api.collections(p.provider_id);
  const paid=collections.filter(v=>v.status==='PAID'&&v.paidAt);
  if(paid.length!==1)return;
  const charge=paid[0]!;
  if(charge.amount!==undefined){const cents=Math.round(charge.amount*100);if(cents!==Number(p.amount))return;}
  await withTransaction(db,tx=>tx.query('SELECT rastreia.commerce_card_settle($1,$2,$3,$4)',[id,cents(charge.amount),charge.collectionId,charge.paidAt!]));
 }finally{try{if(locked)await c.query("SELECT pg_advisory_unlock(hashtext('commerce-card:'||$1))",[id]);}finally{c.release();}}
}
function cents(value:number){const rounded=Math.round(value*100);if(!Number.isSafeInteger(rounded))throw new Error('BTG_AMOUNT_INVALID');return rounded;}
async function maxInstallments(db:Database,orderId:string){
 const row=await db.query<{card_max_installments:number}>('SELECT s.card_max_installments FROM rastreia.commerce_payment_settings s JOIN rastreia.commerce_orders o ON o.store_id=s.store_id WHERE o.id=$1',[orderId]);
 return row.rows[0]?.card_max_installments??1;
}
export async function maintainCommerceCard(db:Database,env:AppEnv){
 if(!env.BTG_ENABLED)return;
 const rows=await db.query<{order_id:string}>(`SELECT order_id FROM rastreia.commerce_card_payments WHERE paid_at IS NULL AND next_check_at<=now()
 AND created_at>now()-interval '7 days' AND (tax_id IS NOT NULL OR status='CREATED') ORDER BY (expires_at>now()) DESC,next_check_at LIMIT 3`);
 let failed=0;
 await Promise.all(rows.rows.map(async row=>{try{await processCardOrder(db,env,row.order_id);}catch{failed++;}}));
 if(failed)throw new Error('CARD_RECONCILIATION_RETRY_REQUIRED');
}
