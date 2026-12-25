import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { Device, MemS3, MemStore, clock, dec, settle } from './sim.ts';
import { DAY } from '../src/core.ts';

const mk = (n: number) => { const s3 = new MemS3(); return { s3, d: Array.from({ length: n }, (_, i) => new Device('dev' + i, s3)) }; };
const same = (ds: Device[]) => { for (const d of ds) assert.deepEqual(d.view(), ds[0].view(), d.name); };

test('создание, правка, удаление и перенос доходят до всех', async () => {
  const { d } = mk(5);
  d[0].fs.put('a.md', '1'); d[0].fs.put('dir/б.md', '2'); await settle(d);
  same(d); assert.deepEqual(d[4].view(), { 'a.md': '1', 'dir/б.md': '2' });
  d[3].fs.files.delete('a.md'); d[2].fs.put('dir/б.md', '3'); await settle(d);
  same(d); assert.deepEqual(d[0].view(), { 'dir/б.md': '3' });
  const w = d[1].fs.writes;
  await d[4].fs.rename('dir/б.md', 'new/б.md'); await settle(d);
  same(d); assert.deepEqual(d[1].view(), { 'new/б.md': '3' });
  assert.equal(d[1].fs.writes, w, 'перенос обходится без скачивания');
});

test('устройство, пролежавшее год, не возвращает удалённое и перенесённое', async () => {
  const { d } = mk(3);
  for (let i = 0; i < 10; i++) d[0].fs.put(`n${i}.md`, 'x' + i);
  await settle(d);
  for (let i = 0; i < 3; i++) d[0].fs.files.delete(`n${i}.md`);
  await d[0].fs.rename('n5.md', 'bin/n5.md');
  await settle([d[0], d[1]]); clock.t += 365 * DAY; await settle([d[0], d[1]]);
  d[2].restart(); d[2].fs.put('fresh.md', 'new'); await settle(d);
  same(d); assert.equal(Object.keys(d[0].view()).length, 8); assert.ok(d[0].view()['bin/n5.md']);
});

test('сбитые даты файлов ни на что не влияют', async () => {
  const { d } = mk(2);
  d[0].fs.put('a.md', '1'); d[0].fs.put('b.md', '2'); await settle(d);
  for (const f of d[1].fs.files.values()) f.mtime += 12345;
  d[0].fs.files.delete('a.md'); await d[0].sync(); await settle([d[1], d[0]]);
  same(d); assert.deepEqual(d[0].view(), { 'b.md': '2' });
});

test('потеря состояния: старьё уходит в корзину, а не на сервер', async () => {
  const { d } = mk(2);
  for (const n of ['a', 'b', 'c', 'e']) d[0].fs.put(n + '.md', n); await settle(d);
  d[0].fs.files.delete('a.md'); await d[0].fs.rename('b.md', 'bin/b.md'); d[0].fs.put('c.md', 'c2'); await d[0].sync();
  d[1].store = new MemStore(); d[1].restart(); await settle([d[1], d[0]]);
  same(d); assert.deepEqual(d[0].view(), { 'bin/b.md': 'b', 'c.md': 'c2', 'e.md': 'e' });
  assert.equal(d[1].joins.length, 0, 'вопросов не задаём, всё и так известно');
});

test('подключение «как на сервере» убирает лишнее в корзину', async () => {
  const { d } = mk(2);
  d[0].fs.put('a.md', '1'); await d[0].sync();
  d[1].joinAs = 'server'; d[1].fs.put('junk.md', 'junk'); d[1].fs.put('a.md', 'other'); await settle(d);
  same(d); assert.deepEqual(d[1].view(), { 'a.md': '1' });
  assert.deepEqual(d[1].fs.trashed.sort(), ['junk', 'other']);
  assert.deepEqual(d[1].joins[0].onlyLocal, ['junk.md']); assert.deepEqual(d[1].joins[0].differ, ['a.md']);
});

test('отказ при подключении ничего не меняет', async () => {
  const { d, s3 } = mk(1); d[0].joinAs = null; d[0].fs.put('a.md', '1');
  assert.equal((await d[0].sync()).status, 'paused'); assert.equal(s3.objs.size, 0);
});

test('одновременная правка: обе версии живы, копия одна', async () => {
  const { d } = mk(4);
  d[0].fs.put('n.md', '0'); await settle(d);
  d[0].fs.put('n.md', 'A'); d[1].fs.put('n.md', 'B');
  await Promise.all(d.map(x => x.sync())); await Promise.all(d.map(x => x.sync())); await settle(d);
  same(d); assert.deepEqual(Object.values(d[0].view()).sort(), ['A', 'B']); assert.equal(d[0].view()['n.md'], 'B');
  assert.match(Object.keys(d[0].view())[0], /конфликт/);
});

test('правка побеждает одновременное удаление', async () => {
  const { d } = mk(2);
  d[0].fs.put('n.md', '0'); await settle(d);
  d[0].fs.files.delete('n.md'); d[1].fs.put('n.md', 'edit'); await settle(d);
  same(d); assert.deepEqual(d[0].view(), { 'n.md': 'edit' });
});

test('пустая заметка не создаёт конфликт', async () => {
  const { d } = mk(2);
  d[0].fs.put('Untitled.md', 'text'); d[1].fs.put('Untitled.md', ''); await settle(d);
  same(d); assert.deepEqual(d[0].view(), { 'Untitled.md': 'text' });
});

test('массовое удаление спрашивает, «вернуть» восстанавливает', async () => {
  const { d } = mk(2);
  for (let i = 0; i < 30; i++) d[0].fs.put(`n${i}.md`, 'x' + i); await settle(d);
  const full = d[1].view();
  d[0].fs.files.clear(); d[0].mass = null;
  assert.equal((await d[0].sync()).status, 'paused'); await d[1].sync(); assert.deepEqual(d[1].view(), full);
  d[0].mass = 'restore'; await settle(d); assert.deepEqual(d[0].view(), full); assert.deepEqual(d[1].view(), full);
});

test('неполный список файлов от системы не считается удалением', async () => {
  const { d } = mk(2);
  d[0].fs.put('a.md', '1'); d[0].fs.put('b.md', '2'); await settle(d);
  d[1].fs.hide.add('a.md'); await settle(d); d[1].fs.hide.clear(); await settle(d);
  same(d); assert.equal(Object.keys(d[0].view()).length, 2);
});

test('файл с несохранёнными правками не перезаписывается', async () => {
  const { d } = mk(2);
  d[0].fs.put('a.md', '1'); await settle(d);
  d[1].fs.open.add('a.md'); d[0].fs.put('a.md', '2'); await settle(d); assert.equal(d[1].view()['a.md'], '1');
  d[1].fs.open.clear(); await settle(d); same(d); assert.equal(d[1].view()['a.md'], '2');
});

test('регистр имён и запрещённые символы на Windows', async () => {
  const { d } = mk(2); d[1].fs.caseInsensitive = true;
  d[0].fs.put('foo.md', '1'); d[0].fs.put('what?.md', 'q'); await settle(d);
  assert.deepEqual(d[1].view(), { 'foo.md': '1' });
  await d[0].fs.rename('foo.md', 'Foo.md'); await settle(d);
  assert.deepEqual(d[1].view(), { 'Foo.md': '1' });
  await d[1].fs.rename('Foo.md', 'FOO.md'); await settle(d);
  assert.deepEqual(d[0].view(), { 'FOO.md': '1', 'what?.md': 'q' });
});

test('разная запись «й» (NFD/NFC) — один файл', async () => {
  const { d } = mk(2);
  const nfd = 'Мой.md'.normalize('NFD'); d[1].fs.put(nfd, '1'); await d[1].sync(); await d[0].sync();
  assert.deepEqual(d[0].view(), { ['Мой.md'.normalize('NFC')]: '1' });
  d[0].fs.put('Мой.md'.normalize('NFC'), '2'); await settle(d); assert.deepEqual(d[1].view(), { [nfd]: '2' });
});

test('очищенный бакет не удаляет заметки, а заполняется заново', async () => {
  const { d, s3 } = mk(2);
  d[0].fs.put('a.md', '1'); d[0].fs.put('b.md', '2'); await settle(d);
  s3.objs.clear(); await settle(d); same(d); assert.equal(Object.keys(d[0].view()).length, 2);
  const e = new Device('new', s3); await e.sync(); assert.deepEqual(e.view(), d[0].view());
});

test('копия состояния на другом устройстве получает свой номер', async () => {
  const { d, s3 } = mk(2);
  d[0].fs.put('a.md', '1'); await settle(d);
  const c = new Device('clone', s3); c.store.data = structuredClone(d[0].store.data); c.fs.files = structuredClone(d[0].fs.files); c.restart();
  d[0].fs.put('x.md', 'X'); c.fs.put('y.md', 'Y'); await d[0].sync(); await c.sync(); await settle([...d, c]);
  same([...d, c]); assert.deepEqual(d[1].view(), { 'a.md': '1', 'x.md': 'X', 'y.md': 'Y' });
});

test('история: восстановление, срок хранения и уборка', async () => {
  const { d, s3 } = mk(2);
  d[0].fs.put('a.md', 'old'); d[0].fs.put('b.md', 'b'); await settle(d);
  d[0].fs.files.delete('a.md'); await settle(d); clock.t += 3 * DAY; await settle(d);
  const h = await d[1].engine.history(); assert.equal(h.length, 1); assert.equal(h[0].p, 'a.md');
  assert.equal(await d[1].engine.restore(h[0]), 'a.md'); await settle(d); assert.equal(d[0].view()['a.md'], 'old');
  d[0].fs.files.delete('a.md'); await settle(d); await d[0].engine.setKeep(0); await settle(d);
  clock.t += 3 * DAY; await settle(d);
  assert.equal([...s3.objs.keys()].filter(k => k.includes('/blobs/')).length, 1); assert.equal((await d[1].engine.history()).length, 0);
});

test('читаемая копия совпадает с заметками', async () => {
  const { d, s3 } = mk(3);
  d[0].fs.put('a/б.md', '1'); d[1].fs.put('c.md', '2'); await settle(d); d[2].fs.files.delete('c.md'); d[1].fs.put('a/б.md', '3'); await settle(d);
  assert.deepEqual([...s3.objs].filter(([k]) => k.startsWith('p/notes/')).map(([k, o]) => [k, dec(o.body)]), [['p/notes/a/б.md', '3']]);
});

test('без изменений: один запрос за проход; индекс не растёт от удалений', async () => {
  const { d, s3 } = mk(2);
  for (let i = 0; i < 450; i++) d[0].fs.put(`Папка/Заметка номер ${i}.md`, 'text' + i); await settle(d);
  await d[0].engine.setKeep(0); await settle(d); const idx = () => [...s3.objs].filter(([k]) => k.includes('/dev/')).map(([, o]) => o.body.byteLength);
  const before = Math.max(...idx());
  const ops = s3.ops; await d[0].sync(); assert.equal(s3.ops - ops, 1);
  for (let r = 0; r < 50; r++) { for (let i = 0; i < 20; i++) d[0].fs.put(`tmp${r}-${i}.md`, `t${r}-${i}`); await d[0].sync(); for (let i = 0; i < 20; i++) d[0].fs.files.delete(`tmp${r}-${i}.md`); await d[0].sync(); }
  await settle(d); const after = Math.max(...idx());
  console.log(`индекс на 450 заметок: ${before} байт, после 1000 созданных и удалённых: ${after} байт`);
  assert.ok(after < before * 1.1); same(d); void gzipSync;
});

const move = (d: Device, a: string, b: string) => { const f = d.fs.files.get(a)!; d.fs.files.delete(a); d.fs.files.set(b, f); };

test('перенос во время отправки, сбой и возврат на место не теряют заметку', async () => {
  const { d, s3 } = mk(2);
  d[0].fs.put('z.md', 'z'); await settle(d);
  d[0].fs.put('a.md', 'new');
  const sl = s3.list.bind(s3), fl = d[0].fs.list.bind(d[0].fs);
  // Файл уезжает, когда его уже нашли, но ещё не отправили, и сразу после этого проход обрывается.
  s3.list = async p => { const r = await sl(p); move(d[0], 'a.md', 'b.md'); d[0].fs.list = async () => { throw new Error('обрыв'); }; return r; };
  await assert.rejects(d[0].sync(), /обрыв/);
  s3.list = sl; d[0].fs.list = fl; move(d[0], 'b.md', 'a.md');
  await settle(d); same(d); assert.deepEqual(d[1].view(), { 'a.md': 'new', 'z.md': 'z' });
});

test('одинаковый перенос на двух устройствах и возврат на одном не теряют заметку', async () => {
  const { d } = mk(2);
  d[0].fs.put('a.md', 'text'); await settle(d);
  move(d[0], 'a.md', 'b.md'); move(d[1], 'a.md', 'b.md');
  const fl = d[1].fs.list.bind(d[1].fs);
  // Вернули ровно между чтением списка и проверкой пропавших файлов; до сервера проход не дошёл.
  d[1].fs.list = async () => { const r = await fl(); move(d[1], 'b.md', 'a.md'); const read = d[1].fs.read.bind(d[1].fs); d[1].fs.read = async p => read(p === 'b.md' ? 'a.md' : p); d[1].fs.list = fl; return r; };
  await d[0].sync(); await settle([d[1], d[0]]); same(d);
  assert.deepEqual(Object.values(d[0].view()), ['text']);
});
