import { type App, FuzzySuggestModal, Modal, Setting } from 'obsidian';
import type { Hist } from './core.ts';
import type { JoinInfo } from './engine.ts';

/** Окно с вопросом. Закрыли без ответа — значит null, и движок ничего не делает. */
function ask<T>(app: App, title: string, body: (el: HTMLElement) => void, buttons: { text: string; value: T; cta?: boolean; danger?: boolean }[]): Promise<T | null> {
  return new Promise(done => {
    let answer: T | null = null;
    const m = new Modal(app);
    m.titleEl.setText(title);
    body(m.contentEl);
    const row = new Setting(m.contentEl);
    for (const b of buttons) row.addButton(x => {
      x.setButtonText(b.text).onClick(() => { answer = b.value; m.close(); });
      if (b.cta) x.setCta();
      if (b.danger) x.setWarning();
    });
    row.addButton(x => x.setButtonText('Отмена').onClick(() => m.close()));
    m.onClose = () => { m.contentEl.empty(); done(answer); };
    m.open();
  });
}

function fileList(el: HTMLElement, title: string, paths: string[]) {
  if (!paths.length) return;
  const d = el.createEl('details');
  d.createEl('summary', { text: `${title}: ${paths.length}` });
  const ul = d.createEl('ul');
  for (const p of paths.slice(0, 300)) ul.createEl('li', { text: p });
  if (paths.length > 300) ul.createEl('li', { text: `…и ещё ${paths.length - 300}` });
}

export function askJoin(app: App, i: JoinInfo): Promise<'server' | 'merge' | null> {
  if (!i.remote) return ask(app, 'Первое подключение', el => {
    el.createEl('p', { text: `На сервере пусто. Залить туда заметки с этого устройства (${i.local})? Начинать лучше с устройства, где порядок.` });
  }, [{ text: 'Залить', value: 'merge', cta: true }]);
  return ask(app, 'Подключение устройства', el => {
    el.createEl('p', { text: `На сервере файлов: ${i.remote}, здесь: ${i.local}.` });
    fileList(el, 'Есть только здесь', i.onlyLocal);
    fileList(el, 'Отличаются от сервера', i.differ);
    el.createEl('p', { text: '«Как на сервере»: всё из этих списков уйдёт в папку .trash внутри хранилища. «Объединить»: всё отсюда зальётся на сервер, для отличающихся останутся обе версии.' });
  }, [{ text: 'Как на сервере', value: 'server', cta: true }, { text: 'Объединить', value: 'merge' }]);
}

export function askMassDelete(app: App, where: 'local' | 'remote', paths: string[]): Promise<'delete' | 'restore' | null> {
  return ask(app, 'Удаляется много файлов', el => {
    el.createEl('p', { text: where === 'local'
      ? 'На этом устройстве пропали файлы. Удалить их и на остальных?'
      : 'На другом устройстве удалили много файлов. Удалить их и здесь (в .trash)?' });
    fileList(el, 'Файлы', paths);
  }, [{ text: 'Удалить', value: 'delete', danger: true }, { text: 'Вернуть файлы', value: 'restore', cta: true }]);
}

export function askPluginRemoved(app: App, name: string): Promise<'all' | 'here' | null> {
  return ask(app, 'Плагин удалён', el => {
    el.createEl('p', { text: `Ты удалил на этом устройстве плагин «${name}». Убрать его и на остальных? Там он выключится, а его настройки останутся.` });
  }, [{ text: 'Только здесь', value: 'here', cta: true }, { text: 'На всех', value: 'all', danger: true }]);
}

export function askYes(app: App, title: string, text: string, yes: string): Promise<true | null> {
  return ask(app, title, el => { el.createEl('p', { text }); }, [{ text: yes, value: true as const, danger: true }]);
}

export class HistoryModal extends FuzzySuggestModal<Hist> {
  private items: Hist[]; private pick: (h: Hist) => void;
  constructor(app: App, items: Hist[], pick: (h: Hist) => void) {
    super(app); this.items = items; this.pick = pick;
    this.setPlaceholder('Какую версию вернуть?');
  }
  getItems() { return this.items; }
  getItemText(h: Hist) { return `${h.p} — ${h.k === 'd' ? 'удалён' : 'прошлая версия'}, ${new Date(h.t).toLocaleString('ru-RU')}`; }
  onChooseItem(h: Hist) { this.pick(h); }
}
