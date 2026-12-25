// Общий набор плагинов. На каждый плагин в бакете один объект с версией и файлами.
// Побеждает более новая версия. Включение и выключение остаётся личным делом устройства.
import type { Remote } from './s3.ts';
import { dict } from './core.ts';
import { pack, unpack } from './util.ts';

export type Files = Record<string, string>;
export interface Installed { version: string; enabled: boolean; name: string }
export interface PluginHost {
  mobile: boolean;
  installed(): Promise<Record<string, Installed>>;
  read(id: string): Promise<Files>;
  /** Записать файлы плагина. enable: включить после первой установки. */
  install(id: string, files: Files, enable: boolean): Promise<void>;
  disable(id: string): Promise<void>;
  /** Подходит ли версия Obsidian. */
  supports(minApp: string): boolean;
  /** Плагин удалили на этом устройстве. Убрать у всех или только здесь? */
  askRemoved(name: string): Promise<'all' | 'here' | null>;
}
interface Meta { version: string; name: string; minApp: string; desktopOnly: boolean; removed: boolean; t: number }
interface Bundle extends Meta { v: 1; id: string; files: Files }
export interface PluginState {
  etags: Record<string, string>;
  remote: Record<string, Meta>;
  /** Плагины, которые были на этом устройстве после прошлого прохода. */
  base: Record<string, string>;
  /** Удалены только здесь: сами не ставим. */
  skip: string[];
  /** Какие удаления уже исполнили, чтобы плагин можно было вернуть руками. */
  handled: Record<string, number>;
}
export interface PluginStore { load(): Promise<PluginState | null>; save(s: PluginState): Promise<void> }

const ALLOWED = ['main.js', 'styles.css', 'data.json', 'manifest.json'];
/** Себя обновляет BRAT, а второй синк заметок разносить по устройствам нельзя. */
export const NEVER = ['simple-s3-sync', 'remotely-save'];
const validId = (id: string) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(id);

export function cmpVersion(a: string, b: string): number {
  const x = a.split(/[.+-]/), y = b.split(/[.+-]/);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? '0', q = y[i] ?? '0', n = Number(p) - Number(q);
    if (Number.isNaN(n) ? p !== q : n) return Number.isNaN(n) ? (p < q ? -1 : 1) : n;
  }
  return 0;
}

export class PluginSync {
  private remote: Remote; private store: PluginStore; private host: PluginHost; private prefix: string; private now: () => number;
  constructor(remote: Remote, store: PluginStore, host: PluginHost, prefix: string, now: () => number = Date.now) {
    this.remote = remote; this.store = store; this.host = host; this.prefix = prefix + '.s3sync/plugins/'; this.now = now;
  }

  private key(id: string) { return `${this.prefix}${id}.json`; }

  private async fetch(id: string): Promise<Bundle | null> {
    const body = await this.remote.get(this.key(id));
    if (!body) return null;
    const b = JSON.parse(await unpack(body)) as Bundle;
    if (b.v !== 1 || b.id !== id) throw new Error(`Непонятная запись о плагине ${id}`);
    return b;
  }

  private async put(st: PluginState, b: Bundle) {
    const { v: _v, id, files: _f, ...meta } = b;
    st.etags[id] = await this.remote.put(this.key(id), await pack(JSON.stringify(b)));
    st.remote[id] = meta;
  }

  private async publish(st: PluginState, id: string) {
    const files = await this.host.read(id), m = JSON.parse(files['manifest.json']);
    await this.put(st, {
      v: 1, id, version: m.version, name: m.name ?? id, minApp: m.minAppVersion ?? '0.0.0', desktopOnly: !!m.isDesktopOnly,
      removed: false, t: this.now(), files,
    });
    st.base[id] = m.version;
    st.skip = st.skip.filter(x => x !== id);
  }

  /** Возвращает сообщения о том, что поменялось на этом устройстве. */
  async sync(): Promise<string[]> {
    const s = await this.store.load(), notes: string[] = [];
    const st: PluginState = {
      etags: dict(s?.etags), remote: dict(s?.remote), base: dict(s?.base), handled: dict(s?.handled), skip: s?.skip ?? [],
    };
    const fail = (name: string, e: unknown) => notes.push(`Плагин ${name}: ${e instanceof Error ? e.message : e}`);

    const seen = new Set<string>();
    for (const o of await this.remote.list(this.prefix)) {
      const id = o.key.slice(this.prefix.length).replace(/\.json$/, '');
      if (!validId(id) || NEVER.includes(id)) continue;
      seen.add(id);
      if (o.etag && st.etags[id] === o.etag) continue;
      try {
        const b = await this.fetch(id);
        if (!b) continue;
        const { v: _v, id: _id, files: _f, ...meta } = b;
        st.remote[id] = meta; st.etags[id] = o.etag;
      } catch (e) { fail(id, e); }
    }
    for (const id of Object.keys(st.remote)) if (!seen.has(id)) { delete st.remote[id]; delete st.etags[id]; }

    const local = await this.host.installed();
    for (const id of new Set([...Object.keys(local), ...Object.keys(st.remote), ...Object.keys(st.base)])) {
      if (!validId(id) || NEVER.includes(id)) continue;
      const l = local[id], r = st.remote[id], base = st.base[id];
      const name = l?.name ?? r?.name ?? id;
      try {
        if (!l) {
          if (base !== undefined) { // был и пропал: удалили здесь
            if (r && !r.removed) {
              if (await this.host.askRemoved(name) === 'all') {
                const t = this.now();
                await this.put(st, { ...r, v: 1, id, removed: true, t, files: {} });
                st.handled[id] = t;
              } else st.skip.push(id);
            }
            delete st.base[id];
          } else if (r && !r.removed && !st.skip.includes(id) && !(r.desktopOnly && this.host.mobile)) {
            if (!this.host.supports(r.minApp)) { notes.push(`Плагину ${name} нужен Obsidian ${r.minApp} или новее`); continue; }
            await this.install(st, id, true);
            notes.push(`Установлен плагин ${name}`);
          }
        } else if (r?.removed) {
          if (st.handled[id] !== r.t) {
            // Не стираем, а выключаем: вместе с папкой плагина пропали бы его настройки.
            if (l.enabled) { await this.host.disable(id); notes.push(`Плагин ${name} выключен: его удалили на другом устройстве`); }
            st.handled[id] = r.t; delete st.base[id];
          } else if (l.enabled) await this.publish(st, id); // вернули руками
        } else if (!r) {
          if (l.enabled) await this.publish(st, id);
        } else {
          const d = cmpVersion(l.version, r.version);
          if (d > 0 && (l.enabled || base !== undefined)) await this.publish(st, id);
          else if (d < 0 && this.host.supports(r.minApp)) { await this.install(st, id, false); notes.push(`Обновлён плагин ${name} до ${r.version}`); }
          else st.base[id] = l.version;
          st.skip = st.skip.filter(x => x !== id);
        }
      } catch (e) { fail(name, e); }
      await this.store.save(st);
    }
    await this.store.save(st);
    return notes;
  }

  private async install(st: PluginState, id: string, fresh: boolean) {
    const b = await this.fetch(id);
    if (!b || b.removed) throw new Error('на сервере нет файлов, попробую позже');
    const files: Files = {};
    for (const f of ALLOWED) if (typeof b.files[f] === 'string' && (fresh || f !== 'data.json')) files[f] = b.files[f];
    if (!files['main.js'] || JSON.parse(files['manifest.json'] ?? '{}').id !== id) throw new Error('на сервере неполный плагин');
    await this.host.install(id, files, fresh);
    st.base[id] = b.version;
  }
}
