import { pool } from './index';
import { applyVersionedMigrations } from './migrations';
import { migrateInlineImages, rewriteStoredImageMetadata } from '../storage';

async function main() {
  await applyVersionedMigrations(pool);
  // Images saved inline by earlier versions move to file storage. Safe to re-run.
  const moved = await migrateInlineImages(pool);
  if (moved) console.info(JSON.stringify({ level: 'info', event: 'inline_images_moved', count: moved }));
  const rewritten = await rewriteStoredImageMetadata(pool);
  if (rewritten)
    console.info(JSON.stringify({ level: 'info', event: 'stored_image_metadata_removed', count: rewritten }));
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
