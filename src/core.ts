// Модель данных и слияние. Чистые функции, без ввода-вывода.
//
// Каждая версия файла помечена «точкой» (устройство, номер). Индекс хранит ctx: до какого номера
// он видел изменения каждого устройства. Если версии в индексе нет, но ctx её покрывает, значит
// её сознательно удалили или заменили. Поэтому записи об удалениях хранить не нужно.

export interface Ver { h: string; s: number; t: number; d: string; c: number }
/** Прошлая версия: k = 'd' (файл удалён) или 'v' (заменён новой версией). */
export interface Hist { p: string; h: string; s: number; t: number; k: 'd' | 'v' }
export type Ctx = Record<string, number>;
export interface Cfg { keep: number; t: number }
export interface Index { ctx: Ctx; files: Record<string, Ver[]>; hist: Hist[]; cfg: Cfg }
export interface DeviceFile extends Index { id: string; name: string; seq: number; want: string[] }

export const DAY = 86400_000;
export const HIST_PER_PATH = 5;
export const HIST_MIN_GAP = 10 * 60_000;

/** Словарь без прототипа: заметка может называться и «__proto__». */
export const dict = <T>(src?: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), src);

export const emptyIndex = (): Index => ({ ctx: dict(), files: dict(), hist: [], cfg: { keep: 14, t: 0 } });

const covers = (ctx: Ctx, v: Ver) => (ctx[v.d] ?? 0) >= v.c;
const sameDot = (a: Ver, b: Ver) => a.d === b.d && a.c === b.c;

export function mergeIndex(a: Index, b: Index, now: number): Index {
  const files = dict<Ver[]>();
  for (const p of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    const va = a.files[p] ?? [], vb = b.files[p] ?? [];
    const out = va.filter(v => vb.some(w => sameDot(v, w)) || !covers(b.ctx, v));
    for (const w of vb) if (!covers(a.ctx, w)) out.push(w);
    if (out.length) files[p] = out.sort(cmpVer);
  }
  const ctx = dict(a.ctx);
  for (const d of Object.keys(b.ctx)) ctx[d] = Math.max(ctx[d] ?? 0, b.ctx[d]);
  const cfg = b.cfg.t > a.cfg.t || (b.cfg.t === a.cfg.t && b.cfg.keep > a.cfg.keep) ? b.cfg : a.cfg;
  return { ctx, files, cfg: { ...cfg }, hist: pruneHist([...a.hist, ...b.hist], cfg.keep, now) };
}

export function pruneHist(hist: Hist[], keepDays: number, now: number): Hist[] {
  if (keepDays <= 0) return [];
  const seen = new Set<string>(), perPath = new Map<string, number>(), out: Hist[] = [];
  const key = (x: Hist) => `${x.p}\n${x.h}\n${x.t}`;
  for (const x of [...hist].sort((x, y) => y.t - x.t || (key(x) < key(y) ? -1 : 1))) {
    if (x.t < now - keepDays * DAY || seen.has(key(x))) continue;
    seen.add(key(x));
    const n = perPath.get(x.p) ?? 0;
    if (n >= HIST_PER_PATH) continue;
    perPath.set(x.p, n + 1);
    out.push(x);
  }
  return out;
}

/** Одинаковый на всех устройствах порядок: победитель конфликта стоит первым. Пустой файл непустому всегда проигрывает. */
export function cmpVer(a: Ver, b: Ver): number {
  return Number(b.s > 0) - Number(a.s > 0) || b.t - a.t || (a.h < b.h ? -1 : a.h > b.h ? 1 : 0) || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0) || b.c - a.c;
}

export const winner = (vs: Ver[]): Ver => vs.length === 1 ? vs[0] : [...vs].sort(cmpVer)[0];
export const isConflict = (vs: Ver[]): boolean => vs.some(v => v.h !== vs[0].h);

/** Имя копии зависит только от содержимого, поэтому все устройства создают один и тот же файл. */
export function conflictPath(path: string, v: Ver): string {
  const slash = path.lastIndexOf('/') + 1, dot = path.lastIndexOf('.');
  const cut = dot > slash ? dot : path.length;
  const day = new Date(v.t).toISOString().slice(0, 10);
  return `${path.slice(0, cut)} (конфликт ${day} ${v.h.replace(/[^A-Za-z0-9]/g, 'x').slice(0, 5)})${path.slice(cut)}`;
}

/** Не даём чужому индексу писать за пределы заметок и в скрытые папки (.obsidian и т.п.). */
export function safePath(p: string): boolean {
  return p.length > 0 && !p.includes('\\') && !/^[A-Za-z]:/.test(p) && !/[\u0000-\u001f]/.test(p)
    && p.split('/').every(s => s.length > 0 && !s.startsWith('.'));
}

// ---- компактная запись индекса ----

export function encodeDevice(f: DeviceFile): string {
  const files = dict<unknown[]>();
  for (const p of Object.keys(f.files).sort()) files[p] = f.files[p].map(v => [v.h, v.s, v.t, v.d, v.c]);
  return JSON.stringify({
    v: 1, id: f.id, name: f.name, seq: f.seq, ctx: f.ctx, cfg: f.cfg, want: f.want, files,
    hist: f.hist.map(x => [x.p, x.h, x.s, x.t, x.k]),
  });
}

export function decodeDevice(text: string): DeviceFile {
  const j = JSON.parse(text);
  if (j.v !== 1) throw new Error('Индекс записан более новой версией плагина, обнови плагин на этом устройстве');
  const files = dict<Ver[]>();
  for (const p of Object.keys(j.files))
    if (safePath(p)) files[p] = j.files[p].map(([h, s, t, d, c]: any[]) => ({ h, s, t, d, c }));
  return {
    id: j.id, name: j.name, seq: j.seq, ctx: dict(j.ctx), cfg: j.cfg, want: j.want ?? [], files,
    hist: j.hist.map(([p, h, s, t, k]: any[]) => ({ p, h, s, t, k })).filter((x: Hist) => safePath(x.p)),
  };
}
