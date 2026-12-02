import { RULES } from './analyzer.js';

// Проверка ввода в браузере. Те же границы продублированы ограничениями в supabase/schema.sql.
export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

const bad = (message, field) => { throw new ValidationError(message, field); };

export const NUTRITION_FIELDS = ['kcal', 'protein', 'fat', 'carbs', 'sugars'];
const LIMITS = { kcal: [0, 1000], protein: [0, 100], fat: [0, 100], carbs: [0, 100], sugars: [0, 100] };

function num(v, field, [min, max], label) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) bad(`${label}: допустимо от ${min} до ${max}.`, field);
  return n;
}

export function cleanSelection(selected, customTerms) {
  if (!Array.isArray(selected)) bad('Некорректный список ограничений.', 'selected');
  const keys = [...new Set(selected)];
  if (keys.some((k) => typeof k !== 'string' || !(k in RULES))) bad('Неизвестное ограничение.', 'selected');
  if (customTerms === undefined || customTerms === null) customTerms = [];
  if (!Array.isArray(customTerms) || customTerms.length > 10) bad('Можно добавить не больше 10 своих слов.', 'custom_terms');
  const terms = [];
  for (const t of customTerms) {
    if (typeof t !== 'string') bad('Некорректное своё слово.', 'custom_terms');
    const w = t.trim().toLowerCase();
    if (!w) continue;
    if (w.length > 40 || w.startsWith('!') || !/\p{L}/u.test(w)) bad('Своё слово: до 40 символов, с буквами, без «!» в начале.', 'custom_terms');
    if (!terms.includes(w)) terms.push(w);
  }
  return { selected: keys, customTerms: terms };
}

export function validateCheckInput(b) {
  if (!b || typeof b !== 'object') bad('Пустой запрос.');
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const composition = typeof b.composition === 'string' ? b.composition.trim() : '';
  if (!name || !composition) bad('Введите название продукта и состав с этикетки.', !name ? 'name' : 'composition');
  if (name.length > 100) bad('Название: не больше 100 символов.', 'name');
  if (composition.length > 4000) bad('Состав: не больше 4000 символов.', 'composition');
  if (!/\p{L}/u.test(composition)) bad('В составе должен быть текст ингредиентов.', 'composition');

  const { selected, customTerms } = cleanSelection(b.selected, b.custom_terms);
  if (!selected.length && !customTerms.length) bad('Выберите хотя бы одно ограничение или добавьте своё слово.', 'selected');

  const src = b.nutrition && typeof b.nutrition === 'object' ? b.nutrition : {};
  const labels = { kcal: 'ккал', protein: 'Белки', fat: 'Жиры', carbs: 'Углеводы', sugars: 'Сахара' };
  const nutrition = {};
  for (const k of NUTRITION_FIELDS) nutrition[k] = num(src[k], k, LIMITS[k], labels[k]);
  const { protein, fat, carbs, sugars } = nutrition;
  if ((protein ?? 0) + (fat ?? 0) + (carbs ?? 0) > 100.5) bad('Белки, жиры и углеводы вместе не могут превышать 100 г на 100 г продукта.', 'protein');
  if (sugars !== null && carbs !== null && sugars > carbs) bad('Сахара не могут превышать общее количество углеводов.', 'sugars');

  const portion = b.portion === undefined || b.portion === '' ? 100 : Number(b.portion);
  if (!Number.isFinite(portion) || portion < 1 || portion > 10000) bad('Введите положительный размер порции от 1 до 10 000 г.', 'portion');

  return { name, composition, selected, customTerms, nutrition, portion, is_test: b.is_test === true };
}

export function validateEmail(email) {
  const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) || e.length > 120) bad('Введите корректный email.', 'email');
  return e;
}

export function validatePassword(p) {
  if (typeof p !== 'string' || p.length < 8 || p.length > 200) bad('Пароль: не короче 8 символов.', 'password');
  return p;
}
