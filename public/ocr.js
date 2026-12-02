// Распознавание текста с фото этикетки прямо в браузере (Tesseract.js). Фото никуда не отправляется:
// из сети загружаются только библиотека и языковые данные (кэшируются браузером).
//
// Чистые функции (editRatio, cleanOcrText, extractComposition) не зависят от браузера и покрыты тестами.

const TESSERACT_VERSION = '5.1.1';
const CDN = 'https://cdn.jsdelivr.net/npm';
const SCRIPT_URL = `${CDN}/tesseract.js@${TESSERACT_VERSION}/dist/tesseract.min.js`;
const SCRIPT_SRI = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';
const WORKER_URL = `${CDN}/tesseract.js@${TESSERACT_VERSION}/dist/worker.min.js`;
const CORE_URL = `${CDN}/tesseract.js-core@${TESSERACT_VERSION}`;
const LANG_URL = `${CDN}/@tesseract.js-data/rus/4.0.0_best_int`;
const LANGS = 'rus';

export class OcrError extends Error {}

/* ───────────── Чистые функции ───────────── */

const squash = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

/** Доля символов, изменённых при правке: расстояние Левенштейна / длина более длинной строки (0..1). */
export function editRatio(original, edited) {
  const a = squash(original), b = squash(edited);
  if (!a && !b) return 0;
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.min(1, prev[b.length] / Math.max(a.length, b.length));
}

/** Склеивает переносы, убирает мусорные символы OCR, схлопывает пробелы. */
export function cleanOcrText(raw) {
  return String(raw)
    .replace(/(\p{L})[-­]\s*\n\s*(\p{L})/gu, '$1$2') // перенос слова: «консер-\nвант» → «консервант»
    .replace(/[\r\n]+/g, ' ')
    .replace(/[|_~`^<>{}\\]/g, ' ')
    .replace(/[“”«»„]/g, '"')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const START_RE = /(?:^|[^\p{L}])(?:состав(?:\s+продукта)?|ингредиенты|ingredients)\s*[:\-–—]?\s*/iu;
// Где заканчивается состав и начинается «хвост» этикетки. Маркеры нестрогие: распознавание часто портит заголовок
// таблицы («Энергетичедул Не: и пищевая Ченно сть на 100 мл»), поэтому ловим и обрывки слов, и сами строки с цифрами.
const STOP_RE = /(?:пищевая\s+ценность|энергетич\S*|ценност\S*|ченно|средняя\s+пищевая|ккал|кдж|срок\s+годности|годен\s+до|условия\s+хранения|хранить\s+(?:при|в)|изготовитель|произведено|производитель|масса\s+нетто|нетто\b|штрих-?код|информация\s+о\s+товаре|на\s+100\s*(?:г|мл)|(?:белки?|жиры?|углеводы?)\s*[-–—=:]?\s*\d)/iu;
// Предупреждения об аллергенах нередко стоят после срока годности — их нельзя терять вместе с остальным «хвостом» этикетки.
const ALLERGEN_RE = /(?:может\s+содержать|могут\s+содержаться|аллергены?\b|содержит(?!\s*\d))[^.!?]*[.!?]?/giu;
const NUTRITION_RE = /\d+(?:[.,]\d+)?\s*(?:г|мг|ккал|кдж|%)/iu;

/** Из всего распознанного текста этикетки берёт блок состава (после «Состав:» до таблицы пищевой ценности / срока годности) и добавляет фразы об аллергенах из любого места. */
export function extractComposition(text) {
  const t = cleanOcrText(text);
  const m = START_RE.exec(t);
  let block = t;
  if (m) {
    const after = t.slice(m.index + m[0].length);
    const stop = STOP_RE.exec(after);
    const cut = (stop ? after.slice(0, stop.index) : after).trim().replace(/[\s,;:]+$/u, '');
    if (cut.length >= 8) block = cut;
  } else {
    // Слова «Состав» нет (или оно распознано плохо): если таблица пищевой ценности идёт после текста — отрезаем её.
    const stop = STOP_RE.exec(t);
    if (stop && stop.index >= 15) block = t.slice(0, stop.index).trim().replace(/[\s,;:]+$/u, '');
  }
  if (block === t) return t;
  const extras = [];
  for (const a of t.matchAll(ALLERGEN_RE)) {
    const s = a[0].trim();
    if (s.length < 10 || NUTRITION_RE.test(s)) continue;
    if (squash(block).includes(squash(s)) || extras.some((e) => squash(e).includes(squash(s)))) continue;
    extras.push(s);
  }
  return [block, ...extras].join(' ');
}

const toNum = (s) => Number(String(s).replace(',', '.'));
const VALUE = '(\\d{1,4}(?:[.,]\\d{1,2})?)';
const NUTRITION_START_RE = /энергетич|ценност|ченно|ккал|кдж|на\s+100\s*(?:г|мл)|(?:белки?|жиры?|углеводы?)\s*[-–—=:]?\s*\d/iu;

/**
 * Достаёт КБЖУ (на 100 г / 100 мл) из распознанного текста этикетки. Работает по таблице пищевой ценности,
 * терпимо к мусору вокруг: «углеводы - 10,6 г», «жиры = 0,0г», «сахара -- 10,6 г», «42 ккал/176 кДж».
 * Значения, которые не проходят проверку здравого смысла (как в форме ввода), отбрасываются.
 * @returns {{kcal:number|null, protein:number|null, fat:number|null, carbs:number|null, sugars:number|null, count:number}}
 */
export function extractNutrition(text) {
  const t = cleanOcrText(text).toLowerCase().replace(/ё/g, 'е');
  const start = t.search(NUTRITION_START_RE);
  const seg = start >= 0 ? t.slice(start) : '';
  const find = (re) => { const m = re.exec(seg); return m ? toNum(m[1]) : null; };
  const gap = '[^\\d\\n]{0,8}';
  let kcal = find(new RegExp(VALUE + '\\s*ккал', 'u'));
  if (kcal === null) { const kj = find(new RegExp(VALUE + '\\s*кдж', 'u')); if (kj !== null) kcal = Math.round(kj / 4.184); }
  const n = {
    kcal,
    protein: find(new RegExp('бел(?:ки|ок|ка)' + gap + VALUE, 'u')),
    fat: find(new RegExp('жир(?:ы|ов|а)?' + gap + VALUE, 'u')),
    carbs: find(new RegExp('углевод\\S{0,3}' + gap + VALUE, 'u')),
    sugars: find(new RegExp('сахар\\S{0,3}' + gap + VALUE, 'u')),
  };
  // проверка здравого смысла — те же границы, что в форме и в БД
  if (n.kcal !== null && (n.kcal < 0 || n.kcal > 1000)) n.kcal = null;
  for (const k of ['protein', 'fat', 'carbs', 'sugars']) if (n[k] !== null && (n[k] < 0 || n[k] > 100)) n[k] = null;
  if ((n.protein ?? 0) + (n.fat ?? 0) + (n.carbs ?? 0) > 100.5) { n.protein = n.fat = n.carbs = null; }
  if (n.sugars !== null && n.carbs !== null && n.sugars > n.carbs) n.sugars = null;
  return { ...n, count: Object.values(n).filter((v) => v !== null).length };
}

/** true, если в тексте достаточно букв, чтобы считать распознавание осмысленным. */
export const looksLikeText = (s) => (String(s).match(/\p{L}/gu) || []).length >= 8;

/**
 * Оценка наклона строк текста по профилю проекции (чистая функция, работает с серым изображением).
 * Возвращает угол строк в градусах по часовой стрелке (-90…90) и «выигрыш» — во сколько раз резкость
 * проекции на найденный угол выше, чем на нулевой. Строки текста дают резкие пики именно вдоль своего направления.
 * @param {Uint8Array|number[]} gray яркость пикселей, по строкам
 */
export function estimateSkew(gray, w, h) {
  // «Чернила» — пиксели, заметно отличающиеся от средней яркости своей области (устойчиво к тени и неравномерному свету).
  const tile = Math.max(8, Math.round(Math.min(w, h) / 10));
  const tw = Math.ceil(w / tile), th = Math.ceil(h / tile);
  const tsum = new Float64Array(tw * th), tcnt = new Float64Array(tw * th);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const t = Math.floor(y / tile) * tw + Math.floor(x / tile); tsum[t] += gray[y * w + x]; tcnt[t]++; }
  const xs = [], ys = [];
  const stride = Math.max(1, Math.floor(gray.length / 60000)); // не больше ~60 тыс. точек
  for (let i = 0; i < gray.length; i += stride) {
    const x = i % w, y = Math.floor(i / w), t = Math.floor(y / tile) * tw + Math.floor(x / tile);
    if (Math.abs(gray[i] - tsum[t] / tcnt[t]) > 40) { xs.push(x - w / 2); ys.push(y - h / 2); }
  }
  if (xs.length < 200) return { angle: 0, gain: 1 };
  const diag = Math.ceil(Math.hypot(w, h));
  const score = (deg) => {
    const t = (deg * Math.PI) / 180, sin = Math.sin(t), cos = Math.cos(t);
    const bins = new Float64Array(diag + 2);
    for (let i = 0; i < xs.length; i++) bins[Math.round(-xs[i] * sin + ys[i] * cos + diag / 2)]++;
    let sq = 0;
    for (let i = 0; i < bins.length; i++) sq += bins[i] * bins[i];
    return sq;
  };
  const base = score(0);
  // Лучший угол — отдельно среди «почти ровных» (|угол| ≤ 45°) и «боковых». Фото «боком» встречаются реже наклонных,
  // поэтому боковой угол выбираем, только если он заметно (в 1,5 раза) резче: иначе его могут дать края этикетки.
  let near = { deg: 0, sc: base }, far = { deg: 90, sc: 0 };
  for (let d = -90; d < 90; d += 1) {
    const sc = score(d);
    if (Math.abs(d) <= 45) { if (sc > near.sc) near = { deg: d, sc }; } else if (sc > far.sc) far = { deg: d, sc };
  }
  let best = far.sc > near.sc * 1.5 ? far : near;
  for (let d = best.deg - 1; d <= best.deg + 1; d += 0.25) { const sc = score(d); if (sc > best.sc) best = { deg: d, sc }; }
  return { angle: best.deg, gain: base ? best.sc / base : 1 };
}

/**
 * Выравнивание освещённости: оценивает яркость «бумаги» в каждой области (максимум в блоке, сглаженный) и делит на неё.
 * Убирает тени и градиенты, из-за которых текст у тёмного края теряет контраст. Чистая функция над серым изображением.
 */
export function flatField(gray, w, h, block = 32) {
  const bw = Math.ceil(w / block), bh = Math.ceil(h / block);
  const mx = new Float32Array(bw * bh);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = Math.floor(y / block) * bw + Math.floor(x / block);
    if (gray[y * w + x] > mx[b]) mx[b] = gray[y * w + x];
  }
  const bg = new Float32Array(bw * bh); // максимум по соседним блокам 3×3: плотный жирный текст не должен «затемнять» фон
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let m = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = bx + dx, y = by + dy;
      if (x >= 0 && y >= 0 && x < bw && y < bh) m = Math.max(m, mx[y * bw + x]);
    }
    bg[by * bw + bx] = m;
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(bh - 1, Math.max(0, (y + 0.5) / block - 0.5)), y0 = Math.floor(fy), y1 = Math.min(bh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(bw - 1, Math.max(0, (x + 0.5) / block - 0.5)), x0 = Math.floor(fx), x1 = Math.min(bw - 1, x0 + 1), tx = fx - x0;
      const top = bg[y0 * bw + x0] * (1 - tx) + bg[y0 * bw + x1] * tx;
      const bot = bg[y1 * bw + x0] * (1 - tx) + bg[y1 * bw + x1] * tx;
      const b = top * (1 - ty) + bot * ty;
      const g = gray[y * w + x];
      out[y * w + x] = b >= 60 ? Math.min(255, Math.round((g * 255) / b)) : g; // совсем тёмные области не усиливаем
    }
  }
  return out;
}

/* ───────────── Браузерная часть ───────────── */

let loading = null;
function loadLib() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = SCRIPT_URL;
      s.integrity = SCRIPT_SRI;
      s.crossOrigin = 'anonymous';
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new OcrError('Библиотека распознавания не загрузилась.')));
      s.onerror = () => { loading = null; reject(new OcrError('Не удалось загрузить распознавание (нужен интернет).')); };
      document.head.append(s);
    });
  }
  return loading;
}

/** Уменьшает большие фото и увеличивает мелкие: Tesseract лучше всего читает текст высотой 25–40 px. */
async function prepare(file, cap = 2200) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new OcrError('Не удалось открыть изображение. Попробуйте другое фото.'); }
  const longest = Math.max(bmp.width, bmp.height);
  const target = longest > cap ? cap : longest < 1400 ? Math.min(1800, longest * 2) : longest;
  const k = target / longest;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bmp.width * k));
  canvas.height = Math.max(1, Math.round(bmp.height * k));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  try { // выравниваем освещённость; при сбое (например, нехватка памяти) работаем с исходным изображением
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = img.data, n = canvas.width * canvas.height;
    const gray = new Uint8Array(n);
    for (let i = 0; i < n; i++) gray[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8;
    const flat = flatField(gray, canvas.width, canvas.height);
    for (let i = 0; i < n; i++) { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = flat[i]; px[i * 4 + 3] = 255; }
    ctx.putImageData(img, 0, 0);
  } catch { /* без выравнивания */ }
  canvas.orig = longest; // размер исходного снимка: нужен, чтобы решить, есть ли смысл читать в более высоком разрешении
  return canvas;
}

/** PNG из канваса, повернутый на deg градусов по часовой стрелке (любой угол; холст расширяется, белый фон). */
function toBlob(canvas, deg) {
  let out = canvas;
  if (deg) {
    const rad = (deg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
    out = document.createElement('canvas');
    out.width = Math.round(canvas.width * cos + canvas.height * sin);
    out.height = Math.round(canvas.width * sin + canvas.height * cos);
    const c = out.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, out.width, out.height);
    c.translate(out.width / 2, out.height / 2);
    c.rotate(rad);
    c.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  }
  return new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new OcrError('Не удалось подготовить изображение.'))), 'image/png'));
}

function skewOf(canvas) {
  const k = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
  const small = document.createElement('canvas');
  small.width = Math.max(8, Math.round(canvas.width * k));
  small.height = Math.max(8, Math.round(canvas.height * k));
  const c = small.getContext('2d', { willReadFrequently: true });
  c.drawImage(canvas, 0, 0, small.width, small.height);
  const px = c.getImageData(0, 0, small.width, small.height).data;
  const gray = new Uint8Array(small.width * small.height);
  for (let i = 0; i < gray.length; i++) gray[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8;
  return estimateSkew(gray, small.width, small.height);
}

let current = null; // активный воркер: новый запуск отменяет предыдущий

export function cancelOcr() {
  if (current) { current.cancelled = true; current.worker?.terminate().catch(() => {}); current = null; }
}

/**
 * @param {File} file
 * @param {(p:{stage:string, percent:number})=>void} onProgress
 * @returns {Promise<{text:string, fullText:string, ms:number, confidence:number}>}
 */
export async function recognize(file, onProgress = () => {}) {
  cancelOcr();
  const job = { cancelled: false, worker: null };
  current = job;
  const t0 = performance.now();
  const check = () => { if (job.cancelled) throw new OcrError('cancelled'); };
  try {
    onProgress({ stage: 'Готовим изображение…', percent: 0 });
    const canvas = await prepare(file);
    check();
    onProgress({ stage: 'Загружаем распознавание…', percent: 2 });
    const T = await loadLib();
    check();
    let phase = { from: 30, span: 70 };
    job.worker = await T.createWorker(LANGS, 1, {
      workerPath: WORKER_URL,
      corePath: CORE_URL,
      langPath: LANG_URL,
      logger: (m) => {
        if (job.cancelled) return;
        if (/loading|initializing/.test(m.status)) onProgress({ stage: 'Загружаем языковые данные (один раз)…', percent: Math.round(2 + m.progress * 28) });
        else if (m.status === 'recognizing text') onProgress({ stage: phase.label || 'Распознаём текст…', percent: Math.round(phase.from + m.progress * phase.span) });
      },
    });
    check();
    await job.worker.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' }); // 6 = единый блок текста

    // Наклон/поворот строк оцениваем математически (миллисекунды), затем распознаём один раз на выровненном изображении.
    // Если результат неуверенный — пробуем исходный угол и «вверх ногами» (всего не больше трёх проходов).
    const { angle, gain } = skewOf(canvas);
    const fix = gain >= 1.15 && Math.abs(angle) >= 1.5 ? -angle : 0;
    let best = null;
    const attempt = async (cv, deg) => {
      const { data } = await job.worker.recognize(await toBlob(cv, deg));
      check();
      const text = extractComposition(data.text);
      const ok = looksLikeText(text);
      const score = ok ? data.confidence : data.confidence / 4;
      if (!best || score > best.score) best = { score, data, text, angle: deg };
      return ok && data.confidence >= 60;
    };
    const flip = (d) => (d > 0 ? d - 180 : d + 180); // тот же поворот «вверх ногами»
    const queue = fix ? [fix, flip(fix), 0] : [0, 180]; // ±90° неотличимы по строкам, поэтому пробуем оба направления
    for (let i = 0; i < queue.length; i++) {
      phase = { from: 30 + i * 18, span: 18, label: i ? 'Пробуем другой поворот…' : (queue[0] ? 'Выравниваем и распознаём…' : undefined) };
      if (await attempt(canvas, queue[i])) break;
    }
    // Мелкий текст на большом снимке (этикетка занимает малую часть кадра): при неуверенном результате
    // читаем ещё раз в более высоком разрешении, не теряя уже найденный поворот.
    if (best.score < 60 && canvas.orig > 2400) {
      phase = { from: 70, span: 28, label: 'Читаем мелкий текст в высоком разрешении…' };
      onProgress({ stage: phase.label, percent: 70 });
      const big = await prepare(file, Math.min(canvas.orig, 3600));
      check();
      await attempt(big, best.angle);
    }
    await job.worker.terminate();
    return { text: best.text, fullText: cleanOcrText(best.data.text), nutrition: extractNutrition(best.data.text), ms: performance.now() - t0, confidence: best.data.confidence, rotated: best.angle };
  } catch (e) {
    try { await job.worker?.terminate(); } catch { /* уже остановлен */ }
    if (e instanceof OcrError) throw e;
    throw new OcrError('Не удалось распознать текст: ' + (e?.message || e));
  } finally {
    if (current === job) current = null;
  }
}
