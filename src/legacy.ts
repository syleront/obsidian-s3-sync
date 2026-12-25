import type { S3Config } from './s3.ts';

/** Достаёт доступ к S3 из data.json плагина Remotely Save. Бакет не берём: новому синку нужен свой. */
export function readRemotelySave(text: string): Omit<S3Config, 'bucket'> {
  let j = JSON.parse(text);
  if (typeof j.d === 'string') {
    // Плагин хранит настройки как перевёрнутый base64url.
    const b64 = [...j.d].reverse().join('').replace(/-/g, '+').replace(/_/g, '/');
    j = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0))));
  }
  const s = j.s3 ?? {};
  if (!s.s3Endpoint || !s.s3AccessKeyID || !s.s3SecretAccessKey) throw new Error('В Remotely Save не настроен S3');
  return { endpoint: s.s3Endpoint, region: s.s3Region || 'us-east-1', accessKey: s.s3AccessKeyID, secretKey: s.s3SecretAccessKey, pathStyle: !!s.forcePathStyle };
}
