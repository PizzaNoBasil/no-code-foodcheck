import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEADER, SHEET_TITLE, exportChecks, toRow } from '../public/sheets.js';
import { fakeGoogle } from './fake-sheets.mjs';

const check = (id, over = {}) => ({
  id, name: 'Йогурт ' + id, composition: 'Молоко, сахар', verdict: 'avoid', saved_at: `2026-12-16T10:0${id}:00Z`,
  selected: ['sugar', 'milk'], custom_terms: ['лук'], portion: 150, is_test: false,
  nutrition: { kcal: 95, protein: 3.5, fat: null, carbs: 14.6, sugars: 12 },
  findings: [{ key: 'sugar', label: 'Добавленный сахар', items: [{ text: 'сахар', position: 2, trace: false }] },
    { key: 'milk', label: 'Молочное', items: [{ text: 'молоко', position: 1, trace: true }] }],
  ...over,
});
const run = (g, checks, extra = {}) => exportChecks({ checks, token: 't', fetchFn: g.fetch, ...extra });

test('первая выгрузка создаёт таблицу с заголовком и строками', async () => {
  const g = fakeGoogle();
  let remembered;
  const r = await run(g, [check(2), check(1)], { onSpreadsheet: (id) => (remembered = id) });
  assert.deepEqual([r.created, r.added, r.updated, r.unchanged], [true, 2, 0, 0]);
  assert.equal(remembered, r.spreadsheetId);
  const rows = g.rows(r.spreadsheetId);
  assert.deepEqual(rows[0], HEADER);
  assert.deepEqual(rows.slice(1).map((x) => x[0]), ['1', '2']); // по дате сохранения
  assert.equal(rows[1][3], 'Не подходит');
  assert.equal(rows[1][5], 'Добавленный сахар: сахар');
  assert.equal(rows[1][6], 'Молочное: молоко');
  assert.equal(rows[1][10], ''); // неизвестные жиры — пустая ячейка, а не 0
});

test('повтор того же действия не создаёт дублей', async () => {
  const g = fakeGoogle();
  const first = await run(g, [check(1), check(2)]);
  const second = await run(g, [check(1), check(2)], { spreadsheetId: first.spreadsheetId });
  assert.deepEqual([second.created, second.added, second.updated, second.unchanged], [false, 0, 0, 2]);
  assert.equal(g.rows(first.spreadsheetId).length, 3);
  assert.equal(g.writes(), 2); // создание + одно дописывание; повтор ничего не пишет
});

test('изменённая проверка обновляет свою строку, новая дописывается', async () => {
  const g = fakeGoogle();
  const { spreadsheetId } = await run(g, [check(1), check(2)]);
  const r = await run(g, [check(1, { name: 'Кефир' }), check(2), check(3)], { spreadsheetId });
  assert.deepEqual([r.added, r.updated, r.unchanged], [1, 1, 1]);
  const rows = g.rows(spreadsheetId);
  assert.equal(rows.length, 4);
  assert.equal(rows[1][2], 'Кефир');
});

test('ошибка на записи: повтор берёт ту же таблицу и дописывает строки один раз', async () => {
  const g = fakeGoogle();
  g.failNext(':append', 500);
  let spreadsheetId;
  await assert.rejects(run(g, [check(1)], { onSpreadsheet: (id) => (spreadsheetId = id) }), /ошибкой 500/);
  const r = await run(g, [check(1)], { spreadsheetId });
  assert.deepEqual([r.created, r.added], [false, 1]);
  assert.equal(g.count(), 1);
  assert.equal(g.rows(spreadsheetId).length, 2);
});

test('ответ потерян после записи: повтор не дублирует строку', async () => {
  const g = fakeGoogle();
  g.failNext(':append', 'lost');
  let spreadsheetId;
  await assert.rejects(run(g, [check(1)], { onSpreadsheet: (id) => (spreadsheetId = id) }), /Нет связи/);
  const r = await run(g, [check(1)], { spreadsheetId });
  assert.deepEqual([r.added, r.unchanged], [0, 1]);
  assert.equal(g.rows(spreadsheetId).length, 2);
});

test('истёкший доступ — понятная ошибка с кодом auth', async () => {
  const g = fakeGoogle();
  g.failNext('spreadsheets', 401);
  await assert.rejects(run(g, [check(1)]), (e) => e.code === 'auth' && /истёк/.test(e.message));
});

test('таблица удалена или чужая — создаётся новая', async () => {
  const g = fakeGoogle();
  const r = await run(g, [check(1)], { spreadsheetId: 'no-such-spreadsheet' });
  assert.equal(r.created, true);
  assert.notEqual(r.spreadsheetId, 'no-such-spreadsheet');
});

test('изменённые заголовки — ничего не пишем; переименованный лист — создаём заново', async () => {
  const g = fakeGoogle();
  const { spreadsheetId } = await run(g, [check(1)]);
  g.rows(spreadsheetId)[0][2] = 'Название';
  await assert.rejects(run(g, [check(1), check(2)], { spreadsheetId }), /Заголовки/);
  assert.equal(g.rows(spreadsheetId).length, 2);
  g.rename(spreadsheetId, SHEET_TITLE, 'Архив');
  const r = await run(g, [check(1), check(2)], { spreadsheetId });
  assert.equal(r.added, 2);
  assert.deepEqual(g.rows(spreadsheetId)[0], HEADER);
});

test('неполные записи не выгружаются, пустой список — ошибка', async () => {
  const g = fakeGoogle();
  const r = await run(g, [check(1), check(2, { composition: ' ' })]);
  assert.deepEqual([r.added, r.skipped], [1, 1]);
  await assert.rejects(run(g, []), /Нет сохранённых/);
});

test('состав, похожий на формулу, записывается как текст (RAW)', async () => {
  const g = fakeGoogle();
  const r = await run(g, [check(1, { composition: '=IMPORTXML("http://example.test")' })]);
  assert.equal(g.rows(r.spreadsheetId)[1][4], '=IMPORTXML("http://example.test")');
  assert.ok(g.urls().filter((u) => /values/.test(u) && !/valueRenderOption/.test(u)).every((u) => /valueInputOption=RAW|batchUpdate/.test(u)));
  assert.match(toRow(check(1))[7], /, лук$/);
});
