// Минимальный клиент S3 с подписью SigV4. Сеть передаётся снаружи (requestUrl в Obsidian, fetch в тестах).
import { hex, sha256 } from './util.ts';

export interface HttpReq { url: string; method: string; headers: Record<string, string>; body?: ArrayBuffer }
export interface HttpRes { status: number; headers: Record<string, string>; body: ArrayBuffer }
export type Http = (r: HttpReq) => Promise<HttpRes>;
export interface S3Config { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string; pathStyle: boolean }
export interface ObjInfo { key: string; etag: string; size: number; modified: number }

export interface Remote {
  get(key: string): Promise<ArrayBuffer | null>;
  /** Возвращает ETag, если сервер его прислал. */
  put(key: string, body: ArrayBuffer): Promise<string>;
  del(key: string): Promise<void>;
  list(prefix: string): Promise<ObjInfo[]>;
}

const enc = new TextEncoder();
const uri = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

export async function signV4(cfg: S3Config, method: string, path: string, query: string, headers: Record<string, string>, bodyHash: string, amzDate: string): Promise<string> {
  const names = Object.keys(headers).map(h => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const canonical = [method, path, query, ...names.map(n => `${n}:${lower[n]}`), '', names.join(';'), bodyHash].join('\n');
  const day = amzDate.slice(0, 8), scope = `${day}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(await sha256(enc.encode(canonical)))].join('\n');
  let k: ArrayBuffer | Uint8Array = enc.encode('AWS4' + cfg.secretKey);
  for (const part of [day, cfg.region, 's3', 'aws4_request']) k = await hmac(k, part);
  return `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope},SignedHeaders=${names.join(';')},Signature=${hex(await hmac(k, toSign))}`;
}

const unxml = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
  ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' } as Record<string, string>)[e.toLowerCase()]
  ?? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
const tag = (xml: string, name: string) => { const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? unxml(m[1]) : ''; };

export class S3Error extends Error {
  status: number; code: string;
  constructor(status: number, code: string, msg: string) { super(msg); this.status = status; this.code = code; }
}

const HINTS: Record<string, string> = {
  RequestTimeTooSkewed: 'на устройстве сбиты часы',
  SignatureDoesNotMatch: 'неверный Secret Key или регион',
  InvalidAccessKeyId: 'неверный Access Key',
  NoSuchBucket: 'такого бакета нет',
  AccessDenied: 'нет прав на бакет',
};

export class S3 implements Remote {
  private cfg: S3Config; private http: Http; private retryMs: number;
  constructor(cfg: S3Config, http: Http, retryMs = 700) { this.cfg = cfg; this.http = http; this.retryMs = retryMs; }

  private async call(method: string, key: string, query: Record<string, string> = {}, body?: ArrayBuffer): Promise<HttpRes> {
    const base = new URL(/^https?:\/\//.test(this.cfg.endpoint) ? this.cfg.endpoint : 'https://' + this.cfg.endpoint);
    const host = this.cfg.pathStyle ? base.host : `${this.cfg.bucket}.${base.host}`;
    const root = base.pathname.replace(/\/$/, '') + (this.cfg.pathStyle ? '/' + uri(this.cfg.bucket) : '');
    const path = `${root}/${key.split('/').map(uri).join('/')}`;
    const qs = Object.keys(query).sort().map(k => `${uri(k)}=${uri(query[k])}`).join('&');
    const bodyHash = hex(await sha256(new Uint8Array(body ?? new ArrayBuffer(0))));
    for (let attempt = 0; ; attempt++) {
      const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
      const signed = { host, 'x-amz-content-sha256': bodyHash, 'x-amz-date': amzDate };
      const auth = await signV4(this.cfg, method, path, qs, signed, bodyHash, amzDate);
      let res: HttpRes | undefined, fail: unknown;
      try {
        res = await this.http({
          url: `${base.protocol}//${host}${path}${qs ? '?' + qs : ''}`, method, body,
          headers: { 'x-amz-content-sha256': bodyHash, 'x-amz-date': amzDate, Authorization: auth, 'Cache-Control': 'no-cache' },
        });
      } catch (e) { fail = e; }
      if (res && res.status < 500 && res.status !== 429) {
        if (res.status < 300 || (res.status === 404 && method !== 'PUT' && key)) {
          if (res.status !== 404) return res;
          if (tag(new TextDecoder().decode(res.body), 'Code') !== 'NoSuchBucket') return res;
        }
        const xml = new TextDecoder().decode(res.body), code = tag(xml, 'Code');
        throw new S3Error(res.status, code, `S3 ответил ${res.status} ${code}: ${HINTS[code] ?? tag(xml, 'Message')}`);
      }
      if (attempt >= 2) throw fail instanceof Error ? new Error(`Нет связи с S3: ${fail.message}`) : new S3Error(res?.status ?? 0, '', `S3 ответил ${res?.status}`);
      await new Promise(r => setTimeout(r, this.retryMs * 3 ** attempt));
    }
  }

  async get(key: string) { const r = await this.call('GET', key); return r.status === 404 ? null : r.body; }
  async put(key: string, body: ArrayBuffer) { return (await this.call('PUT', key, {}, body)).headers['etag'] ?? ''; }
  async del(key: string) { await this.call('DELETE', key); }

  async list(prefix: string): Promise<ObjInfo[]> {
    const out: ObjInfo[] = [];
    for (let token = ''; ;) {
      const q: Record<string, string> = { 'list-type': '2', prefix, 'encoding-type': 'url' };
      if (token) q['continuation-token'] = token;
      const xml = new TextDecoder().decode((await this.call('GET', '', q)).body);
      if (!xml.includes('<ListBucketResult')) throw new Error('Это не похоже на S3: сервер вернул неожиданный ответ');
      const encoded = tag(xml, 'EncodingType') === 'url';
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const raw = tag(m[1], 'Key');
        out.push({
          key: encoded ? decodeURIComponent(raw.replace(/\+/g, '%20')) : raw,
          etag: tag(m[1], 'ETag'), size: Number(tag(m[1], 'Size')), modified: Date.parse(tag(m[1], 'LastModified')),
        });
      }
      token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : '';
      if (!token) return out;
    }
  }
}
