import type { PoolClient } from 'pg';
import type { AppEnv } from '../../config/env.js';
import { withTransaction,type Database } from '../../database/pool.js';
import { decryptPayload,encryptPayload } from '../../shared/encrypted-payload.js';
import { AppError } from '../../shared/errors.js';
import { BTG_SCOPE,tokenSchema,type BtgTokens } from '../../integrations/btg/btg.oauth.js';
import { BtgPixClient,assertCharge,bankCents } from '../../integrations/btg/btg.pix.js';

const unavailable=()=>new AppError(409,'BILLING_RECEIVER_NOT_READY','A conta recebedora da plataforma não está autorizada para cobrar.');
/** Receiving identity when charges can be created; null keeps invoices as drafts, as before. */
export async function receiverIdentity(c:PoolClient,env:AppEnv) {
 if(!env.BTG_ENABLED||!env.BTG_ENCRYPTION_SECRET||env.BTG_ENCRYPTION_SECRET.length<32)return null;
 const ready=(await c.query<{application_version:number;token_application_version:number;enabled:boolean}>(
  'SELECT application_version,token_application_version,enabled FROM rastreia.btg_receiver_credentials()')).rows[0];
 if(!ready?.enabled||ready.token_application_version!==ready.application_version)return null;
 const taxId=decryptPayload<{taxId:string}>((await c.query<{tax_id_encrypted:string}>('SELECT tax_id_encrypted FROM rastreia.btg_receiver_identity()')).rows[0]!.tax_id_encrypted,
  env.BTG_ENCRYPTION_SECRET).taxId.replace(/\D/g,'');
 if(!/^\d{14}$/.test(taxId))return null;
 return {taxId,pixKey:(await c.query<{pix_key:string}>('SELECT pix_key FROM rastreia.btg_receiver_identity()')).rows[0]!.pix_key};
}
/** Trusted server only. The receiver is the platform's own BTG company; sandbox never settles invoices. */
async function receiverConnection(db:Database,env:AppEnv,fetcher:typeof fetch){
 if(!env.BTG_ENABLED||!env.BTG_ENCRYPTION_SECRET||env.BTG_ENCRYPTION_SECRET.length<32)throw unavailable();
 return withTransaction(db,async c=>{
  const ready=await receiverIdentity(c,env);if(!ready)throw unavailable();
  const credential=(await c.query<{client_id:string;secrets_encrypted:string}>('SELECT client_id,secrets_encrypted FROM rastreia.btg_receiver_credentials()')).rows[0]!;
  const clientSecret=decryptPayload<{clientSecret?:string}>(credential.secrets_encrypted,env.BTG_ENCRYPTION_SECRET).clientSecret;
  const row=(await c.query<{tokens_encrypted:string;expires_at:Date}>('SELECT tokens_encrypted,expires_at FROM rastreia.btg_receiver_tokens()')).rows[0];
  if(!row||!clientSecret)throw unavailable();
  let tokens=decryptPayload<BtgTokens>(row.tokens_encrypted,env.BTG_ENCRYPTION_SECRET);
  if(new Date(row.expires_at).getTime()<Date.now()+60000){
   try{
    const response=await fetcher('https://id.btgpactual.com/oauth2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded',
     Authorization:`Basic ${Buffer.from(`${credential.client_id}:${clientSecret}`).toString('base64')}`},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:tokens.refresh_token})});
    if(!response.ok)throw unavailable();
    const refreshed=tokenSchema.parse(await response.json());if(!BTG_SCOPE.split(' ').every(s=>refreshed.scope.split(' ').includes(s)))throw unavailable();
    tokens={...tokens,...refreshed};
    await c.query('SELECT rastreia.btg_receiver_update_tokens($1,$2)',[encryptPayload(tokens,env.BTG_ENCRYPTION_SECRET),new Date(Date.now()+refreshed.expires_in*1000)]);
   }catch{throw unavailable();}
  }
  return {api:new BtgPixClient(tokens.access_token,ready.taxId,fetcher),taxId:ready.taxId,pixKey:ready.pixKey};
 });
}
interface ChargeRow {id:string;status:string;amount_cents:string;expires_at:Date;created_at:Date;tax_id:string|null;pix_key:string|null;
 provider_id:string|null;tx_id:string|null;location_id:string|null;}
// BtgPixClient labels every charge with its own id; here the id is the charge row, never an order.
const displayText=(id:string)=>`Rastreia ${id}`;
export async function processInvoiceCharge(db:Database,env:AppEnv,id:string,fetcher:typeof fetch=fetch){
 if(!env.BTG_ENABLED)return;
 const c=await db.connect();let locked=false;
 try{
  // Session lock spans the external call; REQUESTED is committed before any POST.
  locked=(await c.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtext('invoice-pix:'||$1)) AS locked",[id])).rows[0]!.locked;if(!locked)return;
  const p=(await c.query<ChargeRow>(`SELECT id,status,amount_cents,expires_at,created_at,tax_id,pix_key,provider_id,tx_id,location_id
   FROM rastreia.invoice_pix_charges WHERE id=$1 AND paid_at IS NULL AND next_check_at<=now()`,[id])).rows[0];if(!p)return;
  await c.query("UPDATE rastreia.invoice_pix_charges SET next_check_at=now()+CASE WHEN status IN ('CREATED','REQUESTED','PENDING') THEN interval '60 seconds' ELSE interval '10 minutes' END WHERE id=$1",[id]);
  if(p.status==='CREATED'){
   if(new Date(p.expires_at).getTime()<=Date.now()+30000){await c.query("UPDATE rastreia.invoice_pix_charges SET status='EXPIRED' WHERE id=$1",[id]);return;}
   const connection=await receiverConnection(db,env,fetcher);
   await connection.api.validateAccount();
   await c.query("UPDATE rastreia.invoice_pix_charges SET status='REQUESTED',tax_id=$2,pix_key=$3 WHERE id=$1",[id,connection.taxId,connection.pixKey]);
   try{
    const charge=await connection.api.create({orderId:id,pixKey:connection.pixKey,amountCents:Number(p.amount_cents),expiresIn:Math.max(1,Math.floor((new Date(p.expires_at).getTime()-Date.now())/1000))});
    await c.query(`UPDATE rastreia.invoice_pix_charges SET status=CASE WHEN expires_at>now() THEN 'PENDING' ELSE 'EXPIRED' END,
     provider_id=$2,tx_id=$3,location_id=$4,emv=$5,failure_reason=NULL WHERE id=$1`,[id,charge.id,charge.txId,charge.location.id,charge.emv]);
   }catch{
    // A timeout may have created the charge. Never POST again for this row; the poll adopts or fails it.
    await c.query("UPDATE rastreia.invoice_pix_charges SET failure_reason='CREATE_ERROR' WHERE id=$1",[id]);
   }
   return;
  }
  // A receiver change cannot follow or settle a charge created for another account.
  if(!p.tax_id||!p.pix_key)return;
  const connection=await receiverConnection(db,env,fetcher);
  if(connection.taxId!==p.tax_id)return;
  const charges=await connection.api.find(new Date(p.created_at),p.location_id);
  const matches=charges.filter(v=>p.provider_id?v.id===p.provider_id:v.displayText===displayText(id));
  if(matches.length===0){
   if(p.status==='REQUESTED'&&Date.now()-new Date(p.created_at).getTime()>120000)
    await c.query("UPDATE rastreia.invoice_pix_charges SET status='FAILED',failure_reason=COALESCE(failure_reason,'CREATE_NOT_FOUND') WHERE id=$1",[id]);
   return;
  }
  if(matches.length!==1)return;
  const charge=matches[0]!;assertCharge(charge,{taxId:p.tax_id,pixKey:p.pix_key,amountCents:Number(p.amount_cents),providerId:p.provider_id,txId:p.tx_id,locationId:p.location_id});
  await c.query("UPDATE rastreia.invoice_pix_charges SET provider_id=$2,tx_id=$3,location_id=$4,status=CASE WHEN status='REQUESTED' THEN 'PENDING' ELSE status END WHERE id=$1",
   [id,charge.id,charge.txId,charge.location.id]);
  if(charge.status==='PAID'&&charge.paymentInfo){
   const info=charge.paymentInfo;
   await withTransaction(db,tx=>tx.query('SELECT rastreia.invoice_pix_settle($1,$2,$3,$4)',[id,bankCents(info.paidAmount),info.endToEndId,info.paymentDate]));
  }else if(p.status==='PENDING'&&new Date(p.expires_at).getTime()<=Date.now())
   await c.query("UPDATE rastreia.invoice_pix_charges SET status='EXPIRED' WHERE id=$1 AND paid_at IS NULL",[id]);
 }finally{try{if(locked)await c.query("SELECT pg_advisory_unlock(hashtext('invoice-pix:'||$1))",[id]);}finally{c.release();}}
}
export async function maintainInvoicePix(db:Database,env:AppEnv,fetcher:typeof fetch=fetch){
 if(!env.BTG_ENABLED)return;
 const rows=await db.query<{id:string}>(`SELECT id FROM rastreia.invoice_pix_charges WHERE paid_at IS NULL AND next_check_at<=now() AND created_at>now()-interval '30 days'
  AND (status IN ('CREATED','REQUESTED','PENDING') OR (status IN ('EXPIRED','CANCELLED','REVIEW_REQUIRED') AND provider_id IS NOT NULL AND expires_at>now()-interval '7 days'))
  ORDER BY (status IN ('CREATED','REQUESTED','PENDING')) DESC,next_check_at LIMIT 5`);
 await Promise.all(rows.rows.map(async row=>{try{await processInvoiceCharge(db,env,row.id,fetcher);}catch{/* The row is retried on its next check. */}}));
}
