import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CloudinaryObjectStorage } from './object-storage.js';
import { parseAppEnv } from '../../config/env.js';

const env = parseAppEnv({
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://unused:unused@localhost/unused',
  JWT_ACCESS_SECRET: 'a'.repeat(40), JWT_REFRESH_SECRET: 'b'.repeat(40), TRACKING_TOKEN_PEPPER: 'c'.repeat(40),
  CLOUDINARY_CLOUD_NAME: 'test-cloud', CLOUDINARY_API_KEY: 'test-key', CLOUDINARY_API_SECRET: 'test-secret', CLOUDINARY_FOLDER: 'rastreiaUDI',
});

interface Call { url: string; body: string }
/** Fixed host only: the fake answers as api.cloudinary.com and res.cloudinary.com would. */
function fakeFetch(responses: { upload?: unknown; downloadStatus?: number; downloadBody?: string; destroy?: unknown }) {
  const calls: Call[] = [];
  const fetcher = (async (url: URL, init?: RequestInit) => {
    const target = url.toString();
    calls.push({ url: target, body: typeof init?.body === 'string' ? init.body : '' });
    if (target.startsWith('https://api.cloudinary.com/') && target.includes('/image/upload')) return new Response(JSON.stringify(responses.upload ?? { public_id: 'x' }), { status: 200 });
    if (target.startsWith('https://api.cloudinary.com/') && target.includes('/image/destroy')) return new Response(JSON.stringify(responses.destroy ?? { result: 'ok' }), { status: 200 });
    return new Response(responses.downloadBody ?? 'bytes', { status: responses.downloadStatus ?? 200 });
  }) as typeof fetch;
  return { calls, fetcher };
}
const bodyOf = (call: Call) => new URLSearchParams(call.body);
const validSignature = (params: Record<string, string>, call: Call) => {
  const body = bodyOf(call);
  // The provider signs the sorted parameters it sent; the fake recomputes from the same set.
  const pairs = Object.entries(params).filter(([name]) => name !== 'file' && name !== 'api_key').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHmac('sha1', env.CLOUDINARY_API_SECRET).update(pairs.map(([name, value]) => `${name}=${value}`).join('&')).digest('hex')
    === body.get('signature') && [...pairs].every(([name, value]) => body.get(name) === value);
};

describe('Cloudinary object storage', () => {
  it('uploads inside the configured folder with a valid signature and returns the delivery URL', async () => {
    const { calls, fetcher } = fakeFetch({});
    const storage = new CloudinaryObjectStorage(env, fetcher);
    const url = await storage.put('tenant-a/catalog/store-b/product-c/uuid-d.webp', Buffer.from('image'));
    expect(calls[0]!.url).toBe('https://api.cloudinary.com/v1_1/test-cloud/image/upload');
    expect(bodyOf(calls[0]!).get('public_id')).toBe('rastreiaUDI/tenant-a/catalog/store-b/product-c/uuid-d');
    expect(bodyOf(calls[0]!).get('file')).toMatch(/^data:image\/webp;base64,/);
    expect(validSignature({ public_id: 'rastreiaUDI/tenant-a/catalog/store-b/product-c/uuid-d' }, calls[0]!)).toBe(true);
    expect(url.objectUrl).toBe('https://res.cloudinary.com/test-cloud/image/upload/v1/rastreiaUDI/tenant-a/catalog/store-b/product-c/uuid-d.webp');
  });
  it('serves the stored bytes through the fixed delivery host', async () => {
    const { calls, fetcher } = fakeFetch({ downloadBody: 'image-bytes' });
    const storage = new CloudinaryObjectStorage(env, fetcher);
    const stream = await storage.open('tenant-a/storefront/store-b/uuid-c.webp');
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    expect(Buffer.concat(chunks).toString()).toBe('image-bytes');
    expect(calls[0]!.url).toBe('https://res.cloudinary.com/test-cloud/image/upload/v1/rastreiaUDI/tenant-a/storefront/store-b/uuid-c.webp');
  });
  it('destroys with the public id and treats an already removed asset as success', async () => {
    const { calls, fetcher } = fakeFetch({ destroy: { result: 'ok' } });
    const storage = new CloudinaryObjectStorage(env, fetcher);
    await storage.remove('tenant-a/catalog/store-b/product-c/uuid-d.webp');
    expect(calls[0]!.url).toBe('https://api.cloudinary.com/v1_1/test-cloud/image/destroy');
    expect(bodyOf(calls[0]!).get('public_id')).toBe('rastreiaUDI/tenant-a/catalog/store-b/product-c/uuid-d');
    expect(bodyOf(calls[0]!).get('invalidate')).toBe('true');
    expect(validSignature({ public_id: 'rastreiaUDI/tenant-a/catalog/store-b/product-c/uuid-d', invalidate: 'true' }, calls[0]!)).toBe(true);
    // "not found" (double cleanup) must not throw.
    const missing = fakeFetch({ destroy: { result: 'not found' } });
    await expect(new CloudinaryObjectStorage(env, missing.fetcher).remove('tenant-a/x/y.webp')).resolves.toBeUndefined();
  });
  it('rejects keys outside the supported pattern', async () => {
    const storage = new CloudinaryObjectStorage(env);
    await expect(storage.put('../escape/webp', Buffer.from('x'))).rejects.toMatchObject({ message: 'OBJECT_KEY_INVALID' });
    await expect(storage.open('no-extension')).rejects.toMatchObject({ message: 'OBJECT_KEY_INVALID' });
  });
});
