import fs from 'node:fs';
import path from 'node:path';
import { pool } from './index';
import { migrateInlineImages } from '../storage';

async function main() {
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  // Images saved inline by earlier versions move to file storage. Safe to re-run.
  const moved = await migrateInlineImages(pool);
  if (moved) console.info(JSON.stringify({ level: 'info', event: 'inline_images_moved', count: moved }));
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
