import { Changed, Engine, type Expect, type Fs, type JoinInfo, type LocalFile, type State, type Store } from '../src/engine.ts';
import type { ObjInfo, Remote } from '../src/s3.ts';

export const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
export const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);
export const clock = { t: Date.UTC(2026, 0, 1), now: () => ++clock.t };
export class Boom extends Error {}
export type Fault = () => boolean;

export class MemS3 implements Remote {
  objs = new Map<string, { body: ArrayBuffer; etag: string; modified: number }>();
  n = 0; ops = 0; fault: Fault = () => false;
  private async gate() { this.ops++; await null; if (this.fault()) throw new Boom('net'); }
  async get(k: string) { await this.gate(); return this.objs.get(k)?.body ?? null; }
  async put(k: string, body: ArrayBuffer) {
    await this.gate();
    const etag = `"${++this.n}"`; this.objs.set(k, { body, etag, modified: clock.t });
    await this.gate(); // записалось, но ответ потерялся
    return etag;
  }
  async del(k: string) { await this.gate(); this.objs.delete(k); }
  async list(p: string): Promise<ObjInfo[]> {
    await this.gate();
    return [...this.objs].filter(([k]) => k.startsWith(p)).map(([key, o]) => ({ key, etag: o.etag, size: o.body.byteLength, modified: o.modified }));
  }
}

export class MemFs implements Fs {
  caseInsensitive = false;
  files = new Map<string, { body: string; mtime: number }>();
  trashed: string[] = []; writes = 0; open = new Set<string>(); hide = new Set<string>();
  fault: Fault = () => false;
  private async gate() { await null; if (this.fault()) throw new Boom('disk'); }
  private find(p: string) { return this.caseInsensitive ? [...this.files.keys()].find(k => k.toLowerCase() === p.toLowerCase()) : this.files.has(p) ? p : undefined; }
  private info(p: string): LocalFile { const f = this.files.get(p)!; return { path: p, size: enc(f.body).byteLength, mtime: f.mtime }; }
  async list() { await null; return [...this.files.keys()].filter(p => !this.hide.has(p)).map(p => this.info(p)); }
  async stat(p: string) { await null; const k = this.find(p); return k ? this.info(k) : null; }
  async read(p: string) { await null; const k = this.find(p); if (!k) throw new Error('ENOENT ' + p); return enc(this.files.get(k)!.body); }
  private check(p: string, e: Expect) { const k = this.find(p), f = k ? this.info(k) : null; if (f?.size !== e?.size || f?.mtime !== e?.mtime) throw new Changed(p); }
  async write(p: string, d: ArrayBuffer, _t: number, e: Expect) { await this.gate(); this.check(p, e); if (/[:?]/.test(p) && this.caseInsensitive) throw new Error('bad name'); this.writes++; this.files.set(this.find(p) ?? p, { body: dec(d), mtime: clock.now() }); await this.gate(); }
  async rename(a: string, b: string, e?: Expect) { await this.gate(); if (e) { this.check(a, e); if (this.find(b) && this.find(b) !== this.find(a)) throw new Changed(b); } const k = this.find(a)!, f = this.files.get(k)!; this.files.delete(k); this.files.set(b, f); await this.gate(); }
  async trash(p: string, e: Expect) { await this.gate(); this.check(p, e); const k = this.find(p)!; this.trashed.push(this.files.get(k)!.body); this.files.delete(k); await this.gate(); }
  busy(p: string) { return this.open.has(p); }
  put(p: string, body: string) { this.files.set(p, { body, mtime: clock.now() }); }
}

export class MemStore implements Store {
  data: State | null = null;
  async load() { return structuredClone(this.data); }
  async save(s: State) { this.data = structuredClone(s); }
}

export class Device {
  fs = new MemFs(); store = new MemStore(); engine!: Engine;
  joinAs: 'server' | 'merge' | null = 'merge'; joins: JoinInfo[] = [];
  mass: 'delete' | 'restore' | null = 'delete'; asked: string[] = [];
  name: string; s3: MemS3;
  constructor(name: string, s3: MemS3) { this.name = name; this.s3 = s3; this.restart(); }
  restart() {
    this.engine = new Engine(this.fs, this.s3, this.store, {
      join: async i => { this.joins.push(i); return this.joinAs; },
      massDelete: async (w, p) => { this.asked.push(`${w}:${p.length}`); return this.mass; },
      progress: () => {},
    }, { prefix: 'p/', deviceName: this.name, mirror: true, now: () => clock.now() });
  }
  sync() { return this.engine.sync(); }
  view() { return Object.fromEntries([...this.fs.files].map(([k, v]) => [k, v.body]).sort(([a], [b]) => a < b ? -1 : 1)); }
}
export async function settle(devs: Device[], rounds = 4) { for (let i = 0; i < rounds; i++) for (const d of devs) await d.sync(); }
export function rng(seed: number) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
