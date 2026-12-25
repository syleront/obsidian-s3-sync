import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signV4 } from '../src/s3.ts';

// Контрольные примеры из документации AWS (Signature Version 4, S3).
const cfg = { endpoint: '', region: 'us-east-1', bucket: 'examplebucket', accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', pathStyle: false };
const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', date = '20130524T000000Z';
const base = { host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': empty, 'x-amz-date': date };
test('подпись GET', async () => assert.match(await signV4(cfg, 'GET', '/test.txt', '', { ...base, Range: 'bytes=0-9' }, empty, date), /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/));
test('подпись списка', async () => assert.match(await signV4(cfg, 'GET', '/', 'max-keys=2&prefix=J', base, empty, date), /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/));
