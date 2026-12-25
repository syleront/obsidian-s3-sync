import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PluginSync, cmpVersion, type Files, type PluginState } from '../src/plugins.ts';
import { MemS3, clock, enc, rng } from './sim.ts';

class Dev {
  p = new Map<string, { files: Files; on: boolean }>(); state: PluginState | null = null; ps: PluginSync;
  mobile = false; answer: 'all' | 'here' | null = 'all'; asked = 0; app = 1; broken = false;
  constructor(s3: MemS3) {
    this.ps = new PluginSync(s3, { load: async () => structuredClone(this.state), save: async s => { this.state = structuredClone(s); } }, {
      mobile: false,
      installed: async () => Object.fromEntries([...this.p].map(([id, x]) => { const m = JSON.parse(x.files['manifest.json']); return [id, { version: m.version, enabled: x.on, name: id }]; })),
      read: async id => ({ ...this.p.get(id)!.files }),
      install: async (id, f, on) => { if (this.broken) throw new Error('диск'); const o = this.p.get(id); this.p.set(id, { files: { ...o?.files, ...f }, on: o ? o.on : on }); },
      disable: async id => { this.p.get(id)!.on = false; },
      supports: v => Number(v.split('.')[0]) <= this.app,
      askRemoved: async () => { this.asked++; return this.answer; },
    }, 'p/', () => clock.now());
  }
  phone() { this.mobile = true; (this.ps as any).host.mobile = true; return this; }
  add(id: string, version = '1.0.0', on = true, extra: object = {}, data?: string) { this.p.set(id, { on, files: { 'main.js': `code ${id} ${version}`, 'manifest.json': JSON.stringify({ id, version, minAppVersion: '1.0.0', ...extra }), ...(data ? { 'data.json': data } : {}) } }); }
  view() { return Object.fromEntries([...this.p].sort().map(([id, x]) => [id, JSON.parse(x.files['manifest.json']).version + (x.on ? '' : ' выкл')])); }
}
const mk = (n: number) => { const s3 = new MemS3(); return { s3, d: Array.from({ length: n }, () => new Dev(s3)) }; };
const all = async (d: Dev[], n = 3) => { for (let i = 0; i < n; i++) for (const x of d) await x.ps.sync(); };

test('версии', () => { assert.ok(cmpVersion('1.10.0', '1.9.9') > 0); assert.equal(cmpVersion('1.0', '1.0.0'), 0); assert.ok(cmpVersion('2.0.0', '10.0') < 0); });

test('плагин с настройками доезжает и включается, выключенные не разносим', async () => {
  const { d } = mk(3); d[0].add('table', '1.0.0', true, {}, '{"a":1}'); d[0].add('copilot', '3.0.0', false);
  await all(d); assert.deepEqual(d[2].view(), { table: '1.0.0' }); assert.equal(d[2].p.get('table')!.files['data.json'], '{"a":1}');
});

test('обновление доходит до всех и не трогает настройки и выключенность', async () => {
  const { d } = mk(3); d[0].add('t', '1.9.0', true, {}, '{"a":1}'); await all(d);
  d[1].p.get('t')!.files['data.json'] = '{"mine":1}'; d[1].p.get('t')!.on = false; await all(d); assert.ok(d[0].p.get('t')!.on);
  const f = d[2].p.get('t')!.files; d[2].add('t', '1.10.0'); d[2].p.get('t')!.files['data.json'] = f['data.json']; await all(d);
  assert.deepEqual(d.map(x => x.view().t), ['1.10.0', '1.10.0 выкл', '1.10.0']); assert.equal(d[1].p.get('t')!.files['data.json'], '{"mine":1}');
});

test('удаление у всех: на остальных выключается, можно вернуть', async () => {
  const { d } = mk(2); d[0].add('t'); await all(d); d[0].p.delete('t'); await all(d);
  assert.deepEqual(d[0].view(), {}); assert.deepEqual(d[1].view(), { t: '1.0.0 выкл' }); assert.equal(d[0].asked, 1);
  d[1].p.get('t')!.on = true; await all(d); assert.deepEqual(d[0].view(), { t: '1.0.0' }); assert.deepEqual(d[1].view(), { t: '1.0.0' });
});

test('удаление только здесь', async () => {
  const { d } = mk(2); d[0].add('t'); await all(d); d[1].answer = 'here'; d[1].p.delete('t'); await all(d);
  assert.deepEqual(d[1].view(), {}); assert.deepEqual(d[0].view(), { t: '1.0.0' }); assert.equal(d[1].asked, 1);
  d[1].add('t'); await all(d); d[0].add('t', '2.0.0'); await all(d); assert.deepEqual(d[1].view(), { t: '2.0.0' });
});

test('телефон не получает плагины для компа и слишком новые', async () => {
  const { d } = mk(2); d[1].phone(); d[0].add('desk', '1.0.0', true, { isDesktopOnly: true }); d[0].add('new', '1.0.0', true, { minAppVersion: '2.0.0' }); d[0].add('ok');
  await all(d); assert.deepEqual(d[1].view(), { ok: '1.0.0' }); assert.equal(d[1].asked, 0); d[1].app = 2; await all(d); assert.deepEqual(d[1].view(), { new: '1.0.0', ok: '1.0.0' });
});

test('свой плагин и Remotely Save не разносим, чужие имена и файлы не принимаем', async () => {
  const { d, s3 } = mk(2); d[0].add('simple-s3-sync'); d[0].add('remotely-save'); await all(d); assert.deepEqual(d[1].view(), {});
  const bad = (id: string, inner = id) => s3.put(`p/.s3sync/plugins/${id}.json`, enc(JSON.stringify({ v: 1, id: inner, version: '1', name: 'x', minApp: '0', t: 1, files: { 'main.js': 'x', '../evil.js': 'x', 'manifest.json': JSON.stringify({ id: inner }) } })));
  await bad('../up'); await bad('mismatch', 'other'); await bad('fine'); await d[1].ps.sync();
  assert.deepEqual([...d[1].p.keys()], ['fine']); assert.deepEqual(Object.keys(d[1].p.get('fine')!.files).sort(), ['main.js', 'manifest.json']);
});

test('сорванная установка повторяется и не считается удалением; в покое один запрос', async () => {
  const { d, s3 } = mk(2); d[0].add('t'); d[1].broken = true; await all(d); assert.equal(d[1].asked, 0); d[1].broken = false; await all(d);
  assert.deepEqual(d[1].view(), { t: '1.0.0' }); const n = s3.ops; await d[1].ps.sync(); assert.equal(s3.ops - n, 1);
});

test('случайные действия и сбои: все приходят к одной версии', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const r = rng(seed), { d, s3 } = mk(2 + Math.floor(r() * 4)), ids = ['a', 'b', 'c'], ver = new Map<string, number>(); let armed = true; s3.fault = () => armed && r() < 0.05;
    for (let i = 0; i < 30; i++) {
      const x = d[Math.floor(r() * d.length)], id = ids[Math.floor(r() * 3)], k = r();
      if (k < 0.2) { const v = (ver.get(id) ?? 0) + 1; ver.set(id, v); x.add(id, `1.${v}.0`); } else if (k < 0.27) x.p.delete(id); else if (k < 0.33 && x.p.has(id)) x.p.get(id)!.on = !x.p.get(id)!.on;
      else if (k < 0.8) await x.ps.sync().catch(() => {}); else await Promise.all(d.map(y => y.ps.sync().catch(() => {})));
    }
    armed = false; await all(d, 4);
    for (const id of ids) { const on = d.filter(x => x.p.get(id)?.on).map(x => x.view()[id]); assert.ok(new Set(on).size <= 1, `seed ${seed} ${id}: ${on}`); if (on.length) assert.ok(d.every(x => x.p.has(id)), `seed ${seed}: ${id} не у всех`); }
    const n = s3.ops; await all(d, 1); assert.equal(s3.ops - n, d.length, `seed ${seed}: лишние запросы`);
  }
});
