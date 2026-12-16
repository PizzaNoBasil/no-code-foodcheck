// Выгрузка сохранённых проверок в Google Таблицу пользователя (Google Sheets API v4).
// Без зависимостей от DOM: fetch передаётся параметром, поэтому модуль проверяется тестами.
import { RULES } from './analyzer.js';

export const SPREADSHEET_TITLE = 'FoodCheck — мои составы';
export const SHEET_TITLE = 'Составы';
export const HEADER = ['ID проверки', 'Сохранено', 'Продукт', 'Итог', 'Состав', 'Найдено', 'Возможны следы', 'Ограничения', 'ккал / 100 г', 'Белки, г', 'Жиры, г', 'Углеводы, г', 'Сахара, г', 'Порция, г', 'Тип данных'];
const WIDTHS = [110, 130, 220, 140, 380, 260, 160, 220, 90, 80, 80, 90, 80, 90, 110];
const DATE_COL = 1; // дата сохранения не меняется; не сравниваем, чтобы другой часовой пояс не выглядел как изменение
const VERDICTS = { ok: 'Совпадений не найдено', caution: 'Осторожно', avoid: 'Не подходит' };
const API = 'https://sheets.googleapis.com/v4/spreadsheets';

export class SheetsError extends Error {
  constructor(message, { code = 'api', status = 0 } = {}) {
    super(message);
    this.name = 'SheetsError';
    this.code = code;
    this.status = status;
  }
}

const two = (n) => String(n).padStart(2, '0');
function localDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
const num = (v) => (v === null || v === undefined || v === '' ? '' : Number(v));

function found(findings, trace) {
  return (findings || [])
    .map((f) => {
      const items = f.items.filter((i) => Boolean(i.trace) === trace).map((i) => i.text);
      return items.length ? f.label + ': ' + items.join(', ') : '';
    })
    .filter(Boolean)
    .join('; ');
}

/** Проверка данных: запись без ID, названия, состава или итога в таблицу не попадает. */
export const isExportable = (c) => Boolean(c && c.id && String(c.name || '').trim() && String(c.composition || '').trim() && VERDICTS[c.verdict]);

export function toRow(c) {
  const n = c.nutrition || {};
  return [
    String(c.id),
    localDate(c.saved_at),
    c.name,
    VERDICTS[c.verdict],
    c.composition,
    found(c.findings, false),
    found(c.findings, true),
    [...(c.selected || []).map((k) => RULES[k]?.label || k), ...(c.custom_terms || [])].join(', '),
    num(n.kcal), num(n.protein), num(n.fat), num(n.carbs), num(n.sugars),
    num(c.portion),
    c.is_test ? 'Учебные' : 'Фактические',
  ];
}

const same = (a, b) => HEADER.every((_, i) => i === DATE_COL || String(a[i] ?? '') === String(b[i] ?? ''));

/**
 * Что сделать с таблицей, чтобы повтор не создавал дублей. `existing` — все строки листа вместе с заголовком,
 * строка опознаётся по ID проверки в первой колонке (порядок строк пользователь может менять).
 */
export function planSync(existing, rows) {
  const byId = new Map();
  existing.forEach((row, i) => {
    if (i > 0 && row[0] && !byId.has(String(row[0]))) byId.set(String(row[0]), { row, rowNumber: i + 1 });
  });
  const append = [];
  const updates = [];
  let unchanged = 0;
  for (const row of rows) {
    const old = byId.get(row[0]);
    if (!old) append.push(row);
    else if (same(old.row, row)) unchanged++;
    else updates.push({ rowNumber: old.rowNumber, row });
  }
  return { append, updates, unchanged };
}

function apiError(status, body) {
  const msg = body?.error?.message || '';
  const disabled = (body?.error?.details || []).some((d) => d.reason === 'SERVICE_DISABLED') || /has not been used|is disabled/i.test(msg);
  if (status === 401) return new SheetsError('Доступ Google истёк. Нажмите кнопку ещё раз и подтвердите вход.', { code: 'auth', status });
  if (disabled) return new SheetsError('В проекте Google Cloud не включён Google Sheets API.', { code: 'disabled', status });
  if (status === 403) return new SheetsError('Google не дал доступ к таблице. Выберите тот же Google-аккаунт и повторите.', { code: 'forbidden', status });
  if (status === 404) return new SheetsError('Таблица не найдена.', { code: 'missing', status });
  if (status === 429) return new SheetsError('Слишком много запросов к Google. Подождите минуту и повторите.', { code: 'rate', status });
  return new SheetsError(`Google Таблицы ответили ошибкой ${status}${msg ? ': ' + msg : ''}. Повторите попытку.`, { status });
}

function client(token, fetchFn) {
  return async (method, path, body) => {
    let res;
    try {
      res = await fetchFn(API + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new SheetsError('Нет связи с Google. Проверьте интернет и повторите — дублей не появится.', { code: 'network' });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw apiError(res.status, data);
    return data || {};
  };
}

const range = (a1) => encodeURIComponent(`'${SHEET_TITLE}'!${a1}`);
const headerCells = () => HEADER.map((h) => ({ userEnteredValue: { stringValue: h }, userEnteredFormat: { textFormat: { bold: true } } }));

async function createSpreadsheet(call) {
  const r = await call('POST', '', {
    properties: { title: SPREADSHEET_TITLE, locale: 'ru_RU' },
    sheets: [{
      properties: { title: SHEET_TITLE, gridProperties: { frozenRowCount: 1 } },
      data: [{ startRow: 0, startColumn: 0, rowData: [{ values: headerCells() }], columnMetadata: WIDTHS.map((pixelSize) => ({ pixelSize })) }],
    }],
  });
  return r.spreadsheetId;
}

/** Строки листа из уже существующей таблицы; null — таблица удалена или принадлежит другому аккаунту. */
async function readExisting(call, id) {
  let meta;
  try {
    meta = await call('GET', `/${id}?fields=sheets.properties.title`);
  } catch (e) {
    if (e.code === 'missing' || e.code === 'forbidden') return null;
    throw e;
  }
  if (!(meta.sheets || []).some((s) => s.properties.title === SHEET_TITLE)) {
    await call('POST', `/${id}:batchUpdate`, { requests: [{ addSheet: { properties: { title: SHEET_TITLE, gridProperties: { frozenRowCount: 1 } } } }] });
  }
  return (await call('GET', `/${id}/values/${range('A:O')}?valueRenderOption=UNFORMATTED_VALUE`)).values || [];
}

export const spreadsheetUrl = (id) => `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit`;

/**
 * Шаги: проверить записи → найти или создать таблицу → прочитать, что в ней уже есть → дописать новое и обновить изменённое.
 * onSpreadsheet вызывается сразу после создания таблицы: если дальше что-то упадёт, повтор возьмёт ту же таблицу.
 */
export async function exportChecks({ checks, token, spreadsheetId = null, onSpreadsheet = () => {}, fetchFn = (...a) => fetch(...a) }) {
  const valid = checks.filter(isExportable);
  if (!valid.length) throw new SheetsError('Нет сохранённых проверок для выгрузки.', { code: 'empty' });
  const rows = [...valid].sort((a, b) => String(a.saved_at).localeCompare(String(b.saved_at))).map(toRow);
  const call = client(token, fetchFn);

  let id = spreadsheetId;
  let existing = id ? await readExisting(call, id) : null;
  const created = existing === null;
  if (created) {
    id = await createSpreadsheet(call);
    onSpreadsheet(id);
    existing = [HEADER];
  }
  if (!existing.length) {
    await call('PUT', `/${id}/values/${range('A1')}?valueInputOption=RAW`, { values: [HEADER] });
    existing = [HEADER];
  }
  if (HEADER.some((h, i) => existing[0][i] !== h)) {
    throw new SheetsError(`Заголовки листа «${SHEET_TITLE}» изменены. Верните их или переименуйте лист — тогда будет создан новый.`, { code: 'header' });
  }

  const plan = planSync(existing, rows);
  // RAW: значения записываются как текст и числа, строка вида «=ФОРМУЛА()» в составе не выполнится.
  if (plan.updates.length) {
    await call('POST', `/${id}/values:batchUpdate`, {
      valueInputOption: 'RAW',
      data: plan.updates.map((u) => ({ range: `'${SHEET_TITLE}'!A${u.rowNumber}`, values: [u.row] })),
    });
  }
  if (plan.append.length) {
    await call('POST', `/${id}/values/${range('A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: plan.append });
  }

  return {
    spreadsheetId: id,
    url: spreadsheetUrl(id),
    created,
    total: rows.length,
    added: plan.append.length,
    updated: plan.updates.length,
    unchanged: plan.unchanged,
    skipped: checks.length - valid.length,
  };
}
