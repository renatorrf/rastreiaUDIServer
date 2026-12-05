import { describe,expect,it,vi } from 'vitest';
import { BtgPaymentLinkClient,assertCollection,assertLink,linkCents } from './btg.payment-link.js';

const linkPayload={paymentLinkId:'97c8ac0a-89cb-4bbe-842b-d4e79a685c39',name:'Rastreia pedido abc',amount:57.5,status:'ACTIVE' as const,
  linkUrl:'https://link-uat.btgpactual.com/JK9GbsH49HEi69S',type:'SINGLE' as const,createdAt:'2026-12-05T12:00:00Z',updatedAt:'2026-12-05T12:00:00Z'};

describe('BTG payment link client',()=>{
  it('creates a SINGLE credit-card link bounded by value and installments, and validates the echo',async()=>{
    const fetcher=vi.fn(async(url:string,init:RequestInit)=>{
      const body=JSON.parse(String(init.body as string)) as Record<string,unknown>;
      expect(url).toBe('https://api.empresas.btgpactual.com/companies/12345678000199/banking/payment-link');
      expect(body).toMatchObject({paymentMethods:['CREDIT_CARD'],type:'SINGLE',amount:57.5,
        details:{limits:{maxInstallments:11,maxPayments:1},card:{transferCardFeesToPayer:false}}});
      return new Response(JSON.stringify(linkPayload),{status:201});
    });
    const client=new BtgPaymentLinkClient('token','12345678000199','production',fetcher as typeof fetch);
    const link=await client.create({name:'Rastreia pedido abc',amountCents:5750,description:'Pedido catalogo #x',expiresAt:new Date('2026-12-05T12:15:00Z'),maxInstallments:12,maxPayments:1});
    expect(link.paymentLinkId).toBe(linkPayload.paymentLinkId);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('clamps installments to the R$ 5 minimum rule and rejects links below the charge floor',async()=>{
    const bodies:unknown[]=[];
    const fetcher=vi.fn(async(_url:string,init:RequestInit)=>{bodies.push(JSON.parse(String(init.body as string)));return new Response(JSON.stringify({...linkPayload,amount:19.99}),{status:201});});
    const client=new BtgPaymentLinkClient('token','12345678000199','production',fetcher as typeof fetch);
    await client.create({name:'x',amountCents:1999,description:'',expiresAt:new Date(),maxInstallments:24,maxPayments:1});
    expect((bodies[0] as {details:{limits:{maxInstallments:number}}}).details.limits.maxInstallments).toBe(3);
    await expect(client.create({name:'x',amountCents:499,description:'',expiresAt:new Date(),maxInstallments:1,maxPayments:1})).rejects.toThrow('BTG_LINK_BELOW_MINIMUM');
  });
  it('rejects an amount, type or id that differs from the saved charge and lists collections by id',async()=>{
    expect(()=>assertLink({...linkPayload,amount:40},{amountCents:5750})).toThrow('BTG_LINK_MISMATCH');
    expect(()=>assertLink({...linkPayload,type:'MULTIPLE'},{amountCents:5750})).toThrow('BTG_LINK_MISMATCH');
    expect(()=>assertLink(linkPayload,{amountCents:5750,providerId:'other'})).toThrow('BTG_LINK_MISMATCH');
    assertLink(linkPayload,{amountCents:5750,providerId:linkPayload.paymentLinkId});
    const collection={collectionId:'0300e0fe-2ea4-4b01-bddf-7b23604e00c0',amount:57.5,status:'PAID' as const,type:'CREDIT_CARD' as const,paidAt:'2026-12-05T12:01:00Z'};
    assertCollection(collection,{amountCents:5750,collectionId:collection.collectionId});
    expect(()=>assertCollection({...collection,amount:1},{amountCents:5750})).toThrow('BTG_COLLECTION_MISMATCH');
    expect(linkCents(collection.amount)).toBe(5750);
    const fetcher=vi.fn(async(url:string)=>{expect(url).toContain(`/${linkPayload.paymentLinkId}/collection?pageSize=10&pageNumber=1`);return new Response(JSON.stringify({data:[collection]}),{status:200});});
    const client=new BtgPaymentLinkClient('token','12345678000199','production',fetcher as typeof fetch);
    const paid=await client.collections(linkPayload.paymentLinkId);
    expect(paid).toHaveLength(1);expect(paid[0]!.status).toBe('PAID');
    expect(paid[0]!.collectionId).toBe(collection.collectionId);
  });
  it('uses the sandbox host only for sandbox credentials and fails closed on provider errors',async()=>{
    const urls:string[]=[];
    const fetcher=vi.fn(async(url:string)=>{urls.push(url);return new Response('boom',{status:503});});
    const client=new BtgPaymentLinkClient('token','12345678000199','sandbox',fetcher as typeof fetch);
    await expect(client.collections('id')).rejects.toMatchObject({code:'BTG_CARD_UNAVAILABLE'});
    expect(urls[0]).toContain('https://api.sandbox.empresas.btgpactual.com/');
    expect(()=>new BtgPaymentLinkClient('token','1234','production')).toThrow('BTG_CNPJ_REQUIRED');
  });
});
