import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editRatio, cleanOcrText, extractComposition, extractNutrition, looksLikeText } from '../public/ocr.js';

test('editRatio: одинаковые, пустые, разные, регистр и пробелы не считаются', () => {
  assert.equal(editRatio('Молоко, сахар', 'молоко,  сахар'), 0);
  assert.equal(editRatio('', ''), 0);
  assert.equal(editRatio('', 'абв'), 1);
  assert.equal(editRatio('сахар', 'сахаp'), 0.2); // одна замена из пяти (латинская p)
  assert.ok(editRatio('молоко, сахар, соль', 'молоко, соль') > 0.2);
  assert.equal(editRatio('Ёж', 'еж'), 0);
});

test('cleanOcrText: переносы слов, мусорные символы, пробелы перед знаками', () => {
  assert.equal(cleanOcrText('Состав: мо-\nлоко , сахар |\nсоль'), 'Состав: молоко, сахар соль');
  assert.equal(cleanOcrText('  а   б \n\n в '), 'а б в');
});

test('extractComposition берёт блок состава между маркерами', () => {
  const raw = 'Йогурт клубничный 2,5%\nСостав: молоко, клубника, сахар, закваска.\nПищевая ценность на 100 г: белки 3 г\nСрок годности 14 суток';
  assert.equal(extractComposition(raw), 'молоко, клубника, сахар, закваска.');
  assert.equal(extractComposition('Ингредиенты: мука пшеничная, вода, соль. Хранить при температуре до +25'), 'мука пшеничная, вода, соль.');
});

test('extractComposition без маркера возвращает весь очищенный текст', () => {
  assert.equal(extractComposition('молоко,\nсахар'), 'молоко, сахар');
});

test('extractComposition: слишком короткий блок после маркера не берём', () => {
  assert.equal(extractComposition('Состав: ?'), 'Состав: ?');
});

test('looksLikeText', () => {
  assert.equal(looksLikeText('молоко, сахар'), true);
  assert.equal(looksLikeText('12 34 .. |'), false);
});

test('extractComposition не теряет предупреждения об аллергенах после срока годности', () => {
  const raw = 'Состав: вода, соль.\nСрок годности 12 мес.\nСодержит молоко и пшеницу. Может содержать следы сои.';
  assert.equal(extractComposition(raw), 'вода, соль. Содержит молоко и пшеницу. Может содержать следы сои.');
  assert.equal(extractComposition('Состав: вода, соль. Срок годности 12 мес Содержит молоко'), 'вода, соль. Содержит молоко');
});

test('extractComposition: фразы про граммы и калории не считаются аллергенами; дубль не добавляется', () => {
  assert.equal(extractComposition('Состав: молоко, сахар.\nПищевая ценность: содержит 12 г сахара.'), 'молоко, сахар.');
  assert.equal(extractComposition('Состав: вода. Может содержать следы сои. Срок годности 5 дней'), 'вода. Может содержать следы сои.');
});

test('extractComposition: «Состав продукта», порядок блоков (ценность до состава)', () => {
  assert.equal(extractComposition('СОСТАВ ПРОДУКТА: мука, вода.'), 'мука, вода.');
  assert.equal(extractComposition('Пищевая ценность на 100 г: белки 3 г\nСостав: вода, сахар, соль.\nХранить при +25'), 'вода, сахар, соль.');
});

import { estimateSkew, flatField } from '../public/ocr.js';

// Синтетическая «этикетка»: строки из коротких чёрточек на белом фоне, повёрнутые на известный угол.
function lines(deg, { w = 480, h = 360, invert = false, noise = 0 } = {}) {
  const gray = new Uint8Array(w * h).fill(invert ? 20 : 235);
  const t = (deg * Math.PI) / 180, sin = Math.sin(t), cos = Math.cos(t);
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let row = -5; row <= 5; row++) {
    for (let x = -200; x < 200; x += 9) {
      if (rnd() < 0.2) continue; // пробелы между словами
      for (let dx = 0; dx < 6; dx++) for (let dy = 0; dy < 5; dy++) {
        const u = x + dx, v = row * 26 + dy;
        const px = Math.round(w / 2 + u * cos - v * sin), py = Math.round(h / 2 + u * sin + v * cos);
        if (px >= 0 && px < w && py >= 0 && py < h) gray[py * w + px] = invert ? 235 : 20;
      }
    }
  }
  for (let i = 0; i < noise * w * h; i++) gray[Math.floor(rnd() * w * h)] = rnd() < 0.5 ? 0 : 255;
  return { gray, w, h };
}

test('estimateSkew находит наклон строк (±1.5°) и сообщает, что выигрыш есть', () => {
  for (const deg of [6, 15, -20, 28, -35]) {
    const { gray, w, h } = lines(deg);
    const r = estimateSkew(gray, w, h);
    assert.ok(Math.abs(r.angle - deg) <= 1.5, `угол ${deg}: получили ${r.angle}`);
    assert.ok(r.gain > 1.15, `выигрыш для ${deg}: ${r.gain}`);
  }
});

test('estimateSkew: ровный текст даёт ~0°, светлый текст на тёмном — тоже', () => {
  for (const opts of [{}, { invert: true }, { noise: 0.01 }]) {
    const { gray, w, h } = lines(0, opts);
    const r = estimateSkew(gray, w, h);
    assert.ok(Math.abs(r.angle) <= 1.5, `получили ${r.angle}`);
  }
});

test('estimateSkew: фото «боком» (90°) определяется как ±90°', () => {
  const { gray, w, h } = lines(90, { w: 400, h: 400 });
  const r = estimateSkew(gray, w, h);
  assert.ok(Math.abs(Math.abs(r.angle) - 90) <= 1.5, `получили ${r.angle}`);
});

test('estimateSkew: пустое или однотонное изображение не даёт ложного поворота', () => {
  const r = estimateSkew(new Uint8Array(200 * 200).fill(200), 200, 200);
  assert.deepEqual(r, { angle: 0, gain: 1 });
});

test('estimateSkew устойчив к тени: градиент яркости не ломает поиск угла', () => {
  const { gray, w, h } = lines(15);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = Math.max(0, gray[y * w + x] - Math.round((x / w) * 170));
  const r = estimateSkew(gray, w, h);
  assert.ok(Math.abs(r.angle - 15) <= 1.5, `получили ${r.angle}`);
});

test('estimateSkew: края этикетки (вертикальные линии) не перебивают наклонный текст', () => {
  const { gray, w, h } = lines(14);
  // рамка этикетки: две вертикальные линии вдоль краёв, как у страницы на фоне
  for (let y = 0; y < h; y++) for (const x of [40, 41, 42, w - 43, w - 42, w - 41]) gray[y * w + x] = 20;
  const r = estimateSkew(gray, w, h);
  assert.ok(Math.abs(r.angle - 14) <= 1.5, `получили ${r.angle}`);
});

test('flatField выравнивает тень: контраст текста у тёмного края восстанавливается', () => {
  const { gray, w, h } = lines(0);
  const shaded = Uint8Array.from(gray, (v, i) => Math.round(v * (1 - 0.7 * ((i % w) / w)))); // затемнение до 70% к правому краю
  const contrast = (img, x0, x1) => { // средний фон минус средний «текст» в полосе столбцов
    let bgSum = 0, bgN = 0, inkSum = 0, inkN = 0;
    for (let y = 0; y < h; y++) for (let x = x0; x < x1; x++) { const v = img[y * w + x], orig = gray[y * w + x]; if (orig > 128) { bgSum += v; bgN++; } else { inkSum += v; inkN++; } }
    return bgSum / bgN - inkSum / inkN;
  };
  const before = contrast(shaded, w - 60, w), after = contrast(flatField(shaded, w, h), w - 60, w);
  assert.ok(after > before * 2.2, `контраст у тёмного края: было ${before.toFixed(0)}, стало ${after.toFixed(0)}`);
});

test('flatField не портит чистое изображение: текст остаётся тёмным, фон — светлым, контраст не падает', () => {
  const { gray, w, h } = lines(0);
  const out = flatField(gray, w, h);
  let flips = 0, inkB = 0, inkA = 0, inkN = 0, bgB = 0, bgA = 0, bgN = 0;
  for (let i = 0; i < gray.length; i++) {
    if ((gray[i] > 128) !== (out[i] > 128)) flips++;
    if (gray[i] > 128) { bgB += gray[i]; bgA += out[i]; bgN++; } else { inkB += gray[i]; inkA += out[i]; inkN++; }
  }
  assert.equal(flips, 0, 'пиксели не должны менять сторону порога');
  assert.ok(bgA / bgN - inkA / inkN >= bgB / bgN - inkB / inkN, 'контраст не должен уменьшиться');
});

// Реальный случай: снимок бутылки Coca-Cola на телефон, текст распознан с ошибками (уверенность 39%).
const COLA = 'Напиток безалкогольный сильногазированный Coca-Cola Classic. Состав: вода, сахар, краситель сахарный колор IV (Е150d), ' +
  'регулятор кислотности ортофосфорная кислота, натуральные ароматизаторы, кофеин. ' +
  'Энергетичедул Не: и пищевая Ченно сть на 104 Мл.: 42 ккал/176 кДж; углеводы - 10,6 г, влом & миле сахара -- 10,6 г белки - 0,0 г, жиры = 0,0г ноутрий = 00г';

test('extractNutrition: таблица пищевой ценности с мусором (реальный случай Cola)', () => {
  assert.deepEqual(extractNutrition(COLA), { kcal: 42, protein: 0, fat: 0, carbs: 10.6, sugars: 10.6, count: 5 });
});

test('extractComposition: таблица пищевой ценности не попадает в состав (ложный «сахар №5» из «в том числе сахара»)', () => {
  assert.equal(extractComposition(COLA), 'вода, сахар, краситель сахарный колор IV (Е150d), регулятор кислотности ортофосфорная кислота, натуральные ароматизаторы, кофеин.');
});

test('extractComposition: нет слова «Состав», но таблица стоит после текста — отрезаем её', () => {
  assert.equal(extractComposition('вода, сахар, соль, консервант Е202. Энергетическая ценность на 100 г: 42 ккал'), 'вода, сахар, соль, консервант Е202.');
});

test('extractComposition: «растительные жиры» и «белки» внутри состава не принимаются за таблицу', () => {
  assert.equal(extractComposition('Состав: молоко, растительные жиры, молочные белки, соль.'), 'молоко, растительные жиры, молочные белки, соль.');
});

test('extractNutrition: аккуратная таблица, запятая и точка, кДж без ккал', () => {
  assert.deepEqual(extractNutrition('Пищевая ценность на 100 г: белки 3,5 г, жиры 2.5 г, углеводы 14,6 г, в том числе сахара 12 г. Энергетическая ценность 95 ккал'),
    { kcal: 95, protein: 3.5, fat: 2.5, carbs: 14.6, sugars: 12, count: 5 });
  assert.equal(extractNutrition('Энергетическая ценность: 1674 кДж, белки 7 г').kcal, 400);
});

test('extractNutrition: значения, не проходящие проверку, отбрасываются', () => {
  const r = extractNutrition('Пищевая ценность: белки 60 г, жиры 30 г, углеводы 30 г, 90 ккал');
  assert.deepEqual([r.protein, r.fat, r.carbs, r.kcal], [null, null, null, 90]); // сумма БЖУ > 100 — не верим
  assert.equal(extractNutrition('Углеводы 10 г, из них сахара 20 г').sugars, null); // сахара больше углеводов
  assert.equal(extractNutrition('Энергетическая ценность 5000 ккал').kcal, null);
});

test('extractNutrition: без таблицы ничего не придумывает; «жиры» в составе не считаются', () => {
  assert.equal(extractNutrition('Состав: молоко, растительные жиры, сахар 5%.').count, 0);
  assert.equal(extractNutrition('').count, 0);
});
