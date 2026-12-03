import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  imageHasEmbeddedMetadata,
  InvalidImageError,
  resetStorageForTests,
  rewriteStoredImageMetadata,
  storage,
  stripImageMetadata,
} from './storage';

async function jpegWithPrivacyMetadata() {
  const original = await sharp({
    create: { width: 12, height: 20, channels: 3, background: { r: 200, g: 40, b: 40 } },
  })
    .jpeg()
    .toBuffer();
  return sharp(original)
    .withMetadata({ orientation: 6 })
    .withExif({
      IFD0: { Copyright: 'secret-owner', ImageDescription: 'do-not-keep' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '3/1 8/1 0/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '101/1 41/1 0/1',
      },
    })
    .jpeg()
    .toBuffer();
}

describe('stripImageMetadata', () => {
  it('re-encodes JPEGs without EXIF or GPS and applies orientation to the pixels', async () => {
    const input = await jpegWithPrivacyMetadata();
    const before = await sharp(input).metadata();
    expect(before.orientation).toBe(6);
    expect(before.exif).toBeInstanceOf(Buffer);

    const stripped = await stripImageMetadata({ bytes: input, extension: 'jpg', contentType: 'image/jpeg' });
    const after = await sharp(stripped.bytes).metadata();

    expect(stripped.extension).toBe('jpg');
    expect(after.exif).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.iptc).toBeUndefined();
    expect(after.orientation === undefined || after.orientation === 1).toBe(true);
    // EXIF orientation 6 is 90° CW, so 12×20 pixels become 20×12.
    expect(after.width).toBe(20);
    expect(after.height).toBe(12);
  });

  it('strips PNG textual metadata while keeping the PNG type', async () => {
    const input = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .withMetadata({ density: 300, exif: { IFD0: { Copyright: 'png-secret' } } })
      .toBuffer();

    const stripped = await stripImageMetadata({ bytes: input, extension: 'png', contentType: 'image/png' });
    const after = await sharp(stripped.bytes).metadata();
    expect(stripped.extension).toBe('png');
    expect(after.exif).toBeUndefined();
    expect(after.format).toBe('png');
  });

  it('reports embedded metadata before a strip and none afterwards', async () => {
    const input = await jpegWithPrivacyMetadata();
    expect(await imageHasEmbeddedMetadata(input)).toBe(true);
    const stripped = await stripImageMetadata({ bytes: input, extension: 'jpg', contentType: 'image/jpeg' });
    expect(await imageHasEmbeddedMetadata(stripped.bytes)).toBe(false);
  });

  it('rejects bytes that are not a decodable image of the declared type', async () => {
    await expect(
      stripImageMetadata({
        bytes: Buffer.from('not-an-image'),
        extension: 'jpg',
        contentType: 'image/jpeg',
      }),
    ).rejects.toBeInstanceOf(InvalidImageError);
  });
});

describe('rewriteStoredImageMetadata', () => {
  let directory: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetStorageForTests();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('rewrites a stored JPEG that still has EXIF and leaves a clean file byte-for-byte', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'mahbub-uploads-'));
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('STORAGE_LOCAL_DIR', directory);
    resetStorageForTests();

    const dirty = await jpegWithPrivacyMetadata();
    const clean = (await stripImageMetadata({ bytes: dirty, extension: 'jpg', contentType: 'image/jpeg' })).bytes;
    const dirtyKey = 'public/11111111-1111-4111-8111-111111111111.jpg';
    const cleanKey = 'public/22222222-2222-4222-8222-222222222222.jpg';
    await storage().put(dirtyKey, dirty, 'image/jpeg');
    await storage().put(cleanKey, clean, 'image/jpeg');

    let calls = 0;
    const rewritten = await rewriteStoredImageMetadata({
      async query() {
        calls += 1;
        if (calls === 1) {
          return {
            rows: [
              { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', value: `upload:${dirtyKey}` },
              { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', value: `upload:${cleanKey}` },
            ],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    });

    expect(rewritten).toBe(1);
    const dirtyAfter = await readFile(path.join(directory, dirtyKey));
    const cleanAfter = await readFile(path.join(directory, cleanKey));
    expect(await imageHasEmbeddedMetadata(dirtyAfter)).toBe(false);
    expect(cleanAfter.equals(clean)).toBe(true);
  });
});
