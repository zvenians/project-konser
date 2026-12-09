import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';

const tooling = existsSync(new URL('../scripts/seed-uat.mjs', import.meta.url))
  ? await import('../scripts/seed-uat.mjs') : {};
const env = {
  VERCEL_ENV: 'preview', UAT_MODE: 'true', DEMO_MODE: 'false',
  DATABASE_URL: 'postgres://role:password@example.neon.tech/sof_uat_dec9?sslmode=require',
  STORAGE_PROVIDER: 'r2', R2_BUCKET_NAME: 'symphony-of-faith',
  R2_PREVIEW_BUCKET_NAME: 'symphony-of-faith-preview',
  R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test',
  REAL_TRANSACTIONS_ENABLED: 'false',
};

test('UAT refuses production, reference DB, demo routing and ambiguous storage', () => {
  assert.equal(typeof tooling.assertUatEnvironment, 'function');
  assert.doesNotThrow(() => tooling.assertUatEnvironment(env));
  for (const change of [
    { VERCEL_ENV: 'production' }, { UAT_MODE: 'false' }, { DEMO_MODE: 'true' },
    { DATABASE_URL: env.DATABASE_URL.replace('sof_uat_dec9', 'sof_r2_preview_dec8') },
    { R2_PREVIEW_BUCKET_NAME: 'symphony-of-faith' },
    { R2_BUCKET_NAME: 'symphony-of-faith-preview' },
    { REAL_TRANSACTIONS_ENABLED: 'true' }, { R2_TEST_ENDPOINT: 'http://localhost' },
  ]) assert.throws(() => tooling.assertUatEnvironment({ ...env, ...change }));
});

test('synthetic PDF has UAT identity and valid PDF bytes', async () => {
  assert.equal(typeof tooling.createUatPdf, 'function');
  const bytes = await tooling.createUatPdf({
    id: '00000000-0000-4000-8000-000000000001',
    barcode: 'SOF-UAT:00000000-0000-4000-8000-000000000001',
    name: 'VVIP', price: 2000000,
  });
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
  assert.match(pdf.getTitle(), /UAT.*NOT VALID FOR ENTRY/);
  assert.ok(bytes.length > 1000);
  await assert.rejects(() => tooling.createUatPdf({ id: 'bad', barcode: 'official', name: 'VVIP', price: 2000000 }));
});
