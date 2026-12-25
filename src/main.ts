import { type App, MarkdownView, Notice, Platform, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { Engine, type State } from './engine.ts';
import { readRemotelySave } from './legacy.ts';
import { IdbStore, ObsidianFs, http } from './platform.ts';
import { ObsidianPluginHost } from './pluginHost.ts';
import { type PluginState, PluginSync } from './plugins.ts';
import { S3, type S3Config } from './s3.ts';
import { HistoryModal, askJoin, askMassDelete, askYes } from './ui.ts';

interface Settings extends S3Config { prefix: string; deviceName: string; pollSec: number; mirror: boolean; enabled: boolean; plugins: boolean }
const DEFAULTS: Settings = {
  endpoint: '', region: 'us-east-1', bucket: '', accessKey: '', secretKey: '', pathStyle: true,
  prefix: '', deviceName: '', pollSec: 15, mirror: true, enabled: false, plugins: false,
};
const SHARED: (keyof Settings)[] = ['endpoint', 'region', 'bucket', 'accessKey', 'secretKey', 'pathStyle', 'prefix', 'mirror'];
const guessName = () => Platform.isIosApp ? (Platform.isTablet ? 'iPad' : 'iPhone') : Platform.isAndroidApp ? 'Android' : Platform.isMacOS ? 'Mac' : Platform.isWin ? 'Windows' : 'Linux';
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

export default class SimpleS3Sync extends Plugin {
  cfg!: Settings;
  engine: Engine | null = null;
  private fs!: ObsidianFs;
  private bar: HTMLElement | null = null;
  private timer = 0;
  private busy = false;
  private again = false;
  private paused = false;
  private lastError = '';
  private lastSync = 0;
  private ready = false;
  private plugins: PluginSync | null = null;
  private host!: ObsidianPluginHost;
  private pluginsAt = 0;
  private pluginsSig = '';

  async onload() {
    this.cfg = { ...DEFAULTS, ...await this.loadData() };
    if (!this.cfg.deviceName) this.cfg.deviceName = guessName();
    this.fs = new ObsidianFs(this.app);
    this.host = new ObsidianPluginHost(this.app);
    this.addSettingTab(new Tab(this.app, this));
    this.addRibbonIcon('refresh-cw', 'Синхронизировать', () => this.run(true));
    if (!Platform.isMobile) this.bar = this.addStatusBarItem();
    this.addCommand({ id: 'sync', name: 'Синхронизировать сейчас', callback: () => this.run(true) });
    this.addCommand({ id: 'history', name: 'Вернуть удалённое или прошлую версию', callback: () => this.openHistory() });

    // Файлы читаем только после полной загрузки хранилища, иначе список будет неполным.
    this.app.workspace.onLayoutReady(() => {
      this.ready = true;
      this.connect();
      const touched = () => this.schedule(2000);
      this.registerEvent(this.app.vault.on('create', touched));
      this.registerEvent(this.app.vault.on('modify', touched));
      this.registerEvent(this.app.vault.on('delete', touched));
      this.registerEvent(this.app.vault.on('rename', touched));
      this.registerEvent(this.app.workspace.on('editor-change', (_e, info) => { if (info.file) this.fs.noteTyping(info.file.path); }));
      this.registerDomEvent(document, 'visibilitychange', () => this.schedule(document.hidden ? 0 : 300));
      this.registerDomEvent(window, 'online', () => this.schedule(500));
      this.registerInterval(window.setInterval(() => {
        const every = (document.hidden ? Math.max(60, this.cfg.pollSec) : this.cfg.pollSec) * 1000;
        if (Date.now() - this.lastSync >= every) this.run(false);
      }, 1000));
    });
  }

  onunload() { window.clearTimeout(this.timer); this.engine = null; }

  configured() { const c = this.cfg; return !!(c.endpoint && c.bucket && c.accessKey && c.secretKey); }
  s3() { return new S3({ ...this.cfg, endpoint: this.cfg.endpoint.trim(), region: this.cfg.region.trim() || 'us-east-1' }, http); }
  prefix() { const p = this.cfg.prefix.trim().replace(/^\/+|\/+$/g, ''); return p ? p + '/' : ''; }

  connect() {
    this.engine = null; this.plugins = null; this.paused = false; this.lastError = '';
    if (!this.ready || !this.cfg.enabled || !this.configured()) { this.show(this.cfg.enabled ? 'S3: не настроен' : 'S3: выключен'); return; }
    const vaultId = (this.app as any).appId ?? this.app.vault.getName();
    const target = [this.cfg.endpoint.trim(), this.cfg.bucket, this.prefix()].join('|');
    this.engine = new Engine(this.fs, this.s3(), new IdbStore<State>(vaultId, target), {
      join: i => askJoin(this.app, i),
      massDelete: (w, p) => askMassDelete(this.app, w, p),
      progress: t => this.show('S3: ' + t),
    }, { prefix: this.prefix(), deviceName: this.cfg.deviceName, mirror: this.cfg.mirror });
    if (this.cfg.plugins) this.plugins = new PluginSync(this.s3(), new IdbStore<PluginState>(vaultId, target + '|plugins'), this.host, this.prefix());
    this.pluginsAt = 0;
    this.schedule(500);
  }

  async save(reconnect = true) { await this.saveData(this.cfg); if (reconnect) this.connect(); }

  schedule(ms: number) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.run(false), ms);
  }

  async run(manual: boolean) {
    const engine = this.engine;
    if (!engine) { if (manual) new Notice('Синк выключен или не настроен: открой настройки Simple S3 Sync'); return; }
    if ((this.app as any).plugins?.enabledPlugins?.has('remotely-save')) {
      this.show('S3: мешает Remotely Save');
      if (manual || !this.lastError) new Notice('Сначала выключи Remotely Save: два синка одновременно испортят друг другу работу', 10000);
      this.lastError = 'remotely-save'; this.lastSync = Date.now();
      return;
    }
    if (this.busy) { this.again = true; return; }
    if (this.paused && !manual) return;
    this.busy = true;
    try {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (manual && view) await view.save();
      this.show('S3: синк…');
      const r = await engine.sync();
      if (engine !== this.engine) return;
      this.paused = r.status === 'paused';
      if (!this.paused) await this.syncPlugins(manual);
      this.show(this.paused ? 'S3: пауза' : r.warnings.length ? `S3: внимание (${r.warnings.length})` : 'S3: ✓', r.warnings.join('\n'));
      const text = r.warnings.slice(0, 5).join('\n');
      if (text && (manual || text !== this.lastError)) new Notice(text, 10000);
      else if (manual) new Notice(this.paused ? 'Синк на паузе. Нажми ещё раз, чтобы вернуться к вопросу' : 'Синхронизировано');
      this.lastError = text;
    } catch (e) {
      console.error('Simple S3 Sync', e);
      this.show('S3: ошибка', msg(e));
      // Одну и ту же ошибку на каждом проходе не повторяем, пропажу сети в фоне не показываем вовсе.
      if (manual || (msg(e) !== this.lastError && !msg(e).startsWith('Нет связи'))) new Notice('Синк: ' + msg(e), 10000);
      this.lastError = msg(e);
    } finally {
      this.busy = false; this.lastSync = Date.now();
      if (this.again) { this.again = false; this.schedule(1000); }
    }
  }

  /** При запуске, по кнопке, после изменений в списке плагинов и раз в 10 минут. */
  private async syncPlugins(manual: boolean) {
    const p = this.plugins;
    if (!p || (!manual && Date.now() - this.pluginsAt < 600_000 && this.host.signature() === this.pluginsSig)) return;
    this.show('S3: плагины…');
    try {
      const notes = await p.sync();
      if (notes.length) new Notice(notes.join('\n'), 10000);
    } catch (e) {
      console.error('Simple S3 Sync: плагины', e);
      if (manual) new Notice('Плагины: ' + msg(e), 10000);
    }
    this.pluginsAt = Date.now(); this.pluginsSig = this.host.signature();
  }

  private show(text: string, tip = '') { this.bar?.setText(text); if (this.bar) this.bar.title = tip; }

  async openHistory() {
    if (!this.engine) { new Notice('Синк выключен или не настроен'); return; }
    const engine = this.engine, items = await engine.history();
    if (!items.length) { new Notice('История пуста'); return; }
    new HistoryModal(this.app, items, h => {
      engine.restore(h).then(p => new Notice('Восстановлено: ' + p), e => new Notice(msg(e)));
    }).open();
  }
}

class Tab extends PluginSettingTab {
  private p: SimpleS3Sync;
  constructor(app: App, p: SimpleS3Sync) { super(app, p); this.p = p; }

  private dirty = false;
  hide() { if (this.dirty) { this.dirty = false; this.p.connect(); } super.hide(); }

  private text(name: string, key: 'endpoint' | 'region' | 'bucket' | 'accessKey' | 'secretKey' | 'prefix' | 'deviceName', desc = '', secret = false) {
    new Setting(this.containerEl).setName(name).setDesc(desc).addText(t => {
      if (secret) t.inputEl.type = 'password';
      t.setValue(this.p.cfg[key]).onChange(async v => { this.p.cfg[key] = v.trim(); this.dirty = true; await this.p.save(false); });
    });
  }

  display() {
    const { containerEl: el, p } = this;
    el.empty();
    new Setting(el).setName('Синхронизация включена').addToggle(t => t.setValue(p.cfg.enabled).onChange(async v => { p.cfg.enabled = v; this.dirty = false; await p.save(); }));

    new Setting(el).setName('Подключение').setHeading();
    const old = `${this.app.vault.configDir}/plugins/remotely-save/data.json`;
    const legacy = el.createDiv();
    this.app.vault.adapter.exists(old).then(yes => {
      if (!yes || p.configured()) return;
      new Setting(legacy).setName('Взять ключи из Remotely Save').setDesc('Адрес, регион и ключи. Бакет укажи новый, не тот, что у Remotely Save')
        .addButton(b => b.setButtonText('Взять').setCta().onClick(async () => {
          try {
            Object.assign(p.cfg, readRemotelySave(await this.app.vault.adapter.read(old)));
            this.dirty = true; await p.save(false); this.display();
            new Notice('Готово, осталось указать бакет');
          } catch (e) { new Notice(msg(e)); }
        }));
    });
    this.text('Endpoint', 'endpoint', 'Например, https://s3.example.com');
    this.text('Регион', 'region');
    this.text('Бакет', 'bucket');
    this.text('Access Key', 'accessKey', '', true);
    this.text('Secret Key', 'secretKey', '', true);
    this.text('Папка в бакете', 'prefix', 'Можно оставить пустым');
    new Setting(el).setName('Бакет в пути').setDesc('Нужно для MinIO и большинства своих серверов').addToggle(t => t.setValue(p.cfg.pathStyle).onChange(async v => { p.cfg.pathStyle = v; this.dirty = true; await p.save(false); }));
    new Setting(el).setName('Проверить').addButton(b => b.setButtonText('Проверить подключение').onClick(async () => {
      b.setDisabled(true);
      try {
        const s3 = p.s3(), key = p.prefix() + '.s3sync/test-' + Date.now(), body = new TextEncoder().encode('тест + % й').buffer as ArrayBuffer;
        await s3.put(key, body);
        const back = await s3.get(key), listed = (await s3.list(key)).length;
        await s3.del(key);
        if (back?.byteLength !== body.byteLength || listed !== 1) throw new Error('сервер вернул не то, что записали');
        new Notice('Всё работает: запись, чтение, список и удаление');
      } catch (e) { new Notice(msg(e), 10000); } finally { b.setDisabled(false); }
    }));
    new Setting(el).setName('Перенести на другое устройство').setDesc('В скопированной строке есть ключи доступа, не отправляй её никому')
      .addButton(b => b.setButtonText('Скопировать').onClick(async () => {
        const json = JSON.stringify(Object.fromEntries(SHARED.map(k => [k, p.cfg[k]])));
        await navigator.clipboard.writeText('s3sync:' + btoa(String.fromCharCode(...new TextEncoder().encode(json))));
        new Notice('Настройки скопированы');
      }))
      .addText(t => t.setPlaceholder('Вставить сюда').onChange(async v => {
        if (!v.trim().startsWith('s3sync:')) return;
        try {
          const got = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(v.trim().slice(7)), c => c.charCodeAt(0))));
          for (const k of SHARED) if (typeof got[k] === typeof DEFAULTS[k]) (p.cfg as any)[k] = got[k];
          this.dirty = true; await p.save(false); this.display();
          new Notice('Настройки вставлены');
        } catch { new Notice('Не удалось разобрать строку'); }
      }));

    new Setting(el).setName('Поведение').setHeading();
    this.text('Имя устройства', 'deviceName');
    new Setting(el).setName('Проверять сервер каждые, секунд').addText(t => t.setValue(String(p.cfg.pollSec)).onChange(async v => { const n = Number(v); if (n >= 5 && n <= 3600) { p.cfg.pollSec = n; await p.save(false); } }));
    new Setting(el).setName('Читаемая копия').setDesc('Держать в папке notes/ обычные файлы, чтобы их было видно в бакете и в бэкапах').addToggle(t => t.setValue(p.cfg.mirror).onChange(async v => { p.cfg.mirror = v; this.dirty = true; await p.save(false); }));

    new Setting(el).setName('Общие плагины').setDesc('Плагины, включённые на одном устройстве, сами ставятся вместе с настройками на остальные, где включён этот пункт. Их код и настройки (в том числе ключи, если они там есть) лежат в бакете, поэтому доступ к нему должен быть только у тебя.').addToggle(t => t.setValue(p.cfg.plugins).onChange(async v => { p.cfg.plugins = v; this.dirty = false; await p.save(); }));

    const engine = p.engine;
    if (!engine) return;
    const keep = new Setting(el).setName('Хранить удалённое и прошлые версии, дней').setDesc('Общая настройка для всех устройств. 0: не хранить');
    // Скобки обязательны: у Setting есть свой then(), и промис, получивший Setting, разворачивает его бесконечно.
    engine.info().then(i => {
      keep.addText(t => t.setValue(String(i.cfg.keep)).onChange(v => {
        const n = Number(v);
        if (v.trim() && Number.isInteger(n) && n >= 0 && n <= 3650) engine.setKeep(n).then(() => p.schedule(2000));
      }));
    });
    new Setting(el).setName('Сверить всё с сервером').setDesc('Проверить читаемую копию целиком и убрать ненужное').addButton(b => b.setButtonText('Сверить').onClick(async () => {
      b.setDisabled(true);
      try { await engine.rebuild(); new Notice('Готово'); } catch (e) { new Notice(msg(e)); } finally { b.setDisabled(false); }
    }));

    new Setting(el).setName('Устройства').setHeading();
    const box = el.createDiv();
    engine.devices().then(list => {
      for (const d of list) {
        const s = new Setting(box).setName(d.name + (d.me ? ' (это)' : '')).setDesc('Последнее изменение: ' + new Date(d.modified).toLocaleString('ru-RU'));
        if (!d.me) s.addButton(b => b.setButtonText('Убрать').onClick(async () => {
          if (!await askYes(this.app, 'Убрать устройство?', `Уберём «${d.name}» из списка. Заметки не пострадают. Если устройство снова выйдет в сеть, оно вернётся в список.`, 'Убрать')) return;
          try { await engine.forget(d.id); this.display(); } catch (e) { new Notice(msg(e)); }
        }));
      }
    }, e => box.setText(msg(e)));
  }
}
