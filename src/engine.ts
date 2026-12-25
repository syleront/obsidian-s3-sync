// Движок синхронизации. Не знает про Obsidian: файлы, S3, хранилище состояния и диалоги приходят снаружи.
import {
  type Cfg, type DeviceFile, type Hist, type Index, type Ver, DAY, HIST_MIN_GAP, conflictPath, cmpVer, decodeDevice, dict,
  emptyIndex, encodeDevice, isConflict, mergeIndex, pruneHist, safePath, winner,
} from './core.ts';
import type { Remote } from './s3.ts';
import { hashOf, pack, pool, unpack } from './util.ts';

export interface LocalFile { path: string; size: number; mtime: number }
/** Файл изменился между проверкой и операцией. Не ошибка: движок просто пересканирует. */
export class Changed extends Error {}
/** Каким файл был при проверке, null: его не было. Операция обязана бросить Changed, если это уже не так. */
export type Expect = LocalFile | null;
export interface Fs {
  /** Windows, macOS, iOS: «A.md» и «a.md» — один файл. */
  caseInsensitive: boolean;
  list(): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<ArrayBuffer>;
  write(path: string, data: ArrayBuffer, mtime: number, expect: Expect): Promise<void>;
  rename(from: string, to: string, expect: Expect): Promise<void>;
  /** Только в корзину, безвозвратно движок не удаляет ничего. */
  trash(path: string, expect: Expect): Promise<void>;
  /** В редакторе есть несохранённые правки, трогать файл нельзя. */
  busy(path: string): boolean;
}
export interface JoinInfo { remote: number; local: number; onlyLocal: string[]; differ: string[] }
export interface Ui {
  join(i: JoinInfo): Promise<'server' | 'merge' | null>;
  /** local: удалили здесь, вот-вот удалится везде. remote: удалили на другом устройстве, вот-вот удалится здесь. */
  massDelete(where: 'local' | 'remote', paths: string[]): Promise<'delete' | 'restore' | null>;
  progress(text: string): void;
}

export interface State extends Index {
  id: string; joined: boolean;
  ctr: number; seq: number;
  /** Последний номер, который точно опубликован. */
  pub: number;
  /** Что лежит на диске по нашему мнению: путь -> [хэш, размер, mtime]. */
  disk: Record<string, [string, number, number]>;
  /** Содержимое, которое ещё не залито: хэш -> путь. */
  up: Record<string, string>;
  /** Пути, для которых надо обновить читаемую копию. */
  mir: Record<string, 1>;
  want: string[];
  etags: Record<string, string>;
  dirty: boolean; gcAt: number;
}
export interface Store { load(): Promise<State | null>; save(s: State): Promise<void> }
export interface Options { prefix: string; deviceName: string; mirror: boolean; now?: () => number }
export interface Result { status: 'ok' | 'paused'; warnings: string[] }
export interface DeviceInfo { id: string; name: string; modified: number; me: boolean }

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), x => x.toString(16).padStart(2, '0')).join('');
const freshState = (): State => ({
  ...emptyIndex(), id: newId(), joined: false, ctr: 0, seq: 0, pub: 0, disk: dict(), up: dict(), mir: dict(),
  want: [], etags: dict(), dirty: false, gcAt: 0,
});
const EMPTY = new ArrayBuffer(0);

class Paused extends Error {}

export class Engine {
  private st!: State;
  private fs: Fs; private remote: Remote; private store: Store; private ui: Ui; private opt: Options;
  private raw = new Map<string, string>();
  /** Файлы, которые система не дала записать: повторяем не на каждом проходе, а раз в 10 минут. */
  private badWrites = new Map<string, { h: string; until: number }>();
  /** Когда залили содержимое в этом сеансе, чтобы не слать его повторно, если сорвалась публикация. */
  private sent = new Map<string, number>();
  private warnings: string[] = [];
  /** Что этот сеанс писал в читаемую копию: если потом придёт чужая правка, запишем ещё раз поверх. */
  private mirrored = new Set<string>();
  private trustRemoteDeletes = false;
  private running: Promise<unknown> = Promise.resolve();

  constructor(fs: Fs, remote: Remote, store: Store, ui: Ui, opt: Options) {
    this.fs = fs; this.remote = remote; this.store = store; this.ui = ui; this.opt = opt;
  }

  private now() { return this.opt.now?.() ?? Date.now(); }
  private key(rest: string) { return this.opt.prefix + rest; }
  private blobKey(h: string) { return this.key('.s3sync/blobs/' + h); }
  private rawPath(p: string) { return this.raw.get(p) ?? p; }
  private save() { return this.store.save(this.st); }

  /** Все операции строго по очереди. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.running.then(fn, fn);
    this.running = run.catch(() => {});
    return run;
  }

  private async load() {
    if (this.st) return;
    const s = await this.store.load();
    this.st = s ? { ...s, ctx: dict(s.ctx), files: dict(s.files), disk: dict(s.disk), up: dict(s.up), mir: dict(s.mir), etags: dict(s.etags) } : freshState();
  }

  sync(): Promise<Result> {
    return this.exclusive(async () => {
      this.warnings = [];
      await this.load();
      try {
        if (!this.st.joined) await this.join();
        for (let round = 0; round < 5; round++) {
          await this.scan();
          await this.pull();
          this.resolveConflicts();
          if (!(await this.upload())) continue;
          if (this.st.dirty) await this.publish();
          await this.updateMirror();
          const again = await this.apply();
          if (!again && !this.st.dirty) break;
        }
        this.trustRemoteDeletes = false;
        await this.cleanup();
      } catch (e) {
        await this.save(); // часть файлов уже могла лечь на диск, это надо запомнить
        if (e instanceof Paused) return { status: 'paused', warnings: this.warnings };
        throw e;
      }
      return { status: 'ok', warnings: [...new Set(this.warnings)] };
    });
  }

  // ---- локальные изменения ----

  private async listLocal(): Promise<Map<string, LocalFile>> {
    const out = new Map<string, LocalFile>();
    this.raw.clear();
    for (const f of await this.fs.list()) {
      const p = f.path.normalize('NFC');
      if (!safePath(p) || out.has(p)) continue;
      out.set(p, f);
      if (p !== f.path) this.raw.set(p, f.path);
    }
    return out;
  }

  /** null: файл исчез или не читается, на этом проходе его пропускаем. */
  private async localHash(f: LocalFile): Promise<string | null> {
    try { return await hashOf(await this.fs.read(f.path)); } catch (e) {
      if (await this.fs.stat(f.path)) this.warnings.push(`Не удалось прочитать «${f.path}»: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  private async scan() {
    const st = this.st, local = await this.listLocal();
    const changed: { p: string; f: LocalFile; h: string }[] = [];
    const suspects = [...local].filter(([p, f]) => { const d = st.disk[p]; return !d || d[1] !== f.size || d[2] !== f.mtime; });
    await pool(suspects, 4, async ([p, f]) => { const h = await this.localHash(f); if (h) changed.push({ p, f, h }); });

    const lower = this.fs.caseInsensitive ? new Set([...local.keys()].map(p => p.toLowerCase())) : null;
    const gone: string[] = [];
    for (const p of Object.keys(st.disk)) {
      if (local.has(p)) continue;
      // Перепроверяем каждый файл отдельно: неполный список не должен превратиться в удаление.
      if (!lower?.has(p.toLowerCase()) && await this.fs.stat(p)) continue;
      gone.push(p);
    }
    const arrived = new Set(changed.filter(c => !st.disk[c.p]).map(c => c.h));
    const deleted = gone.filter(p => !arrived.has(st.disk[p][0]) && st.files[p]?.some(v => v.h === st.disk[p][0]));
    const restore = new Set<string>();
    if (deleted.length > 20 || (deleted.length >= 5 && deleted.length > Object.keys(st.disk).length * 0.2)) {
      const answer = await this.ui.massDelete('local', deleted);
      if (!answer) throw new Paused();
      if (answer === 'restore') for (const p of deleted) restore.add(p);
    }

    const goneHashes = new Set<string>();
    for (const p of gone) {
      const base = st.disk[p][0];
      delete st.disk[p];
      if (!restore.has(p)) { this.removeVersion(p, base, !arrived.has(base)); goneHashes.add(base); }
    }
    // Такой же текст лежит рядом, но на другом устройстве тот файл убрали. Вместе с нашим удалением
    // пропала бы последняя копия, поэтому считаем это переносом и файл оставляем.
    if (goneHashes.size) for (const [q, f] of local) {
      const d = st.disk[q];
      if (d && goneHashes.has(d[0]) && !changed.some(c => c.p === q) && !st.files[q]?.some(v => v.h === d[0]))
        this.addVersion(q, d[0], f.size, f.mtime, undefined);
    }
    for (const { p, f, h } of changed) {
      const base = st.disk[p]?.[0];
      if (h !== base && !st.files[p]?.some(v => v.h === h)) this.addVersion(p, h, f.size, Math.min(f.mtime, this.now()), base);
      st.disk[p] = [h, f.size, f.mtime];
    }
    if (gone.length || changed.length) await this.save();
  }

  private dot() { const st = this.st; st.ctx[st.id] = ++st.ctr; st.dirty = true; return { d: st.id, c: st.ctr }; }

  private remember(p: string, v: Ver, k: 'd' | 'v') {
    const st = this.st, now = this.now();
    if (!v.s || st.cfg.keep <= 0) return;
    // Пока человек печатает, храним версию до начала правок, а не каждое автосохранение.
    if (k === 'v' && st.hist.some(x => x.p === p && now - x.t < HIST_MIN_GAP)) return;
    st.hist.push({ p, h: v.h, s: v.s, t: now, k });
  }

  private addVersion(p: string, h: string, s: number, t: number, base: string | undefined) {
    const st = this.st, old = st.files[p] ?? [];
    const replaced = old.find(v => v.h === base);
    if (replaced) this.remember(p, replaced, 'v');
    // Версии, которых это устройство ещё не показывало, остаются рядом и превратятся в конфликт.
    st.files[p] = [...old.filter(v => v.h !== base), { h, s, t, ...this.dot() }].sort(cmpVer);
    if (s) st.up[h] = p;
    st.mir[p] = 1;
  }

  private removeVersion(p: string, base: string, keepHistory: boolean) {
    const st = this.st, old = st.files[p] ?? [], removed = old.find(v => v.h === base);
    if (!removed) return;
    if (keepHistory) this.remember(p, removed, 'd');
    const rest = old.filter(v => v.h !== base);
    if (rest.length) st.files[p] = rest; else delete st.files[p];
    st.mir[p] = 1; st.dirty = true;
  }

  // ---- обмен индексами ----

  private absorb(f: Index) {
    const m = mergeIndex(this.st, f, this.now());
    const head = (vs?: Ver[]) => vs && winner(vs).h;
    for (const p of this.mirrored) if (head(m.files[p]) !== head(this.st.files[p])) this.st.mir[p] = 1;
    Object.assign(this.st, { ctx: m.ctx, files: m.files, hist: m.hist, cfg: m.cfg });
  }

  private async pull() {
    const st = this.st, prefix = this.key('.s3sync/dev/');
    const objs = await this.remote.list(prefix);
    const got: { id: string; etag: string; f: DeviceFile }[] = [];
    await pool(objs, 4, async o => {
      const id = o.key.slice(prefix.length).replace(/\.json$/, '');
      if (o.etag && st.etags[id] === o.etag) return;
      const body = await this.remote.get(o.key);
      if (body) got.push({ id, etag: o.etag, f: decodeDevice(await unpack(body)) });
    });

    const mine = got.find(g => g.id === st.id)?.f;
    if ((mine && mine.seq !== st.seq) || got.some(g => (g.f.ctx[st.id] ?? 0) > st.ctr)) this.changeId();
    for (const g of got) { this.absorb(g.f); st.etags[g.id] = g.etag; }

    const alive = new Set(objs.map(o => o.key.slice(prefix.length).replace(/\.json$/, '')));
    for (const id of Object.keys(st.etags)) if (!alive.has(id)) delete st.etags[id];
    if (st.seq > 0 && !alive.has(st.id)) {
      // Бакет очистили или устройство убрали из списка: заливаем всё, что есть, заново.
      for (const p of Object.keys(st.disk)) {
        const [h, s] = st.disk[p];
        if (st.files[p]?.some(v => v.h === h)) { if (s) st.up[h] = p; st.mir[p] = 1; }
      }
      st.dirty = true;
    }

    const byHash = new Map(Object.keys(st.disk).map(p => [st.disk[p][0], p]));
    for (const g of got) for (const h of g.f.want) { const p = byHash.get(h); if (p) st.up[h] = p; }
    if (got.length) await this.save();
  }

  /** Состояние откатилось или его скопировали на другое устройство: старые номера использовать нельзя. */
  private changeId() {
    const st = this.st, old = st.id;
    st.id = newId(); st.ctr = 0; st.seq = 0;
    for (const p of Object.keys(st.files))
      st.files[p] = st.files[p].map(v => v.d === old && v.c > st.pub ? { ...v, ...this.dot() } : v);
    st.ctx[old] = st.pub; st.pub = 0; st.dirty = true;
  }

  private resolveConflicts() {
    const st = this.st;
    for (const p of Object.keys(st.files)) {
      const vs = st.files[p];
      if (!isConflict(vs)) continue;
      const w = winner(vs);
      for (const v of new Map(vs.filter(x => x.h !== w.h && x.s > 0).map(x => [x.h, x])).values()) {
        const copy = conflictPath(p, v);
        if (st.files[copy]) continue;
        st.files[copy] = [{ ...v, ...this.dot() }];
        st.up[v.h] = copy; // освежаем содержимое, чтобы до публикации его не удалила уборка
        st.mir[copy] = 1;
        this.warnings.push(`Конфликт правок, сохранены обе версии: ${copy}`);
      }
      // Победитель остаётся со своей меткой: если его тем временем удалили на другом устройстве, удаление сработает.
      st.files[p] = vs.filter(v => v.h === w.h);
      st.mir[p] = 1; st.dirty = true;
    }
  }

  /** false: файл успел измениться, нужно пересканировать. */
  private async upload(): Promise<boolean> {
    const st = this.st, todo = Object.keys(st.up);
    if (!todo.length) return true;
    const used = new Set(Object.values(st.files).flat().map(v => v.h));
    let ok = true, n = 0;
    // Запись в up живёт до публикации индекса: пока на содержимое никто не ссылается, его может удалить уборка.
    await pool(todo, 4, async h => {
      if (used.has(h)) {
        if (this.now() - (this.sent.get(h) ?? 0) < 3600_000) return;
        const data = await this.findContent(h);
        if (data) { await this.remote.put(this.blobKey(h), data); this.sent.set(h, this.now()); }
        else {
          ok = false;
          // Содержимое сменилось раньше, чем мы его залили. Такую версию никто не видел, убираем её.
          for (const p of Object.keys(st.files)) {
            const rest = st.files[p].filter(v => !(v.h === h && v.d === st.id && v.c > st.pub));
            if (rest.length) st.files[p] = rest; else delete st.files[p];
          }
          // И забываем, что видели её на диске: если файл вернётся, это новая заметка, а не удалённая кем-то старая.
          for (const p of Object.keys(st.disk)) if (st.disk[p][0] === h && !st.files[p]?.some(v => v.h === h)) delete st.disk[p];
        }
        if (todo.length > 10) this.ui.progress(`Отправка ${++n}/${todo.length}`);
        if (data) return;
        st.hist = st.hist.filter(x => x.h !== h);
      } else st.hist = st.hist.filter(x => x.h !== h);
      delete st.up[h];
    });
    if (!st.dirty) st.up = dict();
    await this.save();
    return ok;
  }

  private async findContent(h: string): Promise<ArrayBuffer | null> {
    const st = this.st;
    for (const p of new Set([st.up[h], ...Object.keys(st.disk).filter(x => st.disk[x][0] === h)])) {
      const data = await this.readIfHash(p, h);
      if (data) return data;
    }
    return this.remote.get(this.blobKey(h));
  }

  private async readIfHash(p: string, h: string): Promise<ArrayBuffer | null> {
    try {
      const data = await this.fs.read(this.rawPath(p));
      return await hashOf(data) === h ? data : null;
    } catch { return null; }
  }

  private async publish() {
    const st = this.st;
    st.seq++;
    st.hist = pruneHist(st.hist, st.cfg.keep, this.now());
    await this.save(); // номера должны быть записаны до того, как их увидят другие
    const { id, ctr, seq, ctx, files, hist, cfg, want } = st;
    const body = await pack(encodeDevice({ id, name: this.opt.deviceName, seq, ctx, files, hist, cfg, want }));
    st.etags[id] = await this.remote.put(this.key(`.s3sync/dev/${id}.json`), body);
    st.pub = ctr; st.dirty = false; st.up = dict(); this.sent.clear();
    await this.save();
  }

  // ---- применение к диску ----

  /** true: что-то изменилось под руками, нужен ещё один проход. */
  private async apply(): Promise<boolean> {
    const st = this.st;
    let again = false, done = 0;
    const target = new Map(Object.keys(st.files).map(p => [p, winner(st.files[p])]));
    if (this.fs.caseInsensitive) {
      const seen = new Map<string, string>();
      for (const p of [...target.keys()].sort((a, b) => Number(!!st.disk[b]) - Number(!!st.disk[a]) || (a < b ? -1 : 1))) {
        const other = seen.get(p.toLowerCase());
        if (other) { target.delete(p); this.warnings.push(`Имена отличаются только регистром, здесь виден один файл: ${other} и ${p}`); }
        else seen.set(p.toLowerCase(), p);
      }
    }
    let dels = Object.keys(st.disk).filter(p => !st.files[p]);
    const writes = new Map([...target].filter(([p, v]) => st.disk[p]?.[0] !== v.h && !this.blocked(p, v.h)));
    const tick = async () => { if (++done % 25 === 0) await this.save(); };

    const total = Object.keys(st.disk).length, byHash = new Set([...writes.values()].map(v => v.h));
    const lost = dels.filter(p => !byHash.has(st.disk[p][0]));
    if (!this.trustRemoteDeletes && lost.length > 20 && lost.length > total * 0.3) {
      const answer = await this.ui.massDelete('remote', lost);
      if (!answer) throw new Paused();
      if (answer === 'restore') {
        for (const p of lost) { const [h, s, t] = st.disk[p]; this.addVersion(p, h, s, t, undefined); }
        await this.save();
        return true;
      }
    }

    // Перенос на другом устройстве делаем переносом и здесь, без повторной загрузки.
    const targets = new Map<string, string[]>();
    for (const [p, v] of writes) if (!st.disk[p]) targets.set(v.h, [...targets.get(v.h) ?? [], p]);
    for (const from of [...dels]) {
      const h = st.disk[from][0], to = targets.get(h)?.pop();
      if (!to) continue;
      const sameFile = this.fs.caseInsensitive && from.toLowerCase() === to.toLowerCase();
      const cur = await this.untouched(from);
      if (!cur || (!sameFile && await this.fs.stat(to))) { again = true; continue; }
      try { await this.fs.rename(this.rawPath(from), to, cur); } catch (e) {
        if (e instanceof Changed) again = true; else this.cantWrite(to, h, e);
        continue;
      }
      this.raw.delete(from);
      delete st.disk[from];
      await this.recordWritten(to, to, h);
      writes.delete(to); dels = dels.filter(p => p !== from);
      await tick();
    }
    for (const p of dels) {
      const cur = await this.untouched(p);
      if (!cur || !(await this.twinsPresent(p))) { again = true; continue; }
      try { await this.fs.trash(this.rawPath(p), cur); } catch (e) { if (!(e instanceof Changed)) throw e; again = true; continue; }
      delete st.disk[p];
      await tick();
    }

    let n = 0;
    const missing = new Set<string>();
    await pool([...writes], 4, async ([p, v]) => {
      let data = v.s ? await this.remote.get(this.blobKey(v.h)) : EMPTY;
      if (!data) {
        const copy = await this.remote.get(this.key('notes/' + p));
        if (copy && await hashOf(copy) === v.h) { data = copy; await this.remote.put(this.blobKey(v.h), copy); }
      }
      if (!data) { missing.add(v.h); this.warnings.push(`Содержимого пока нет на сервере, жду другое устройство: ${p}`); return; }
      if (v.s && await hashOf(data) !== v.h) throw new Error(`Файл на сервере повреждён: ${p}`);
      const cur = await this.untouched(p);
      if (cur === false) { again = true; return; }
      try { await this.fs.write(this.rawPath(p), data, v.t, cur); } catch (e) {
        if (e instanceof Changed) { again = true; return; }
        // Система могла вернуть ошибку уже после записи, поэтому верим содержимому, а не ошибке.
        if (!(await this.readIfHash(p, v.h))) { this.cantWrite(p, v.h, e); return; }
      }
      await this.recordWritten(p, this.rawPath(p), v.h);
      if (writes.size > 10) this.ui.progress(`Загрузка ${++n}/${writes.size}`);
      await tick();
    });
    const want = [...missing].sort();
    if (want.join() !== st.want.join()) { st.want = want; st.dirty = true; }
    if (done || st.dirty) await this.save();
    return again;
  }

  /** Запоминаем файл, только перечитав его: сразу после записи его уже могли поправить. */
  private async recordWritten(p: string, raw: string, h: string) {
    this.st.disk[p] = [h, -1, -1];
    const s = await this.fs.stat(raw);
    if (s && await this.readIfHash(p, h)) this.st.disk[p] = [h, s.size, s.mtime];
  }

  private blocked(p: string, h: string) {
    const b = this.badWrites.get(p);
    return !!b && b.h === h && this.now() < b.until;
  }

  /** Файлы с тем же текстом, которые мы считаем лежащими на диске, правда там. Иначе удалим последнюю копию. */
  private async twinsPresent(p: string): Promise<boolean> {
    const h = this.st.disk[p][0];
    for (const q of Object.keys(this.st.disk))
      if (q !== p && this.st.disk[q][0] === h && !(await this.fs.stat(this.rawPath(q)))) return false;
    return true;
  }

  private cantWrite(p: string, h: string, e: unknown) {
    this.badWrites.set(p, { h, until: this.now() + 10 * 60_000 });
    this.warnings.push(`Не удалось записать «${p}»: ${e instanceof Error ? e.message : e}`);
  }

  /** Файл на диске ровно такой, каким мы его запомнили (null: его нет, и мы о нём не знаем). false: что-то поменялось. */
  private async untouched(p: string): Promise<Expect | false> {
    const d = this.st.disk[p], raw = this.rawPath(p);
    if (this.fs.busy(raw)) return false;
    const s = await this.fs.stat(raw);
    if (!d) return s ? false : null;
    if (!s) return false;
    if (s.size === d[1] && s.mtime === d[2]) return s;
    return await this.readIfHash(p, d[0]) ? s : false;
  }

  // ---- первое подключение ----

  private async join() {
    const st = this.st;
    await this.pull();
    const local = await this.listLocal(), hashes = new Map<string, string>();
    await pool([...local], 4, async ([p, f]) => { const h = await this.localHash(f); if (h) hashes.set(p, h); else local.delete(p); });
    // Содержимое, которое сервер уже видел: старая версия или копия файла, который потом перенесли.
    const known = new Set([...st.hist.map(x => x.h), ...Object.values(st.files).flat().map(v => v.h)]);
    const onlyLocal: string[] = [], differ: string[] = [], stale: string[] = [];
    for (const [p, h] of hashes) {
      if (st.files[p]?.some(v => v.h === h)) continue;
      if (known.has(h)) stale.push(p);
      else (st.files[p] ? differ : onlyLocal).push(p);
    }
    const remote = Object.keys(st.files).length;
    let mode: 'server' | 'merge' | null = 'server';
    if (onlyLocal.length || differ.length) mode = await this.ui.join({ remote, local: local.size, onlyLocal: onlyLocal.sort(), differ: differ.sort() });
    if (!mode) throw new Paused();
    if (mode === 'server') {
      for (const p of differ) { await this.fs.trash(this.rawPath(p), local.get(p)!); local.delete(p); }
      stale.push(...onlyLocal);
      this.trustRemoteDeletes = true;
    }
    const skip = new Set(mode === 'merge' ? [...onlyLocal, ...differ] : []);
    for (const [p, f] of local) if (!skip.has(p)) st.disk[p] = [hashes.get(p)!, f.size, f.mtime];
    st.joined = true; st.dirty = true;
    await this.save();
  }

  // ---- читаемая копия и уборка ----

  private async updateMirror() {
    const st = this.st, todo = Object.keys(st.mir);
    if (!todo.length) return;
    if (!this.opt.mirror) { st.mir = dict(); return; }
    await pool(todo, 4, async p => {
      try {
        const vs = st.files[p], key = this.key('notes/' + p);
        if (!vs) await this.remote.del(key);
        else {
          const v = winner(vs);
          const data = v.s ? (st.disk[p]?.[0] === v.h ? await this.readIfHash(p, v.h) : null) ?? await this.remote.get(this.blobKey(v.h)) : EMPTY;
          if (!data) return;
          await this.remote.put(key, data);
        }
        delete st.mir[p];
        this.mirrored.add(p);
      } catch (e) { this.warnings.push(`Читаемая копия не обновилась (${p}): ${e instanceof Error ? e.message : e}`); }
    });
    await this.save();
  }

  /** Раз в сутки одно из устройств удаляет ненужное содержимое и сверяет читаемую копию. */
  private async cleanup(force = false) {
    const st = this.st, now = this.now(), mark = this.key('.s3sync/gc');
    if (!force && now - st.gcAt < DAY) return;
    const last = (await this.remote.list(mark)).find(o => o.key === mark);
    if (!force && last && now - last.modified < DAY) { st.gcAt = last.modified; await this.save(); return; }
    await this.remote.put(mark, new TextEncoder().encode(st.id).buffer as ArrayBuffer);
    st.hist = pruneHist(st.hist, st.cfg.keep, now);
    const used = new Set([...Object.values(st.files).flat().map(v => v.h), ...st.hist.map(x => x.h), ...Object.keys(st.up)]);
    const blobs = this.key('.s3sync/blobs/');
    const old = (await this.remote.list(blobs)).filter(o => !used.has(o.key.slice(blobs.length)) && now - o.modified > 2 * DAY);
    await pool(old, 4, o => this.remote.del(o.key));

    if (this.opt.mirror) {
      const prefix = this.key('notes/'), have = new Map((await this.remote.list(prefix)).map(o => [o.key.slice(prefix.length), o]));
      // Раз в сутки хватает размеров, по кнопке сверяем содержимое целиком.
      await pool(Object.keys(st.files), 8, async p => {
        const v = winner(st.files[p]);
        if (have.get(p)?.size !== v.s) { st.mir[p] = 1; return; }
        if (!force || !v.s) return;
        const data = await this.remote.get(prefix + p);
        if (!data || await hashOf(data) !== v.h) st.mir[p] = 1;
      });
      // Свежие лишние файлы не трогаем: их могло только что добавить другое устройство.
      for (const [p, o] of have) if (!st.files[p] && (force || now - o.modified > 3600_000)) st.mir[p] = 1;
      await this.updateMirror();
    }
    st.gcAt = now;
    await this.save();
  }

  // ---- действия из настроек ----

  info() { return this.exclusive(async () => { await this.load(); return { id: this.st.id, joined: this.st.joined, files: Object.keys(this.st.files).length, cfg: this.st.cfg as Cfg }; }); }
  history(): Promise<Hist[]> { return this.exclusive(async () => { await this.load(); return pruneHist(this.st.hist, this.st.cfg.keep, this.now()); }); }

  restore(x: Hist): Promise<string> {
    return this.exclusive(async () => {
      const data = await this.remote.get(this.blobKey(x.h));
      if (!data) throw new Error('Этой версии на сервере уже нет');
      const dot = x.p.lastIndexOf('.'), cut = dot > x.p.lastIndexOf('/') + 1 ? dot : x.p.length;
      let p = x.p;
      for (let i = 1; await this.fs.stat(p); i++) p = `${x.p.slice(0, cut)} (восстановлено${i > 1 ? ' ' + i : ''})${x.p.slice(cut)}`;
      await this.fs.write(p, data, this.now(), null);
      return p;
    });
  }

  setKeep(days: number) {
    return this.exclusive(async () => { await this.load(); this.st.cfg = { keep: days, t: this.now() }; this.st.dirty = true; await this.save(); });
  }

  rebuild() { return this.exclusive(async () => { await this.load(); if (this.st.joined) { await this.pull(); await this.cleanup(true); } }); }

  devices(): Promise<DeviceInfo[]> {
    return this.exclusive(async () => {
      await this.load();
      const out: DeviceInfo[] = [];
      await pool(await this.remote.list(this.key('.s3sync/dev/')), 4, async o => {
        const b = await this.remote.get(o.key);
        if (b) { const f = decodeDevice(await unpack(b)); out.push({ id: f.id, name: f.name, modified: o.modified, me: f.id === this.st.id }); }
      });
      return out.sort((a, b) => b.modified - a.modified);
    });
  }

  forget(id: string) {
    return this.exclusive(async () => {
      await this.load();
      if (id === this.st.id) throw new Error('Это текущее устройство');
      await this.pull(); await this.publish(); // сначала забираем всё, что знало то устройство
      await this.remote.del(this.key(`.s3sync/dev/${id}.json`));
    });
  }
}
