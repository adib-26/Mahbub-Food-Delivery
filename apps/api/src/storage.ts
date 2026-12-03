import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';

// Image bytes live in file storage (a local directory or an S3-compatible bucket). Database
// columns hold a reference such as "upload:public/<uuid>.webp". External https URLs, and data
// URLs written before the move to file storage, are stored as-is and pass through unchanged.
//
// public/  restaurant logos, banners and menu photos. Anyone may load them.
// private/ rider identity documents and delivery proofs. Served only through short-lived
//          signed URLs that the API issues to users allowed to see them.

export type FileVisibility = 'public' | 'private';
type ImageType = { extension: 'png' | 'jpg' | 'webp'; contentType: string };
type StoredFile = { body: Readable; contentLength?: number };

const REF_PREFIX = 'upload:';
const KEY_PATTERN = /^(public|private)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/;
const CONTENT_TYPES: Record<ImageType['extension'], string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const PRIVATE_URL_TTL_SECONDS = 60 * 60;
const MAX_IMAGE_PIXELS = 50_000_000;
// Expiry times are rounded up to this step so a signed URL stays identical for a while,
// which lets the browser reuse the image instead of downloading it on every refresh.
const PRIVATE_URL_STEP_SECONDS = 15 * 60;

export class ImageInputError extends Error {
  readonly status = 400;
}

export class InvalidImageError extends ImageInputError {
  constructor() {
    super('Upload a PNG, JPEG, or WebP image.');
    this.name = 'InvalidImageError';
  }
}

// Each stored file belongs to exactly one row, so replacing or deleting that row can safely
// delete the file. Pointing a row at another row's file would break that guarantee.
export class ForeignImageError extends ImageInputError {
  constructor() {
    super('That image belongs to another restaurant or menu item. Upload the image file instead.');
    this.name = 'ForeignImageError';
  }
}

// The declared MIME type is chosen by the client, so the file signature decides what is stored.
function detectImageType(bytes: Buffer): ImageType | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { extension: 'png', contentType: CONTENT_TYPES.png };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { extension: 'jpg', contentType: CONTENT_TYPES.jpg };
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return { extension: 'webp', contentType: CONTENT_TYPES.webp };
  return undefined;
}

/** Cheap check used in request validation: the data URL is well-formed and starts with real image bytes. */
export function isImageDataUrl(value: string) {
  const match = DATA_URL_PATTERN.exec(value);
  return Boolean(match && detectImageType(Buffer.from(match[1].slice(0, 32), 'base64')));
}

function decodeImageDataUrl(value: string) {
  const match = DATA_URL_PATTERN.exec(value);
  if (!match) return undefined;
  const bytes = Buffer.from(match[1], 'base64');
  const type = detectImageType(bytes);
  return type ? { bytes, ...type } : undefined;
}

export async function stripImageMetadata(image: { bytes: Buffer } & ImageType) {
  try {
    // Sharp drops all metadata on output unless keepExif/withMetadata is used. rotate()
    // applies EXIF orientation to the pixels first so stripping the tag does not twist photos.
    // https://sharp.pixelplumbing.com/api-output
    const pipeline = sharp(image.bytes, {
      animated: false,
      failOn: 'error',
      limitInputPixels: MAX_IMAGE_PIXELS,
      pages: 1,
      sequentialRead: true,
    }).rotate();
    const output = image.extension === 'jpg'
      ? await pipeline.jpeg({ quality: 90 }).toBuffer()
      : image.extension === 'webp'
        ? await pipeline.webp({ quality: 90 }).toBuffer()
        : await pipeline.png().toBuffer();
    const outputType = detectImageType(output);
    if (!outputType || outputType.extension !== image.extension) throw new InvalidImageError();
    return { bytes: output, ...outputType };
  } catch (error) {
    if (error instanceof InvalidImageError) throw error;
    throw new InvalidImageError();
  }
}

export function isStoredFileRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(REF_PREFIX) && KEY_PATTERN.test(value.slice(REF_PREFIX.length));
}

export function isStoredFileKey(key: string) {
  return KEY_PATTERN.test(key);
}

export function contentTypeForKey(key: string) {
  return CONTENT_TYPES[key.slice(key.lastIndexOf('.') + 1) as ImageType['extension']] || 'application/octet-stream';
}

interface StorageDriver {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<StoredFile | undefined>;
  delete(key: string): Promise<void>;
}

class LocalDiskStorage implements StorageDriver {
  constructor(readonly root: string) {}

  /** Creates the upload directory and confirms the API process can write to it. */
  async ensureWritable() {
    await fsp.mkdir(this.root, { recursive: true });
    await fsp.access(this.root, fs.constants.W_OK);
  }

  // Keys are generated by the server and checked against KEY_PATTERN, so they cannot escape the root.
  private pathFor(key: string) {
    return path.join(this.root, ...key.split('/'));
  }

  async put(key: string, bytes: Buffer) {
    const target = this.pathFor(key);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    // Write to a temporary name first so a crash never leaves a half-written image behind.
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await fsp.writeFile(temporary, bytes, { flag: 'wx' });
    await fsp.rename(temporary, target);
  }

  async get(key: string) {
    const target = this.pathFor(key);
    try {
      const stat = await fsp.stat(target);
      return { body: fs.createReadStream(target), contentLength: stat.size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async delete(key: string) {
    await fsp.rm(this.pathFor(key), { force: true });
  }
}

type S3Config = { bucket: string; prefix: string; region: string; endpoint?: string; forcePathStyle: boolean };

class S3Storage implements StorageDriver {
  private sdk?: Promise<{ client: S3Client; commands: typeof import('@aws-sdk/client-s3') }>;

  constructor(private readonly config: S3Config) {}

  // Loaded on first use so deployments on local storage never pay for the SDK.
  private load() {
    this.sdk ??= import('@aws-sdk/client-s3').then((commands) => ({
      commands,
      // Credentials come from the standard AWS chain: AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY,
      // a shared profile, or the IAM role of the instance or task.
      client: new commands.S3Client({ region: this.config.region, endpoint: this.config.endpoint, forcePathStyle: this.config.forcePathStyle }),
    }));
    return this.sdk;
  }

  private objectKey(key: string) {
    return `${this.config.prefix}${key}`;
  }

  async put(key: string, bytes: Buffer, contentType: string) {
    const { client, commands } = await this.load();
    await client.send(new commands.PutObjectCommand({
      Bucket: this.config.bucket,
      Key: this.objectKey(key),
      Body: bytes,
      ContentType: contentType,
      CacheControl: key.startsWith('public/') ? 'public, max-age=31536000, immutable' : 'private, no-store',
    }));
  }

  async get(key: string) {
    const { client, commands } = await this.load();
    try {
      const object = await client.send(new commands.GetObjectCommand({ Bucket: this.config.bucket, Key: this.objectKey(key) }));
      if (!object.Body) return undefined;
      return { body: object.Body as Readable, contentLength: object.ContentLength };
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if ((error as Error).name === 'NoSuchKey' || status === 404) return undefined;
      throw error;
    }
  }

  async delete(key: string) {
    const { client, commands } = await this.load();
    await client.send(new commands.DeleteObjectCommand({ Bucket: this.config.bucket, Key: this.objectKey(key) }));
  }
}

function createStorage(): StorageDriver {
  const driver = (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  if (driver === 's3') {
    const bucket = process.env.STORAGE_S3_BUCKET?.trim();
    if (!bucket) throw new Error('STORAGE_DRIVER=s3 requires STORAGE_S3_BUCKET.');
    const prefix = (process.env.STORAGE_S3_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
    return new S3Storage({
      bucket,
      prefix: prefix ? `${prefix}/` : '',
      region: process.env.STORAGE_S3_REGION?.trim() || process.env.AWS_REGION?.trim() || 'us-east-1',
      endpoint: process.env.STORAGE_S3_ENDPOINT?.trim() || undefined,
      forcePathStyle: process.env.STORAGE_S3_FORCE_PATH_STYLE === 'true',
    });
  }
  if (driver !== 'local') throw new Error(`Unknown STORAGE_DRIVER "${driver}". Use "local" or "s3".`);
  return new LocalDiskStorage(path.resolve(process.cwd(), process.env.STORAGE_LOCAL_DIR?.trim() || 'uploads'));
}

let storageDriver: StorageDriver | undefined;

/** Returns the configured driver. */
export function storage() {
  storageDriver ??= createStorage();
  return storageDriver;
}

/** Drops the cached driver so tests can point storage at a temporary directory. */
export function resetStorageForTests() {
  storageDriver = undefined;
}

/**
 * Called at startup so a bad configuration (unknown driver, missing bucket, or an upload
 * directory the process cannot write to) stops the API with a clear error.
 */
export async function checkStorage() {
  const driver = storage();
  if (driver instanceof LocalDiskStorage) {
    await driver.ensureWritable();
    return { driver: 'local', directory: driver.root };
  }
  return { driver: 's3', bucket: process.env.STORAGE_S3_BUCKET?.trim() };
}

function apiPublicUrl() {
  return (process.env.API_URL?.trim() || `http://localhost:${process.env.PORT || 4000}`).replace(/\/+$/, '');
}

function filesEndpoint() {
  return `${apiPublicUrl()}/files`;
}

// Public images can be served straight from a CDN or public bucket. Otherwise the API serves them.
function publicFilesBaseUrl() {
  return process.env.STORAGE_PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') || filesEndpoint();
}

function urlSigningKey() {
  // Derived from the access-token secret (required to be strong in production) with a
  // fixed label, so file links and access tokens never share a key.
  return crypto.createHmac('sha256', process.env.JWT_ACCESS_SECRET || 'dev-access-secret').update('mahbub:file-url:v1').digest();
}

function urlSignature(key: string, expires: number) {
  return crypto.createHmac('sha256', urlSigningKey()).update(`${key}\n${expires}`).digest('base64url');
}

function signedPrivateUrl(key: string) {
  const expires = Math.ceil((Date.now() / 1000 + PRIVATE_URL_TTL_SECONDS) / PRIVATE_URL_STEP_SECONDS) * PRIVATE_URL_STEP_SECONDS;
  return `${filesEndpoint()}/${key}?expires=${expires}&signature=${urlSignature(key, expires)}`;
}

export function verifyPrivateFileSignature(key: string, expires: unknown, signature: unknown) {
  if (typeof expires !== 'string' || typeof signature !== 'string' || !/^\d{1,12}$/.test(expires)) return false;
  const expiresAt = Number(expires);
  if (expiresAt * 1000 < Date.now()) return false;
  const expected = Buffer.from(urlSignature(key, expiresAt));
  const provided = Buffer.from(signature);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/** Turns a stored column value into a URL the browser can load. */
export function presentFileUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith(REF_PREFIX)) return value;
  const key = value.slice(REF_PREFIX.length);
  if (!KEY_PATTERN.test(key)) return null;
  return key.startsWith('public/') ? `${publicFilesBaseUrl()}/${key}` : signedPrivateUrl(key);
}

/** True for any URL under this API's file endpoint or the public files base. */
export function isOwnFileUrl(value: string) {
  return value.startsWith(`${filesEndpoint()}/`) || value.startsWith(`${publicFilesBaseUrl()}/`);
}

/** Maps a public image URL this API handed out back to its stored reference. */
export function storedRefFromPublicUrl(value: string) {
  for (const base of [publicFilesBaseUrl(), filesEndpoint()]) {
    if (!value.startsWith(`${base}/`)) continue;
    const key = value.slice(base.length + 1);
    if (KEY_PATTERN.test(key) && key.startsWith('public/')) return `${REF_PREFIX}${key}`;
  }
  return undefined;
}

export async function storeImageDataUrl(dataUrl: string, visibility: FileVisibility) {
  const decoded = decodeImageDataUrl(dataUrl);
  if (!decoded) throw new InvalidImageError();
  const image = await stripImageMetadata(decoded);
  const key = `${visibility}/${crypto.randomUUID()}.${image.extension}`;
  await storage().put(key, image.bytes, image.contentType);
  return `${REF_PREFIX}${key}`;
}

/** Best-effort removal of files nothing points to any more. Never throws. */
export async function deleteStoredFiles(values: Array<string | null | undefined>) {
  const keys = [...new Set(values.filter(isStoredFileRef).map((value) => value.slice(REF_PREFIX.length)))];
  await Promise.all(keys.map(async (key) => {
    try {
      await storage().delete(key);
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', event: 'stored_file_delete_failed', key, error: error instanceof Error ? error.message : 'Unknown error' }));
    }
  }));
}

/**
 * New uploads in a request are written to storage before the database transaction starts,
 * so no row locks are held during file I/O. Each field gets its own file, even when two
 * fields carry the same image, so every file still belongs to exactly one column. After the
 * transaction, settle() removes staged files that were not used; discard() removes all of
 * them when the transaction failed.
 */
export class StagedUploads<Field extends string = string> {
  private readonly refs = new Map<Field, string>();
  private readonly used = new Set<Field>();

  static async stage<Field extends string>(fields: Partial<Record<Field, string | null | undefined>>, visibility: FileVisibility) {
    const staged = new StagedUploads<Field>();
    try {
      for (const [field, value] of Object.entries(fields) as Array<[Field, string | null | undefined]>) {
        if (typeof value === 'string' && value.startsWith('data:')) staged.refs.set(field, await storeImageDataUrl(value, visibility));
      }
    } catch (error) {
      await staged.discard();
      throw error;
    }
    return staged;
  }

  /** The stored reference for this field's upload, marked as used. */
  take(field: Field) {
    const ref = this.refs.get(field);
    if (ref) this.used.add(field);
    return ref;
  }

  async settle() {
    await deleteStoredFiles([...this.refs].filter(([field]) => !this.used.has(field)).map(([, ref]) => ref));
  }

  async discard() {
    await deleteStoredFiles([...this.refs.values()]);
  }
}

/**
 * Decides what an image column holds after a write, given the request value and the
 * column's current value:
 * - a data URL: the file staged for this field
 * - the current value, or the URL the API presented for it: unchanged
 * - another URL under this API's file endpoint: rejected (it belongs to another row)
 * - an external https URL: stored as given (public images only)
 * - null or empty: the image is removed
 */
export function resolveImageInput<Field extends string>(
  input: string | null | undefined,
  current: string | null | undefined,
  staged: StagedUploads<Field>,
  field: Field,
  options: { allowExternal: boolean } = { allowExternal: true },
): string | null {
  if (!input) return null;
  if (input.startsWith('data:')) {
    const ref = staged.take(field);
    if (!ref) throw new InvalidImageError();
    return ref;
  }
  if (current && (input === current || input === presentFileUrl(current) || storedRefFromPublicUrl(input) === current)) return current;
  if (storedRefFromPublicUrl(input) || isOwnFileUrl(input)) throw new ForeignImageError();
  if (options.allowExternal && /^https:\/\/\S+$/.test(input)) return input;
  throw new InvalidImageError();
}

type Queryable = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};

// Table and column names are fixed here, never taken from input.
const inlineImageColumns: Array<{ table: string; column: string; visibility: FileVisibility }> = [
  { table: 'restaurants', column: 'logo_url', visibility: 'public' },
  { table: 'restaurants', column: 'banner_url', visibility: 'public' },
  { table: 'menu_items', column: 'image_url', visibility: 'public' },
  { table: 'rider_verification_documents', column: 'document_url', visibility: 'private' },
  { table: 'delivery_proofs', column: 'proof_url', visibility: 'private' },
];

/** True when a stored file still carries EXIF, GPS, XMP, or IPTC. Clean re-encodes are skipped. */
export async function imageHasEmbeddedMetadata(bytes: Buffer) {
  try {
    const meta = await sharp(bytes, { failOn: 'none', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    return Boolean(meta.exif || meta.iptc || meta.xmp);
  } catch {
    return false;
  }
}

async function readStoredBytes(key: string) {
  const file = await storage().get(key);
  if (!file) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of file.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Re-encodes files already in storage that still contain photo metadata.
 * Safe to run repeatedly: a file with no EXIF, XMP, or IPTC is left unchanged.
 */
export async function rewriteStoredImageMetadata(db: Queryable) {
  const keys = new Set<string>();
  for (const target of inlineImageColumns) {
    let lastId = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const batch = await db.query(
        `SELECT id, ${target.column} AS value FROM ${target.table}
         WHERE ${target.column} LIKE 'upload:%' AND id > $1 ORDER BY id LIMIT 25`,
        [lastId],
      );
      if (!batch.rows.length) break;
      for (const row of batch.rows) {
        const id = String(row.id);
        const value = String(row.value);
        lastId = id;
        if (isStoredFileRef(value)) keys.add(value.slice(REF_PREFIX.length));
      }
    }
  }

  let rewritten = 0;
  for (const key of keys) {
    const bytes = await readStoredBytes(key);
    const type = bytes && detectImageType(bytes);
    if (!bytes || !type || !(await imageHasEmbeddedMetadata(bytes))) continue;
    try {
      const stripped = await stripImageMetadata({ bytes, ...type });
      await storage().put(key, stripped.bytes, stripped.contentType);
      rewritten += 1;
    } catch (error) {
      console.warn(JSON.stringify({
        level: 'warn',
        event: 'stored_image_metadata_skipped',
        key,
        error: error instanceof Error ? error.message : 'Unknown error',
      }));
    }
  }
  return rewritten;
}

/**
 * Moves images that earlier versions stored inline as data URLs into file storage.
 * Safe to run repeatedly: only rows that still hold a data URL are touched, and a value
 * that is not a valid PNG, JPEG or WebP image is left in place (it still displays).
 */
export async function migrateInlineImages(db: Queryable) {
  let moved = 0;
  for (const target of inlineImageColumns) {
    let lastId = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const batch = await db.query(
        `SELECT id, ${target.column} AS value FROM ${target.table}
         WHERE ${target.column} LIKE 'data:%' AND id > $1 ORDER BY id LIMIT 25`,
        [lastId],
      );
      if (!batch.rows.length) break;
      for (const row of batch.rows) {
        const id = String(row.id);
        const value = String(row.value);
        lastId = id;
        if (!isImageDataUrl(value)) {
          console.warn(JSON.stringify({ level: 'warn', event: 'inline_image_skipped', table: target.table, column: target.column, id }));
          continue;
        }
        let ref: string;
        try {
          ref = await storeImageDataUrl(value, target.visibility);
        } catch {
          console.warn(JSON.stringify({ level: 'warn', event: 'inline_image_skipped', table: target.table, column: target.column, id }));
          continue;
        }
        const updated = await db.query(
          `UPDATE ${target.table} SET ${target.column}=$2 WHERE id=$1 AND ${target.column}=$3`,
          [id, ref, value],
        );
        if (updated.rowCount) moved += 1;
        else await deleteStoredFiles([ref]);
      }
    }
  }
  return moved;
}
