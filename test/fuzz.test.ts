import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Boom, Device, MemS3, MemStore, clock, dec, rng, settle } from './sim.ts';

const SEEDS = Number(process.env.SEEDS ?? 400), FROM = Number(process.env.FROM ?? 1);

async function run(seed: number) {
  const r = rng(seed), pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const s3 = new MemS3(), devs = Array.from({ length: 2 + Math.floor(r() * 4) }, (_, i) => new Device('d' + i, s3));
  const paths = ['a.md', 'b.md', 'x/a.md', 'x/c.md', 'y/z/d.md', 'e.md'];
  let n = 0; const author = new Map<string, Device>(), unsure = new Set<string>(), moved = new Set<string>(), written = new Set<string>(), dead = new Set<string>(), log: string[] = [];
  const faulty = r() < 0.6; let armed = false;
  // Если устройство упало между записью файла и записью состояния, оно ещё не знает, что показало этот текст.
  const kill = (d: Device, p: string) => {
    const f = d.fs.files.get(p); if (!f) return;
    // Текст жил в двух местах (заметка и копия конфликта): движок вправе сохранить последнюю копию.
    if (p.includes('конфликт')) moved.add(f.body);
    const st = (d.engine as any).st ?? d.store.data;
    if (author.get(f.body) === d || st?.disk[p]) dead.add(f.body); else unsure.add(f.body);
  };
  s3.fault = () => armed && r() < 0.04;
  for (const d of devs) { d.fs.caseInsensitive = r() < 0.3; d.fs.fault = () => armed && r() < 0.04; }
  const edit = (d: Device) => {
    const have = [...d.fs.files.keys()], x = r();
    if (x < 0.55 || !have.length) { const p = r() < 0.5 && have.length ? pick(have) : pick(paths), c = `c${++n}`; kill(d, p); d.fs.put(p, c); written.add(c); author.set(c, d); log.push(`${d.name} write ${p} ${c}`); }
    else if (x < 0.8) { const p = pick(have); kill(d, p); d.fs.files.delete(p); log.push(`${d.name} delete ${p}`); }
    else { const p = pick(have), q = pick(paths); if (p !== q) { kill(d, q); const f = d.fs.files.get(p)!; moved.add(f.body); d.fs.files.delete(p); d.fs.files.set(q, f); log.push(`${d.name} move ${p} -> ${q}`); } }
  };
  const go = async (d: Device) => {
    log.push(`${d.name} sync`);
    try { await d.sync(); } catch (e) { if (!(e instanceof Boom)) throw e; log.push(`${d.name} crash`); if (r() < 0.5) d.restart(); }
  };
  try {
    for (let step = 0; step < 40; step++) {
      clock.t += Math.floor(r() * 3600_000 * (r() < 0.05 ? 24 * 40 : 1)); armed = faulty;
      const x = r();
      if (x < 0.5) edit(pick(devs));
      else if (x < 0.8) await go(pick(devs));
      else { const some = devs.filter(() => r() < 0.7), all = Promise.all(some.map(go)); for (let i = 0; i < 3; i++) { for (let k = 0; k < r() * 30; k++) await null; if (some.length) edit(pick(some)); } await all; }
    }
    armed = false; clock.t += 3600_000; await settle(devs, 5);
    const views = devs.map(d => d.view()); for (const v of views) assert.deepEqual(v, views[0], 'устройства разошлись');
    const live = new Set(Object.values(views[0]));
    for (const c of written) if (!dead.has(c) && !unsure.has(c)) assert.ok(live.has(c), `потеряно ${c}`);
    for (const [p, c] of Object.entries(views[0])) // Копия конфликта и перенос одновременно с чужой правкой законно оставляют старый текст, всё остальное — воскрешение.
      if (dead.has(c) && !p.includes('конфликт') && !moved.has(c) && !unsure.has(c)) assert.fail(`воскресло ${p} ${c}`);
    await devs[0].engine.rebuild();
    const mirror = Object.fromEntries([...s3.objs].filter(([k]) => k.startsWith('p/notes/')).map(([k, o]) => [k.slice(8), dec(o.body)]).sort(([a], [b]) => a < b ? -1 : 1));
    assert.deepEqual(mirror, views[0], 'читаемая копия');
    const ops = s3.ops; for (const d of devs) await d.sync(); assert.equal(s3.ops - ops, devs.length, 'в покое нет лишних запросов');
    const e = new Device('fresh', s3); e.store = new MemStore(); e.restart(); await e.sync(); assert.deepEqual(e.view(), views[0], 'новое устройство');
  } catch (e) { throw new Error(`seed ${seed}: ${(e as Error).stack?.slice(0, 900)}\n${log.join('\n')}`); }
}

test(`случайная симуляция, ${SEEDS} прогонов`, async () => { for (let s = FROM; s < FROM + SEEDS; s++) await run(s); });
