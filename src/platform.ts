// Всё, что связывает движок с Obsidian: файлы, сеть, хранилище состояния.
import { type App, Platform, TFile, normalizePath, requestUrl } from 'obsidian';
import { Changed, type Expect, type Fs, type LocalFile, type State, type Store } from './engine.ts';
import type { Http } from './s3.ts';

const WIN_BAD = /[<>:"|?*]|[. ](\/|$)|(^|\/)(con|prn|aux|nul|com\d|lpt\d)(\.|\/|$)/i;

export class ObsidianFs implements Fs {
  caseInsensitive = Platform.isWin || Platform.isMacOS || Platform.isIosApp;
  /** Когда в последний раз печатали в файле: Obsidian сохраняет его с задержкой около двух секунд. */
  private typed = new Map<string, number>();
  private app: App;
  constructor(app: App) { this.app = app; }

  noteTyping(path: string) { this.typed.set(path, Date.now()); }
  busy(path: string) { return Date.now() - (this.typed.get(path) ?? 0) < 4000; }

  async list(): Promise<LocalFile[]> {
    return this.app.vault.getFiles().map(f => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime }));
  }
  async stat(path: string): Promise<LocalFile | null> {
    const s = await this.app.vault.adapter.stat(path);
    return s?.type === 'file' ? { path, size: s.size, mtime: s.mtime } : null;
  }
  read(path: string) { return this.app.vault.adapter.readBinary(path); }

  private async check(path: string, e: Expect) {
    const s = await this.stat(path);
    if (s?.size !== e?.size || s?.mtime !== e?.mtime || this.busy(path)) throw new Changed(path);
  }
  private async mkdirs(path: string) {
    const parts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.createFolder(dir).catch(async e => {
        if (!(await this.app.vault.adapter.exists(dir))) throw e; // параллельная запись могла успеть создать папку
      });
    }
  }
  private validate(path: string) { if (Platform.isWin && WIN_BAD.test(path)) throw new Error('такое имя запрещено в Windows'); }

  async write(path: string, data: ArrayBuffer, mtime: number, expect: Expect) {
    this.validate(path);
    await this.mkdirs(path);
    await this.check(path, expect);
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.app.vault.modifyBinary(f, data, { mtime });
    else if (expect) await this.app.vault.adapter.writeBinary(path, data, { mtime });
    else await this.app.vault.createBinary(path, data, { mtime });
  }
  async rename(from: string, to: string, expect: Expect) {
    this.validate(to);
    await this.mkdirs(to);
    await this.check(from, expect);
    const f = this.app.vault.getAbstractFileByPath(from);
    // Именно vault.rename: ссылки в заметках уже поправило устройство, где файл перенесли.
    if (f) await this.app.vault.rename(f, normalizePath(to)); else await this.app.vault.adapter.rename(from, to);
    await this.pruneDirs(from);
  }
  async trash(path: string, expect: Expect) {
    await this.check(path, expect);
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f) await this.app.vault.trash(f, false); else await this.app.vault.adapter.trashLocal(path);
    await this.pruneDirs(path);
  }
  private async pruneDirs(path: string) {
    for (let dir = path; (dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/'))));) {
      try {
        const l = await this.app.vault.adapter.list(dir);
        if (l.files.length || l.folders.length) return;
        await this.app.vault.adapter.rmdir(dir, false);
      } catch { return; }
    }
  }
}

export const http: Http = async r => {
  const res = await requestUrl({ url: r.url, method: r.method, headers: r.headers, body: r.body, throw: false });
  return { status: res.status, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v])), body: res.arrayBuffer };
};

/** Состояние живёт в базе устройства, а не в папке заметок, чтобы не уехать на другое устройство вместе с ней. */
export class IdbStore implements Store {
  private name: string; private key: string;
  constructor(vaultId: string, target: string) { this.name = 'simple-s3-sync-' + vaultId; this.key = target; }
  private open(): Promise<IDBDatabase> {
    return new Promise((ok, no) => {
      const r = indexedDB.open(this.name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('state');
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    try {
      return await new Promise<T>((ok, no) => {
        const t = db.transaction('state', mode), r = fn(t.objectStore('state'));
        t.oncomplete = () => ok(r.result); t.onabort = t.onerror = () => no(t.error ?? r.error);
      });
    } finally { db.close(); }
  }
  async load() { return (await this.tx('readonly', s => s.get(this.key)) as State | undefined) ?? null; }
  async save(st: State) { await this.tx('readwrite', s => s.put(st, this.key)); }
}
