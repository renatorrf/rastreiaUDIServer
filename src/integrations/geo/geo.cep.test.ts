import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import { ZodError } from 'zod';
import type { GeocodingProvider, MapTilesProvider } from './geo-provider.js';
import { geoRoutes } from './geo.routes.js';

describe('public CEP lookup',()=>{
  const geocoding:GeocodingProvider={autocomplete:async()=>[]};
  const tiles:MapTilesProvider={getPublicStyleUrl:()=>null};
  async function serve(responder:(url:string,options:RequestInit)=>Promise<Response>){
    const app=Fastify();
    app.setErrorHandler((error:Error&{statusCode?:number;code?:string},_request,reply)=>reply.code(error instanceof ZodError?400:error instanceof AppError?error.statusCode:500)
      .send({error:{code:error instanceof AppError?error.code:'VALIDATION_ERROR',message:error.message}}));
    const calls:{url:string;redirect?:RequestRedirect}[]=[];
    await geoRoutes(app,{} as AppEnv,{} as Parameters<typeof geoRoutes>[2],geocoding,tiles,(async(url:string,options:RequestInit)=>{
      calls.push({url,redirect:options.redirect});return responder(url,options);}) as typeof fetch);
    return {app,calls};
  }

  it('returns the street of a valid CEP from the fixed host',async()=>{
    const {app,calls}=await serve(async()=>new Response(JSON.stringify({cep:'38400-000',logradouro:'Avenida Brasil',complemento:'até 2000',bairro:'Centro',localidade:'Uberlândia',uf:'MG',ibge:'3170206'}),{status:200}));
    const response=await app.inject({method:'GET',url:'/public/geo/cep/38400000'});
    expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({postalCode:'38400-000',addressLine:'Avenida Brasil',neighborhood:'Centro',city:'Uberlândia',state:'MG'});
    expect(calls).toEqual([{url:'https://viacep.com.br/ws/38400000/json/',redirect:'error'}]);
    await app.close();
  });

  it('maps an unknown CEP to 404 and a provider failure to 502, both leaving manual input possible',async()=>{
    const missing=await serve(async()=>new Response(JSON.stringify({erro:true}),{status:200}));
    const notFound=await missing.app.inject({method:'GET',url:'/public/geo/cep/00000000'});
    expect(notFound.statusCode).toBe(404);
    await missing.app.close();
    const down=await serve(async()=>new Response('unavailable',{status:503}));
    const unavailable=await down.app.inject({method:'GET',url:'/public/geo/cep/38400000'});
    expect(unavailable.statusCode).toBe(502);expect(unavailable.json().error.code).toBe('CEP_UNAVAILABLE');
    await down.app.close();
    const broken=await serve(async()=>{throw new Error('ECONNRESET');});
    expect((await broken.app.inject({method:'GET',url:'/public/geo/cep/38400000'})).statusCode).toBe(502);
    await broken.app.close();
  });

  it('rejects a malformed CEP before contacting the provider',async()=>{
    const {app,calls}=await serve(async()=>new Response('{}',{status:200}));
    expect((await app.inject({method:'GET',url:'/public/geo/cep/38400-000'})).statusCode).toBe(400);
    expect((await app.inject({method:'GET',url:'/public/geo/cep/abc'})).statusCode).toBe(400);
    expect(calls).toEqual([]);
    await app.close();
  });
});
