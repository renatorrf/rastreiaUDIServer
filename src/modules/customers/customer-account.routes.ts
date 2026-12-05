import argon2 from 'argon2';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withRuntimeTransaction, type Database } from '../../database/pool.js';
import { AppError, conflict, notFound, unauthorized } from '../../shared/errors.js';
import { assertIdentity, passwordOptions, setIdentity } from '../auth/identity.service.js';
import { cartTokenHash } from '../commerce/cart.routes.js';
import { slugSchema } from '../commerce/inventory.schemas.js';
import { normalizeCustomerPhone } from './customer-phone.js';

const addressFields = z.object({
  label: z.string().trim().max(40).default(''),
  recipientName: z.string().trim().min(2).max(160),
  addressLine: z.string().trim().min(3).max(240),
  addressNumber: z.string().trim().min(1).max(30),
  complement: z.string().trim().max(120).nullable().optional(),
  neighborhood: z.string().trim().max(120).default(''),
  city: z.string().trim().min(2).max(120),
  state: z.string().trim().length(2).toUpperCase(),
  postalCode: z.string().trim().max(12).default(''),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const signUpSchema = z.object({
  storeSlug: slugSchema,
  firstName: z.string().trim().min(2).max(80),
  lastName: z.string().trim().max(120).default(''),
  whatsapp: z.string().trim().min(10).max(25),
  password: z.string().min(8).max(200),
  consent: z.literal(true),
  address: addressFields.strict(),
}).strict();

const addressSchema = addressFields.extend({ id: z.uuid().optional(), isDefault: z.boolean().default(false) }).strict();
const cartParams = z.object({ id: z.uuid() });

/** Customer identity only: sets app.user_id and never a tenant. No tracking-session fallback. */
export async function withCustomerIdentity<T>(database: Database, env: AppEnv, request: FastifyRequest,
  callback: (client: PoolClient) => Promise<T>): Promise<T> {
  const identity = await assertIdentity(database, env, request.headers.authorization);
  return withRuntimeTransaction(database, async client => {
    await setIdentity(client, identity.userId);
    const account = (await client.query<{ must_change_password: boolean }>(
      'SELECT must_change_password FROM users WHERE id=$1', [identity.userId])).rows[0];
    if (account?.must_change_password) throw conflict('Defina sua senha pessoal antes de continuar.');
    return callback(client);
  });
}

function accountError(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === 'P0002') throw notFound('Endereço ou loja não encontrados.');
  if (code === '22023') throw new AppError(422, 'CUSTOMER_DATA_INVALID', 'Confira o endereço e o WhatsApp informados.');
  if (code === '54000') throw conflict('Você já guardou o número máximo de endereços.');
  if (code === '42501') throw unauthorized('Entre com sua conta de cliente para continuar.');
  throw error;
}

export async function customerAccountRoutes(app: FastifyInstance, database: Database, env: AppEnv) {
  const identity = <T>(request: FastifyRequest, callback: (client: PoolClient) => Promise<T>) =>
    withCustomerIdentity(database, env, request, callback);
  const cartOwner = (request: FastifyRequest) => cartTokenHash(request.headers['x-commerce-cart-token']);

  // Anyone may create an account with a phone, a password and one address. An existing
  // account is never taken over or reset from this public route.
  app.post('/public/customers/sign-up', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = signUpSchema.parse(request.body);
    const phone = normalizeCustomerPhone(input.whatsapp);
    if (!/^[1-9]\d{9,10}$/.test(phone)) throw new AppError(422, 'CUSTOMER_DATA_INVALID', 'Informe um WhatsApp com DDD.');
    reply.header('Cache-Control', 'no-store');
    // Hashing happens before the transaction so argon2 never holds a pool connection.
    const passwordHash = await argon2.hash(input.password, passwordOptions);
    const a = input.address;
    let account: string | null | undefined;
    try {
      account = await withRuntimeTransaction(database, async client => (await client.query<{ id: string | null }>(
        'SELECT rastreia.customer_self_register($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS id',
        [input.storeSlug, input.firstName, input.lastName, phone, passwordHash, a.label, a.addressLine, a.addressNumber,
          a.complement ?? null, a.neighborhood, a.city, a.state, a.postalCode, a.latitude, a.longitude])).rows[0]?.id);
    } catch (error) { return accountError(error); }
    if (!account) throw conflict('Já existe uma conta para este WhatsApp. Entre com sua senha.');
    return reply.code(201).send({ accountCreated: true, whatsapp: phone });
  });

  app.get('/customer/addresses', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return identity(request, async client => ({ data:
      (await client.query<{ data: unknown }>('SELECT customer_address_list() AS data')).rows.map(row => row.data) }));
  });

  app.post('/customer/addresses', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const v = addressSchema.parse(request.body);
    reply.header('Cache-Control', 'no-store');
    try {
      return await identity(request, async client => {
        const data = (await client.query<{ data: unknown }>(
          'SELECT customer_address_save($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS data',
          [v.id ?? null, v.label, v.recipientName, v.addressLine, v.addressNumber, v.complement ?? null, v.neighborhood,
            v.city, v.state, v.postalCode, v.latitude, v.longitude, v.isDefault])).rows[0]!.data;
        return reply.code(v.id ? 200 : 201).send(data);
      });
    } catch (error) { return accountError(error); }
  });

  app.delete('/customer/addresses/:id', async (request, reply) => {
    const { id } = cartParams.parse(request.params);
    reply.header('Cache-Control', 'no-store');
    try {
      return await identity(request, async client => {
        const deleted = (await client.query<{ deleted: boolean }>(
          'SELECT customer_address_delete($1) AS deleted', [id])).rows[0]!.deleted;
        if (!deleted) throw notFound('Endereço não encontrado.');
        return { deleted: true };
      });
    } catch (error) { return accountError(error); }
  });

  // The cart decides the store, so the profile of that store is preferred over an older one.
  app.get('/customer/commerce/carts/:id/checkout-profile', async (request, reply) => {
    const { id } = cartParams.parse(request.params);
    const owner = cartOwner(request);
    reply.header('Cache-Control', 'no-store');
    try {
      return await identity(request, async client => {
        const data = (await client.query<{ data: unknown }>(
          'SELECT customer_commerce_checkout_profile($1,$2) AS data', [id, owner])).rows[0]?.data;
        if (!data) throw notFound('Complete seu cadastro antes de enviar pedidos.');
        return data;
      });
    } catch (error) { return accountError(error); }
  });

  app.put('/customer/commerce/carts/:id/checkout-address', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { id } = cartParams.parse(request.params);
    const { addressId } = z.object({ addressId: z.uuid() }).strict().parse(request.body);
    const owner = cartOwner(request);
    reply.header('Cache-Control', 'no-store');
    try {
      return await identity(request, async client => (await client.query<{ data: unknown }>(
        'SELECT customer_commerce_checkout_address($1,$2,$3) AS data', [id, owner, addressId])).rows[0]!.data);
    } catch (error) { return accountError(error); }
  });
}
