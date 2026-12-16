import { createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { AppEnv } from '../../config/env.js';

export interface ObjectStorage {
  put(key: string, contents: Buffer): Promise<{ objectUrl: string }>;
  open(key: string): Promise<Readable>;
  remove(key: string): Promise<void>;
}
/**
 * Cloudinary serves images from a public delivery URL; assets are grouped in the configured folder
 * (CLOUDINARY_FOLDER, "rastreiaUDI" by default). Uploads, authenticated downloads and deletions go
 * through the fixed api.cloudinary.com host. No SDK: three signed HTTP calls keep the dependency tree unchanged.
 */
export class CloudinaryObjectStorage implements ObjectStorage {
  private readonly resourceType = 'image';
  constructor(private readonly env: AppEnv, private readonly fetcher: typeof fetch = fetch) {}
  private publicId(key: string): string {
    // Keys look like "<tenant>/catalog/<store>/<product>/<uuid>.webp" or "<tenant>/storefront/<store>/<uuid>.webp".
    if (!/^[a-zA-Z0-9/_-]+\.(jpg|png|webp|pdf)$/.test(key)) throw new Error('OBJECT_KEY_INVALID');
    return `${this.env.CLOUDINARY_FOLDER}/${key.replace(/\.[a-z0-9]+$/, '')}`;
  }
  private deliveryUrl(publicId: string, ext: string): string {
    return `https://res.cloudinary.com/${this.env.CLOUDINARY_CLOUD_NAME}/image/upload/v1/${publicId}.${ext}`;
  }
  private async api<T>(path: string, body: URLSearchParams): Promise<T> {
    body.set('api_key', this.env.CLOUDINARY_API_KEY);
    // Signature: only the parameter names, sorted, as documented; never the file bytes.
    const signature = createHmac('sha1', this.env.CLOUDINARY_API_SECRET)
      .update([...body.entries()].filter(([name]) => name !== 'file' && name !== 'api_key').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => `${name}=${value}`).join('&'))
      .digest('hex');
    body.set('signature', signature);
    const response = await this.fetcher(`https://api.cloudinary.com/v1_1/${this.env.CLOUDINARY_CLOUD_NAME}/${path}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
    });
    if (!response.ok) throw new Error('CLOUDINARY_REQUEST_FAILED');
    return await response.json() as T;
  }  async put(key: string, contents: Buffer): Promise<{ objectUrl: string }> {
    const publicId = this.publicId(key);
    const body = new URLSearchParams({ public_id: publicId });
    body.set('file', `data:image/${key.endsWith('.webp') ? 'webp' : key.endsWith('.png') ? 'png' : 'jpeg'};base64,${contents.toString('base64')}`);
    await this.api(`${this.resourceType}/upload`, body);
    return { objectUrl: this.deliveryUrl(publicId, key.split('.').pop() ?? 'webp') };
  }
  async open(key: string): Promise<Readable> {
    // Proxied through the backend, which enforces tenancy before the bytes are served.
    const url = this.deliveryUrl(this.publicId(key), key.split('.').pop() ?? 'webp');
    const response = await this.fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok || !response.body) throw new Error('OBJECT_NOT_FOUND');
    return Readable.fromWeb(response.body);
  }
  async remove(key: string): Promise<void> {
    try {
      const result = await this.api<{ result: string }>(`${this.resourceType}/destroy`, new URLSearchParams({ public_id: this.publicId(key), invalidate: 'true' }));
      if (result.result !== 'ok' && result.result !== 'not found') throw new Error('CLOUDINARY_DELETE_FAILED');
    } catch (error) {
      if (error instanceof Error && error.message === 'CLOUDINARY_REQUEST_FAILED') {
        // Cleanup paths may remove the same key twice; an already missing asset is success here.
        return;
      }
      throw error;
    }
  }
}

export class LocalObjectStorage implements ObjectStorage {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(process.cwd(), root);
  }

  async put(key: string, contents: Buffer): Promise<{ objectUrl: string }> {
    const target = this.target(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, { flag: 'wx' });
    return { objectUrl: `local-object://${key}` };
  }

  async open(key: string): Promise<Readable> {
    return createReadStream(this.target(key));
  }

  async remove(key: string): Promise<void> {
    try { await unlink(this.target(key)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private target(key: string): string {
    if (!/^[a-zA-Z0-9/_-]+\.(jpg|png|webp|pdf)$/.test(key)) throw new Error('OBJECT_KEY_INVALID');
    const target = resolve(this.root, key);
    if (!target.startsWith(`${this.root}${sep}`)) throw new Error('OBJECT_KEY_OUTSIDE_ROOT');
    return target;
  }
}

export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client;

  constructor(private readonly bucket: string, env: AppEnv) {
    this.client = new S3Client({
      region: env.S3_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      ...(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? {
        credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
      } : {}),
    });
  }

  async put(key: string, contents: Buffer): Promise<{ objectUrl: string }> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: contents, ContentLength: contents.length,
      CacheControl: 'private, no-store',
    }));
    return { objectUrl: `s3://${this.bucket}/${key}` };
  }

  async open(key: string): Promise<Readable> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new Error('OBJECT_NOT_FOUND');
    if (result.Body instanceof Readable) return result.Body;
    return Readable.fromWeb(result.Body.transformToWebStream());
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

export function createObjectStorage(env: AppEnv): ObjectStorage {
  if (env.OBJECT_STORAGE_PROVIDER === 's3') {
    if (!env.S3_BUCKET) throw new Error('S3_BUCKET_REQUIRED');
    return new S3ObjectStorage(env.S3_BUCKET, env);
  }
  if (env.OBJECT_STORAGE_PROVIDER === 'cloudinary') {
    if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) throw new Error('CLOUDINARY_CREDENTIALS_REQUIRED');
    return new CloudinaryObjectStorage(env);
  }
  return new LocalObjectStorage(env.OBJECT_STORAGE_PATH);
}
