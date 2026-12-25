// Прогон на настоящем S3 и копии реального хранилища:
//   node test/e2e.ts <папка с заметками> <пустая рабочая папка> <endpoint> <bucket> <access> <secret>
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Changed, Engine, type Expect, type Fs, type LocalFile } from '../src/engine.ts';
import { S3, type Http } from '../src/s3.ts';
import { hashOf } from '../src/util.ts';
import { MemStore } from './sim.ts';

const [src, work, endpoint, bucket, accessKey, secretKey] = process.argv.slice(2);
let reqs = 0, sent = 0, got = 0;
const http: Http = async r => {
  reqs++; sent += r.body?.byteLength ?? 0;
  const x = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body }); const body = await x.arrayBuffer(); got += body.byteLength;
  return { status: x.status, headers: Object.fromEntries(x.headers), body };
};
class DiskFs implements Fs {
  caseInsensitive = true; root: string; constructor(root: string) { this.root = root; }
  abs(p: string) { return path.join(this.root, p); }
  async list() { const out: LocalFile[] = []; const walk = async (d: string) => { for (const e of await fs.readdir(this.abs(d), { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const p = d ? d + '/' + e.name : e.name; if (e.isDirectory()) await walk(p); else out.push((await this.stat(p))!); } }; await walk(''); return out; }
  async stat(p: string) { try { const s = await fs.stat(this.abs(p)); return { path: p, size: s.size, mtime: Math.floor(s.mtimeMs) }; } catch { return null; } }
  async read(p: string) { const b = await fs.readFile(this.abs(p)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; }
  async check(p: string, e: Expect) { const s = await this.stat(p); if (s?.size !== e?.size || s?.mtime !== e?.mtime) throw new Changed(p); }
  async write(p: string, d: ArrayBuffer, _m: number, e: Expect) { await this.check(p, e); await fs.mkdir(path.dirname(this.abs(p)), { recursive: true }); await fs.writeFile(this.abs(p), new Uint8Array(d)); }
  async rename(a: string, b: string, e: Expect) { await this.check(a, e); await fs.mkdir(path.dirname(this.abs(b)), { recursive: true }); await fs.rename(this.abs(a), this.abs(b)); }
  async trash(p: string, e: Expect) { await this.check(p, e); const t = this.abs('.trash/' + p); await fs.mkdir(path.dirname(t), { recursive: true }); await fs.rename(this.abs(p), t); }
  busy() { return false; }
  async view() { const o: Record<string, string> = {}; for (const f of (await this.list()).sort((a, b) => a.path < b.path ? -1 : 1)) o[f.path] = await hashOf(await this.read(f.path)); return o; }
}
assert.equal((await fs.readdir(work)).length, 0, 'рабочая папка должна быть пустой');
const s3 = new S3({ endpoint, region: 'us-east-1', bucket, accessKey, secretKey, pathStyle: true }, http);
const devs = await Promise.all(['pc', 'laptop', 'phone'].map(async n => {
  const f = new DiskFs(path.join(work, n)); await fs.mkdir(f.root);
  return { n, f, e: new Engine(f, s3, new MemStore(), { join: async i => i.remote ? 'server' : 'merge', massDelete: async () => 'delete', progress: () => {} }, { prefix: 'test/', deviceName: n, mirror: true }) };
}));
const lap = async (what: string, fn: () => Promise<unknown>) => { const t = Date.now(); reqs = sent = got = 0; await fn(); console.log(`${what}: ${Date.now() - t} мс, запросов ${reqs}, отправлено ${(sent / 1024).toFixed(0)} КБ, получено ${(got / 1024).toFixed(0)} КБ`); };
const equal = async () => { const v = await devs[0].f.view(); for (const d of devs) assert.deepEqual(await d.f.view(), v, d.n); return v; };
await fs.cp(src, devs[0].f.root, { recursive: true, filter: p => !path.relative(src, p).split(path.sep).some(x => x.startsWith('.')) });
const start = await devs[0].f.view();
await fs.writeFile(devs[2].f.abs('старый мусор.md'), 'мусор');
await lap(`первая заливка, ${Object.keys(start).length} файлов`, () => devs[0].e.sync());
await lap('подключение ноута', () => devs[1].e.sync());
await lap('подключение телефона с мусором', () => devs[2].e.sync());
assert.deepEqual(await equal(), start);
await lap('проверка без изменений', () => devs[1].e.sync());
const odd = "Работа/100% + 'ок' (a&b) [x] #1, é й ё 🎬 ~!.md";
await fs.mkdir(devs[1].f.abs('Работа')); await fs.writeFile(devs[1].f.abs(odd), 'странное имя'); await fs.writeFile(devs[1].f.abs('пустая.md'), '');
await lap('правка на ноуте', () => devs[1].e.sync()); await lap('…доехала на телефон', () => devs[2].e.sync()); await devs[0].e.sync();
assert.ok((await equal())[odd]);
const some = Object.keys(start).filter(p => p.endsWith('.md')).slice(0, 12);
for (const p of some.slice(0, 6)) await fs.rm(devs[2].f.abs(p));
await fs.mkdir(devs[2].f.abs('архив')); for (const p of some.slice(6)) await fs.rename(devs[2].f.abs(p), devs[2].f.abs('архив/' + path.basename(p)));
await lap('6 удалений и 6 переносов на телефоне', () => devs[2].e.sync()); await lap('…доехали на комп', () => devs[0].e.sync()); await devs[1].e.sync();
for (let i = 0; i < 3; i++) for (const d of devs) await d.e.sync();
const end = await equal(); for (const p of some) assert.ok(!end[p], 'вернулось ' + p);
await devs[0].e.rebuild();
const mirror = (await s3.list('test/notes/')).map(o => o.key.slice(11)).sort();
console.log('нет в читаемой копии:', Object.keys(end).filter(p => !mirror.includes(p)), 'лишние:', mirror.filter(p => !end[p]));
console.log('в читаемой копии', mirror.length, 'из', Object.keys(end).length, '| размер индекса', (await s3.list('test/.s3sync/dev/')).map(o => o.size).join(', '), 'байт');
await assert.rejects(new S3({ endpoint, region: 'us-east-1', bucket, accessKey, secretKey: 'wrong', pathStyle: true }, http).list(''), /Secret Key/);
await assert.rejects(new S3({ endpoint, region: 'us-east-1', bucket: 'no-such', accessKey, secretKey, pathStyle: true }, http).get('x'), /бакета нет/);
console.log('ОК');
