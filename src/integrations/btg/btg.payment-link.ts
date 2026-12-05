import { z } from 'zod';
import { AppError } from '../../shared/errors.js';

// Online card charges go through BTG Pay payment links; the customer pays on the
// bank-hosted page and no card data ever reaches this server.
const amount = z.number().finite().positive();
export const paymentLinkStatus = z.enum(['ACTIVE','INACTIVE','EXPIRED','CANCELED','PAID']);
export const paymentLink = z.object({
  paymentLinkId:z.string().min(8).max(64),name:z.string().min(1).max(100),
  amount,status:paymentLinkStatus,linkUrl:z.string().min(8).max(2048),
  type:z.enum(['SINGLE','MULTIPLE']),
  createdAt:z.string().min(4).max(64).optional(),updatedAt:z.string().min(4).max(64).optional(),
});
export type PaymentLink=z.infer<typeof paymentLink>;
export const collectionStatus = z.enum(['CANCELED','CANCELING','CREATED','EXPIRED','FAILED','UPDATING','PAID','PROCESSING','UPDATED']);
export const linkCollection = z.object({
  collectionId:z.string().min(8).max(64),amount,status:collectionStatus,type:z.literal('CREDIT_CARD'),
  paidAt:z.string().min(4).max(64).optional(),createdAt:z.string().min(4).max(64).optional(),updatedAt:z.string().min(4).max(64).optional(),
});
export type LinkCollection=z.infer<typeof linkCollection>;
export function linkCents(value:number){const cents=Math.round(value*100);if(!Number.isSafeInteger(cents)||Math.abs(value*100-cents)>0.00001)throw new Error('BTG_AMOUNT_INVALID');return cents;}
export function assertLink(link:PaymentLink,expected:{amountCents:number;providerId?:string|null}){
  if(linkCents(link.amount)!==expected.amountCents||(expected.providerId&&link.paymentLinkId!==expected.providerId)||link.type!=='SINGLE')throw new Error('BTG_LINK_MISMATCH');
}
export function assertCollection(collection:LinkCollection,expected:{amountCents:number;providerId?:string|null;collectionId?:string|null}){
  if(linkCents(collection.amount)!==expected.amountCents||(expected.collectionId&&collection.collectionId!==expected.collectionId))throw new Error('BTG_COLLECTION_MISMATCH');
}
export class BtgPaymentLinkClient {
  constructor(private readonly token:string,private readonly taxId:string,private readonly mode:'sandbox'|'production',private readonly fetcher:typeof fetch=fetch){if(!/^\d{14}$/.test(taxId))throw new Error('BTG_CNPJ_REQUIRED');}
  private get base(){return this.mode==='sandbox'?'https://api.sandbox.empresas.btgpactual.com':'https://api.empresas.btgpactual.com';}
  private async request(path:string,init?:RequestInit){
    const response=await this.fetcher(`${this.base}/companies/${this.taxId}/banking/payment-link${path}`,{redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:`Bearer ${this.token}`,Accept:'application/json',...(init?.body?{'Content-Type':'application/json'}:{})},...init});
    if(!response.ok)throw new AppError(502,'BTG_CARD_UNAVAILABLE','Não foi possível falar com o BTG. Tente novamente em instantes.');
    if(response.status===204)return null;
    return response.json();
  }
  async create(input:{name:string;amountCents:number;description:string;expiresAt:Date;maxInstallments:number;maxPayments:number}){
    if(input.amountCents<500)throw new Error('BTG_LINK_BELOW_MINIMUM');
    const maxInstallments=Math.max(1,Math.min(24,input.maxInstallments,Math.floor(input.amountCents/500)));
    const link=paymentLink.parse(await this.request('',{method:'POST',body:JSON.stringify({
      name:input.name,amount:input.amountCents/100,description:input.description,
      paymentMethods:['CREDIT_CARD'],type:'SINGLE',
      notifications:{deliveryMediums:[]},
      schedule:{startAt:new Date().toISOString(),endAt:input.expiresAt.toISOString()},
      details:{limits:{maxInstallments,maxPayments:input.maxPayments},card:{transferCardFeesToPayer:false}},
    })}));
    assertLink(link,{amountCents:input.amountCents});
    if(link.status!=='ACTIVE')throw new Error('BTG_LINK_NOT_ACTIVE');
    return link;
  }
  async collections(paymentLinkId:string){
    const result=z.object({data:z.array(linkCollection)}).parse(await this.request(`/${paymentLinkId}/collection?pageSize=10&pageNumber=1`));
    return result.data;
  }
}
