import { type App, Platform, requireApiVersion } from 'obsidian';
import type { Files, Installed, PluginHost } from './plugins.ts';
import { askPluginRemoved } from './ui.ts';

const FILES = ['main.js', 'styles.css', 'data.json', 'manifest.json'];

/** app.plugins не описан в публичном API, но на нём же работает BRAT. */
interface PluginManager {
  enabledPlugins: Set<string>;
  loadManifests(): Promise<void>;
  enablePlugin(id: string): Promise<boolean>;
  disablePlugin(id: string): Promise<void>;
  enablePluginAndSave(id: string): Promise<boolean>;
  disablePluginAndSave(id: string): Promise<void>;
}

export class ObsidianPluginHost implements PluginHost {
  mobile = Platform.isMobile;
  private app: App;
  private dirs = new Map<string, string>();
  constructor(app: App) { this.app = app; }

  private get pm() { return (this.app as any).plugins as PluginManager; }
  private get root() { return this.app.vault.configDir + '/plugins'; }
  private dir(id: string) { return this.dirs.get(id) ?? `${this.root}/${id}`; }

  /** Смотрим на диск, а не в память Obsidian. Ошибка чтения прерывает проход: она не должна выглядеть как удаление. */
  async installed(): Promise<Record<string, Installed>> {
    const a = this.app.vault.adapter, out: Record<string, Installed> = {};
    this.dirs.clear();
    if (!(await a.exists(this.root))) throw new Error('не найдена папка плагинов');
    for (const dir of (await a.list(this.root)).folders) {
      if (!(await a.exists(dir + '/manifest.json'))) continue;
      const m = JSON.parse(await a.read(dir + '/manifest.json'));
      out[m.id] = { version: m.version, name: m.name ?? m.id, enabled: this.pm.enabledPlugins.has(m.id) };
      this.dirs.set(m.id, dir);
    }
    return out;
  }

  async read(id: string): Promise<Files> {
    const a = this.app.vault.adapter, out: Files = {};
    for (const f of FILES) if (await a.exists(`${this.dir(id)}/${f}`)) out[f] = await a.read(`${this.dir(id)}/${f}`);
    if (!out['main.js'] || !out['manifest.json']) throw new Error('не хватает файлов плагина');
    return out;
  }

  async install(id: string, files: Files, enable: boolean) {
    const a = this.app.vault.adapter, dir = this.dir(id), on = this.pm.enabledPlugins.has(id);
    if (!(await a.exists(dir))) await a.mkdir(dir);
    if (on) await this.pm.disablePlugin(id);
    try {
      for (const f of FILES) { // manifest.json последним: без него недописанный плагин не виден
        if (files[f] === undefined || (f === 'data.json' && await a.exists(`${dir}/${f}`))) continue;
        await a.write(`${dir}/${f}`, files[f]);
      }
      await this.pm.loadManifests();
    } finally {
      if (on) await this.pm.enablePlugin(id);
    }
    if (!on && enable && !(await this.pm.enablePluginAndSave(id))) throw new Error('установлен, но не включился, включи вручную');
  }

  disable(id: string) { return this.pm.disablePluginAndSave(id); }
  supports(v: string) { return requireApiVersion(v); }
  askRemoved(name: string) { return askPluginRemoved(this.app, name); }

  /** Меняется, когда поставили, обновили, удалили или переключили плагин. */
  signature(): string {
    const m = (this.app as any).plugins.manifests as Record<string, { version: string }>;
    return Object.keys(m).sort().map(id => `${id}@${m[id].version}${this.pm.enabledPlugins.has(id) ? '+' : ''}`).join();
  }
}
