/**
 * Images are uploaded as data URLs, and the API accepts about 1.1 MB per image. Phone
 * photos are usually several megabytes, so they are scaled down and re-encoded in the
 * browser first. The API re-encodes every upload again and strips metadata.
 */
export class ImagePreparationError extends Error {}

export type ImageUploadOptions = {
  /** Longest side in pixels after scaling. */
  maxDimension?: number;
  /** Largest encoded size in bytes. */
  maxBytes?: number;
  quality?: number;
};

const acceptedTypes = ['image/png', 'image/jpeg', 'image/webp'];

type DecodedImage = { source: CanvasImageSource; width: number; height: number; release: () => void };

function readAsDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new ImagePreparationError('Unable to read the selected image.'));
    reader.onerror = () => reject(new ImagePreparationError('Unable to read the selected image.'));
    reader.readAsDataURL(blob);
  });
}

async function decode(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      // Applies the EXIF rotation, so portrait phone photos stay upright.
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      /* Fall back to an <img> element below. */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    throw new ImagePreparationError('This image could not be opened. Choose a JPG, PNG, or WebP photo.');
  }
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

/** Returns a data URL for the image, scaled down and compressed when it is too large. */
export async function prepareImageUpload(file: File, options: ImageUploadOptions = {}) {
  const { maxDimension = 1600, maxBytes = 1_000_000, quality = 0.82 } = options;
  if (!acceptedTypes.includes(file.type)) throw new ImagePreparationError('Choose a JPG, PNG, or WebP image.');
  const image = await decode(file);
  try {
    // A small image is sent as it is, which keeps PNG transparency intact.
    if (file.size <= maxBytes && Math.max(image.width, image.height) <= maxDimension) return await readAsDataUrl(file);

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new ImagePreparationError('This browser cannot resize images. Choose a smaller photo.');
    // Images with possible transparency try WebP first; photos go straight to JPEG.
    const keepsTransparency = file.type !== 'image/jpeg';
    let scale = Math.min(1, maxDimension / Math.max(image.width, image.height));
    let currentQuality = quality;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      context.clearRect(0, 0, canvas.width, canvas.height);
      let blob: Blob | null = null;
      if (keepsTransparency) {
        context.drawImage(image.source, 0, 0, canvas.width, canvas.height);
        blob = await encode(canvas, 'image/webp', currentQuality);
        // Browsers without a WebP encoder return PNG instead, which is too large for photos.
        if (blob && blob.type !== 'image/webp') blob = null;
      }
      if (!blob) {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image.source, 0, 0, canvas.width, canvas.height);
        blob = await encode(canvas, 'image/jpeg', currentQuality);
      }
      if (blob && blob.size <= maxBytes) return await readAsDataUrl(blob);
      currentQuality = Math.max(0.5, currentQuality - 0.1);
      scale *= 0.8;
    }
    throw new ImagePreparationError('This image is too large to upload. Choose a smaller photo.');
  } finally {
    image.release();
  }
}

export function imageErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unable to prepare this image.';
}
