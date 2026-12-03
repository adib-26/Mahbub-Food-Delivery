import { pipeline } from 'node:stream';
import { Router } from 'express';
import { contentTypeForKey, isStoredFileKey, storage, verifyPrivateFileSignature } from './storage';

// Serves stored images. Mounted outside /api so pages full of images do not use up the API
// rate limit. Public images are immutable (every upload gets a new key), so browsers may
// cache them indefinitely. Private files require a valid, unexpired signature.
export const filesRouter = Router();

filesRouter.get('/:visibility/:file', async (req, res) => {
  const key = `${req.params.visibility}/${req.params.file}`;
  if (!isStoredFileKey(key)) return res.status(404).json({ error: 'File not found' });
  const isPublic = key.startsWith('public/');
  if (!isPublic && !verifyPrivateFileSignature(key, req.query.expires, req.query.signature)) {
    return res.status(403).json({ error: 'This file link is invalid or has expired.' });
  }
  try {
    const file = await storage().get(key);
    if (!file) return res.status(404).json({ error: 'File not found' });
    res.setHeader('Content-Type', contentTypeForKey(key));
    if (file.contentLength !== undefined) res.setHeader('Content-Length', String(file.contentLength));
    // Identity documents and delivery photos must not linger in shared browser caches.
    res.setHeader('Cache-Control', isPublic ? 'public, max-age=31536000, immutable' : 'private, no-store');
    // The web app runs on another origin. Helmet's default same-origin policy would stop
    // the browser from displaying these images there.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    pipeline(file.body, res, (error) => {
      if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error(
          JSON.stringify({ level: 'error', event: 'stored_file_stream_failed', key, error: error.message }),
        );
      }
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'stored_file_read_failed',
        key,
        error: error instanceof Error ? error.message : 'Unknown error',
      }),
    );
    if (!res.headersSent) res.status(502).json({ error: 'The file could not be loaded right now.' });
  }
});
