import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readRemotelySave } from '../src/legacy.ts';

const s3 = { s3Endpoint: 'https://s3.example.com', s3Region: '', s3AccessKeyID: 'AK', s3SecretAccessKey: 'ключ?>~', s3BucketName: 'old', forcePathStyle: true };
const want = { endpoint: 'https://s3.example.com', region: 'us-east-1', accessKey: 'AK', secretKey: 'ключ?>~', pathStyle: true };
test('настройки Remotely Save: обычные и перевёрнутые', () => {
  assert.deepEqual(readRemotelySave(JSON.stringify({ s3 })), want);
  const d = [...Buffer.from(JSON.stringify({ s3 })).toString('base64url')].reverse().join('');
  assert.deepEqual(readRemotelySave(JSON.stringify({ readme: 'x', d })), want);
  assert.throws(() => readRemotelySave('{}'), /не настроен/);
});
