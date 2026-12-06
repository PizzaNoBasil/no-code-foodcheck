// Словарный анализатор состава. Работает на сервере; единственный источник правды для результата.
//
// Синтаксис терминов:
//   'сахар'   — основа слова + до 3 букв окончания (сахара, сахаром, сахарный)
//   '!лук'    — только точное слово
//   'a b c'   — фраза: слова подряд через пробел или дефис, каждое с окончанием
// Совпадение ищется по нормализованному тексту (нижний регистр, ё→е, Е-202 → e202).

export const RULES = {
  sugar: {
    label: 'Добавленный сахар',
    hint: 'Сахар, сиропы, декстроза, патока',
    terms: [
      'сахар', 'сахароза', 'сироп', 'глюкоза', 'фруктоза', 'декстроза', 'мальтоза', 'мальтодекстрин',
      'патока', 'инвертный сахар', 'тростниковый сахар', 'сахар-сырец', 'сахарная пудра',
      'карамельный сироп', 'карамель', 'солодовый экстракт', 'экстракт солода', 'сироп агавы',
      'кленовый сироп', 'глюкоза-фруктоза сироп', 'фруктоза-глюкоза сироп', 'глюкоза сироп',
      'медовый', '!мед', '!меда', '!медом', '!меду', '!меде',
    ],
    exclude: ['сахарин', 'сахарозаменитель', 'сахарный колор', 'колор сахарный'], // «краситель сахарный колор» — карамельный краситель E150, не добавленный сахар
  },
  milk: {
    label: 'Молочные ингредиенты',
    hint: 'Молоко, сливки, сыворотка, сыр, творог',
    terms: [
      'молоко', 'молочный', '!сливки', '!сливок', '!сливками', 'сливочный', 'сыворотка', 'казеин',
      'лактоза', 'творог', '!сыр', '!сыра', '!сыры', '!сыром', '!сыров', 'кефир', 'йогурт',
      'сметана', 'простокваша', 'ряженка', 'пахта', 'топленый масло', 'масло топленый',
    ],
    exclude: ['молочный кислота'],
  },
  preservatives: {
    label: 'Консерванты',
    hint: 'Сорбаты, бензоаты, нитриты, сульфиты и их E-коды',
    terms: [
      'консервант', 'сорбат', 'бензоат', 'сорбиновый кислота', 'бензойный кислота', 'нитрит',
      'нитрат', 'сульфит', 'пиросульфит', 'метабисульфит', 'пропионат', 'диоксид серы',
      'нитритный соль', 'соль нитритный',
    ],
    // E-коды: 200–203, 210–219, 220–228, 230–232, 234–235, 239, 242, 249–252, 280–285
    codes: [[200, 203], [210, 219], [220, 228], [230, 232], [234, 235], [239, 239], [242, 242], [249, 252], [280, 285]],
  },
  sweeteners: {
    label: 'Подсластители',
    hint: 'Аспартам, сукралоза, сорбит, ксилит, стевия',
    terms: [
      'аспартам', 'ацесульфам', 'сукралоза', 'сахарин', 'цикламат', 'стевия', 'сорбит', 'ксилит',
      'мальтит', 'эритрит', 'изомальт', 'сахарозаменитель', 'подсластитель',
    ],
    codes: [[420, 421], [950, 955], [959, 960], [965, 968]],
  },
  wheat: {
    label: 'Пшеница',
    hint: 'Пшеничная мука и производные',
    terms: ['пшеница', 'пшеничный', 'манная крупа', 'булгур', 'кускус', 'спельта', 'полба', 'семолина'],
  },
  gluten: {
    label: 'Глютен',
    hint: 'Пшеница, рожь, ячмень, солод, глютен',
    terms: [
      'глютен', 'клейковина', 'пшеница', 'пшеничный', 'ржаной', '!рожь', '!ржи', 'ячмень',
      'ячменный', 'солод', 'солодовый', 'булгур', 'кускус', 'спельта', 'манная крупа',
    ],
  },
  caffeine: {
    label: 'Кофеин и какао',
    hint: 'Кофе, чай, гуарана, какао, шоколад',
    terms: [
      'кофеин', '!кофе', '!кофейный', '!чай', '!чая', '!чаем', '!чаю', '!чае', 'гуарана', '!мате', 'какао',
      'шоколад',
    ],
  },
  spicy: {
    label: 'Острое и раздражающее',
    hint: 'Перец, горчица, хрен, чеснок, лук, уксус',
    terms: [
      '!перец', '!перца', '!перцы', '!перцем', '!перцев', 'горчица', 'хрен', '!чили', 'чеснок',
      '!лук', '!лука', '!луком', '!луку', 'уксус', 'карри', 'васаби', 'аджика',
    ],
  },
};

// Наборы «в один клик» — это примеры списков, которые пользователь может изменить. Не медицинская рекомендация.
export const TEMPLATES = [
  { id: 'less-sugar', label: 'Меньше сахара', selected: ['sugar', 'sweeteners'] },
  { id: 'lactose', label: 'Без молочного', selected: ['milk'] },
  { id: 'gluten-free', label: 'Без глютена', selected: ['gluten'] },
  { id: 'sensitive-gut', label: 'Чувствительный ЖКТ (пример)', selected: ['sweeteners', 'preservatives', 'caffeine', 'spicy'] },
];

const ENDINGS = ['ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ая', 'яя', 'ый', 'ий', 'ой', 'ое', 'ее', 'ые', 'ие', 'ом', 'ем', 'ов', 'ей', 'ам', 'ям', 'ах', 'ях', 'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь', 'й'];
const WB_BEFORE = '(?<![\\p{L}\\p{N}])';
const WB_AFTER = '(?![\\p{L}\\p{N}])';

// Латинские буквы, неотличимые от кириллических: их часто подмешивает распознавание («Moлoкo», «caxap»).
const LAT2CYR = { a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', b: 'в', h: 'н' };

function fixHomoglyphs(t) {
  return t.replace(/\p{L}+/gu, (w) => {
    const cyr = /[а-я]/.test(w), lat = /[a-z]/.test(w);
    if (!lat) return w;
    // смешанное слово — переводим латиницу в кириллицу; слово целиком из «двойников» длиной от 4 — тоже
    if (cyr || (w.length >= 4 && [...w].every((ch) => ch in LAT2CYR))) return w.replace(/[a-z]/g, (ch) => LAT2CYR[ch] ?? ch);
    return w;
  });
}

export function normalize(s) {
  let t = String(s).toLowerCase().replace(/ё/g, 'е').replace(/[\u00a0\u2009\u202f]/g, ' ').replace(/[\u2010-\u2015\u2212]/g, '-');
  // Е-202, E 202, е202, Е2О2 (буква О вместо нуля), Е202а → e202 / e202a (только отдельная буква перед 3–4 цифрами)
  t = t.replace(/(^|[^\p{L}\p{N}])[eе]\s*-?\s*([0-9oо]{3,4})([a-zа-я]?)(?![\p{L}\p{N}])/gu, (m, pre, code, suffix) => {
    if ((code.match(/\d/g) || []).length < 2) return m; // «еооо» — это не код
    return pre + 'e' + code.replace(/[oо]/g, '0') + (suffix ? (suffix === 'а' ? 'a' : suffix) : '');
  });
  t = fixHomoglyphs(t);
  return t.replace(/[ \t\r\n]+/g, ' ');
}

function stem(w) {
  for (const e of ENDINGS) if (w.length - e.length >= 3 && w.endsWith(e)) return w.slice(0, -e.length);
  return w;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function termRegex(term) {
  const exact = term.startsWith('!');
  const words = normalize(exact ? term.slice(1) : term).split(/[\s-]+/).filter(Boolean);
  const parts = words.map((w) => {
    if (exact) return esc(w);
    const st = stem(w);
    return esc(st) + '\\p{L}{0,' + (st.length <= 3 ? 2 : 3) + '}';
  });
  return new RegExp(WB_BEFORE + parts.join('[\\s-]+') + WB_AFTER, 'gu');
}

const cache = new Map();
function compile(terms) {
  const k = terms.join('\u0001');
  if (!cache.has(k)) cache.set(k, terms.map(termRegex));
  return cache.get(k);
}

function spansFor(text, terms) {
  const out = [];
  for (const re of compile(terms)) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return out;
}

function codeSpans(text, ranges) {
  const out = [];
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])e(\d{3,4})[a-z]?(?![\p{L}\p{N}])/gu)) {
    const n = Number(m[1]);
    if (ranges.some(([a, b]) => n >= a && n <= b)) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  return out;
}

function dropContained(spans) {
  return spans.filter((s) => !spans.some((o) => o !== s && o.start <= s.start && o.end >= s.end && (o.end - o.start) > (s.end - s.start)));
}

// Диапазоны верхнего уровня (запятая/точка с запятой вне скобок) для номера позиции в составе.
function ingredientRanges(text) {
  const ranges = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if ((c === ',' || c === ';') && depth === 0) {
      if (c === ',' && /\d/.test(text[i - 1] || '') && /\d/.test(text[i + 1] || '')) continue; // десятичная запятая: «12,5%»
      ranges.push([start, i]); start = i + 1;
    }
  }
  ranges.push([start, text.length]);
  return ranges;
}

const TRACE_RE = /(может содержать|могут содержаться|следы|следов|возможн\S* (?:содерж|наличие)|на (?:одном )?оборудовании|на предприятии)/;
// Отрицание: «без сахара», «не содержит сахар», «не содержит сахара, консервантов», «сахар отсутствует», «0% сахара».
// Консервативно: ингредиент считается отсутствующим только в явной формулировке, иначе его лучше показать (ложная тревога
// безопаснее пропущенного ингредиента). Кавычки, скобки и маркеры списка перед формулировкой не мешают.
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';
const NEG_TRIGGER = new RegExp(L + '(?:без|не\\s+содержит(?:ся)?|не\\s+содержат(?:ся)?|не\\s+имеет|не\\s+является\\s+источником|не\\s+добавля\\S*|не\\s+добавлен\\S*)' + R, 'gu');
// слова, после которых отрицание заканчивается: «без сахара, но содержит сахарозаменители»
const NEG_RESET = new RegExp(L + '(?:но|однако|кроме|содержит|содержат|содержатся|может|могут|с|со)' + R, 'u');
const NEG_POSTFIX = new RegExp('^[\\s:()\\-–—]{0,3}(?:полностью\\s+)?(?:отсутствует|отсутствуют|нет' + R + '|не\\s+содержит(?:ся)?|не\\s+содержат(?:ся)?)', 'u');
const ZERO_PREFIX = /(?<![\d.,])0(?:[.,]0+)?\s*(?:%|г(?![\p{L}])|мг(?![\p{L}]))\s*(?:\p{L}+\s+){0,2}$/u;
const SENT_END = /[.!?;\n]/g;

function isNegated(text, start, end) {
  let from = 0;
  for (const m of text.slice(0, start).matchAll(SENT_END)) from = m.index + 1; // начало текущего предложения
  const before = text.slice(from, start);

  if (ZERO_PREFIX.test(before)) return true; // «0% сахара», «0 г сахара»

  let trig = null;
  for (const m of before.matchAll(NEG_TRIGGER)) trig = m; // ближайшая формулировка отрицания слева
  if (trig) {
    const gap = before.slice(trig.index + trig[0].length);
    const words = (gap.match(/[\p{L}\p{N}]+/gu) || []).length;
    const seps = (gap.match(/[,:]|\sи\s|\sили\s/g) || []).length; // элементы перечисления
    const lead = before.slice(0, trig.index);
    const leadWords = (lead.match(/[\p{L}\p{N}]+/gu) || []).length;
    if (!NEG_RESET.test(gap) && !/[()[\]]/.test(gap)) {
      if (seps === 0 && words <= 4) return true; // «без добавления сахара», «не содержит добавленного сахара»
      // «Не содержит сахара, консервантов, красителей»: перечисление допустимо только если формулировка открывает предложение
      if (seps <= 3 && words <= 8 && leadWords <= 1 && !lead.includes(',')) return true;
    }
  }

  return NEG_POSTFIX.test(text.slice(end, end + 40)); // «сахар отсутствует», «сахара нет», «сахар (не содержит)»
}

function isTrace(text, start) {
  const from = Math.max(text.lastIndexOf('.', start), text.lastIndexOf(';', start)) + 1;
  return TRACE_RE.test(text.slice(from, start));
}

/**
 * @param {{composition:string, selected:string[], customTerms?:string[]}} input
 * @returns {{findings:Array, verdict:'ok'|'caution'|'avoid'}}
 */
export function analyze({ composition, selected, customTerms = [] }) {
  let text = normalize(composition);
  text = text.replace(/^\s*(?:состав|ингредиенты)\s*:?/, (m) => ' '.repeat(m.length));
  const ranges = ingredientRanges(text);
  const positionOf = (i) => ranges.findIndex(([a, b]) => i >= a && i < b) + 1 || 1;

  const defs = selected.map((key) => ({ key, ...RULES[key] }));
  if (customTerms.length) defs.push({ key: 'custom', label: 'Свои слова', terms: customTerms });

  const findings = defs.map((rule) => {
    let spans = spansFor(text, rule.terms);
    if (rule.codes) spans = spans.concat(codeSpans(text, rule.codes));
    const excl = rule.exclude ? spansFor(text, rule.exclude) : [];
    spans = dropContained(spans).filter((s) => !excl.some((e) => e.start <= s.start && e.end >= s.end) && !isNegated(text, s.start, s.end));
    const items = [];
    for (const s of spans.sort((a, b) => a.start - b.start)) {
      const trace = isTrace(text, s.start);
      const label = s.text.trim();
      if (!items.some((i) => i.text === label && i.trace === trace)) items.push({ text: label, position: positionOf(s.start), trace });
    }
    return { key: rule.key, label: rule.label, items };
  });

  const present = findings.some((f) => f.items.some((i) => !i.trace));
  const trace = findings.some((f) => f.items.some((i) => i.trace));
  return { findings, verdict: present ? 'avoid' : trace ? 'caution' : 'ok' };
}
