import type { PoolClient } from 'pg';
import type { Database } from '../../database/pool.js';
import { withPlatformTransaction, withTransaction } from '../../database/pool.js';
import type { PlatformAuthContext } from '../../modules/auth/auth.types.js';
import type { AppEnv } from '../../config/env.js';
import { decryptPayload, encryptPayload } from '../../shared/encrypted-payload.js';
import type { BtgCredentials, BtgPlatformState, BtgTokens } from './btg.oauth.js';

export interface BtgReceiverStore {
  /** Application of the receiver; null when unknown or not a production application. */
  application(this:void,applicationId:string):Promise<BtgCredentials|null>;
  begin(this:void,auth:PlatformAuthContext,state:BtgPlatformState,stateHash:string,browserHash:string):Promise<boolean>;
  consume(this:void,stateHash:string,browserHash:string):Promise<boolean>;
  save(this:void,stateHash:string,tokens:BtgTokens):Promise<boolean>;
}
/** Receiving account of the platform (SQL functions of migration 0082). */
export const btgReceiverSql={
 application:async(c:PoolClient,env:AppEnv,applicationId:string)=>{
  const row=(await c.query<{client_id:string;secrets_encrypted:string;application_version:number;mode:string}>(
   'SELECT client_id,secrets_encrypted,application_version,mode FROM rastreia.btg_receiver_application($1)',[applicationId])).rows[0];
  if(!row||row.mode!=='production')return null;
  const secret=decryptPayload<{clientSecret?:string}>(row.secrets_encrypted,env.BTG_ENCRYPTION_SECRET).clientSecret;
  return secret?{mode:'production' as const,clientId:row.client_id,clientSecret:secret,version:row.application_version}:null;
 },
 begin:async(c:PoolClient,state:BtgPlatformState,stateHash:string,browserHash:string)=>(await c.query<{ok:boolean}>(
  "SELECT rastreia.btg_receiver_authorization_begin($1,$2,$3,now()+interval '10 minutes') AS ok",[state.applicationId,stateHash,browserHash])).rows[0]!.ok,
};
export function createBtgReceiverStore(db:Database,env:AppEnv):BtgReceiverStore {
 return {
  application:id=>withTransaction(db,c=>btgReceiverSql.application(c,env,id)),
  // Runs with the Master context, so the SQL function sees is_master().
  begin:(auth,state,stateHash,browserHash)=>withPlatformTransaction(db,auth,c=>btgReceiverSql.begin(c,state,stateHash,browserHash)),
  consume:(stateHash,browserHash)=>withTransaction(db,async c=>
   (await c.query('SELECT taken_admin FROM rastreia.btg_receiver_authorization_consume($1,$2)',[stateHash,browserHash])).rowCount===1),
  save:(stateHash,tokens)=>withTransaction(db,async c=>(await c.query<{ok:boolean}>(
   "SELECT rastreia.btg_receiver_authorization_save($1,$2,now()+$3::bigint*interval '1 second') AS ok",
   [stateHash,encryptPayload(tokens,env.BTG_ENCRYPTION_SECRET),tokens.expires_in])).rows[0]!.ok),
 };
}
