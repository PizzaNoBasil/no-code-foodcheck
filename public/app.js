import { TELEGRAM_BOT_USERNAME } from './config.js';
import * as api from './api.js';
import { GOOGLE_CLIENT_ID } from './config.js';
import { exportChecks, spreadsheetUrl } from './sheets.js';
import { loadGoogle, getToken, forgetToken } from './google-auth.js';
import { RULES, TEMPLATES, analyze } from './analyzer.js';
import { validateCheckInput, ValidationError } from './validate.js';
import { recognize, cancelOcr, editRatio, looksLikeText } from './ocr.js';

const $ = (id) => document.getElementById(id);

const telegramName = TELEGRAM_BOT_USERNAME.trim().replace(/^@/, '');
if (/^[a-z][a-z0-9_]{1,28}bot$/i.test(telegramName)) {
  const link = $('telegramNav');
  link.href = 'https://t.me/' + telegramName;
  link.removeAttribute('aria-disabled');
  $('telegramLabel').textContent = 'Открыть Telegram-бота';
}

const NUM = ['kcal', 'protein', 'fat', 'carbs', 'sugars'];
const NUM_NAMES = { kcal: 'ккал', protein: 'Белки, г', fat: 'Жиры, г', carbs: 'Углеводы, г', sugars: 'из них сахара, г' };
const tgDialog = $('tgLinkDialog');
const tgStatus = $('tgStatus');
let tgEpoch=0;
function resetTg(){
  tgEpoch++;
  $('tgOpen').removeAttribute('href');
  $('tgOpen').hidden=true;
  $('tgIssue').hidden=true;
  $('tgRevoke').hidden=true;
  tgStatus.textContent='';
}
tgDialog.onclose=resetTg;
async function tgManage(action) {
  resetTg();
  const epoch=tgEpoch;
  tgStatus.textContent='Проверяем подключение…';
  try {
    const value=await api.telegramLink(action);
    if(epoch!==tgEpoch||!tgDialog.open)return;
    const linked=value==='linked', invite=/^[a-f0-9]{64}$/.test(value);
    tgStatus.textContent=linked?'Telegram подключён. В боте нажмите «Мои продукты».':
      invite?'Откройте бота и нажмите «Запустить». Ссылка действует 5 минут. Не пересылайте её.':
      action==='unlink'?'Доступ отключён. Ранее добавленные блюда останутся в дневнике.':
      'Бот сможет читать последние 15 сохранённых фактических проверок и ваши ограничения. Добавление еды в дневник нужно подтверждать в боте.';
    $('tgIssue').hidden=linked||invite;
    $('tgRevoke').hidden=!linked&&!invite;
    $('tgRevoke').textContent=invite?'Отменить ссылку':'Отключить Telegram';
    $('tgOpen').hidden=!linked&&!invite;
    if(linked||invite)$('tgOpen').href=$('telegramNav').href+(invite?'?start='+value:'');
  }catch{
    if(epoch!==tgEpoch)return;
    tgStatus.textContent='Привязка недоступна. Проверьте подключение и настройку Supabase. Можно открыть бот отдельно.';
    $('tgOpen').href=$('telegramNav').href;
    $('tgOpen').hidden=false;
  }
}
$('telegramNav').onclick=e=>{
  if(!$('telegramNav').hasAttribute('href'))return;
  e.preventDefault();
  tgDialog.showModal();
  tgManage('status');
};
$('tgIssue').onclick=()=>tgManage('create');
$('tgRevoke').onclick=()=>tgManage('unlink');
$('tgClose').onclick=()=>tgDialog.close();

const VERDICT = {
  avoid: { cls: 'bad', title: 'Не подходит под выбранные ограничения', text: 'В составе найдены ингредиенты, которые вы хотели исключить.' },
  caution: { cls: 'warn', title: 'Осторожно: возможны следы', text: 'Прямых совпадений нет, но производитель указывает возможные следы.' },
  ok: { cls: 'good', title: 'Совпадений по словарю не найдено', text: 'Это не гарантия: словарь неполный. Сверьтесь с оригинальной этикеткой.' },
};
const EXAMPLES = {
  yogurt: { name: 'Йогурт клубничный', composition: 'Молоко, клубника, глюкозный сироп, сухое молоко, закваска.', kcal: 95, protein: 3.5, fat: 2.5, carbs: 14.6, sugars: 12, portion: 150 },
  oats: { name: 'Овсяные хлопья', composition: 'Хлопья овсяные.', kcal: 370, protein: 13, fat: 7, carbs: 64, sugars: 1, portion: 50 },
  bar: { name: 'Злаковый батончик', composition: 'Овсяные хлопья, глюкозно-фруктозный сироп, мука пшеничная, сорбат калия.', kcal: 390, protein: 7, fat: 10, carbs: 68, sugars: 25, portion: 40 },
};
const EVENT_NAMES = { analysis_started: 'Начата проверка', analysis_completed: 'Получен результат', result_saved: 'Результат сохранён', check_updated: 'Проверка изменена', check_deleted: 'Проверка удалена' };
const KIND_NAMES = { wrong_match: 'Неверное совпадение', missed: 'Пропущенное слово' };

const st = {
  role: 'user',
  userId: null,
  exporting: false,
  selected: ['sugar', 'milk'],
  custom: [],
  saved: { selected: ['sugar', 'milk'], custom: [] }, // сохранённые в аккаунте настройки (для возврата после правки)
  current: null, // строка checks, показанная в результате
  editingId: null,
  lastSig: '',
  busy: false,
  history: [],
  votes: new Set(),
  reported: new Set(),
  teamEvents: [],
  ocr: null, // {text, ms}: состав распознан с фото и вставлен в поле (для метрик качества распознавания)
};

function node(tag, cls, txt) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (txt !== undefined) el.textContent = txt;
  return el;
}
const fmt = (n, d = 1) => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: d });
const pct = (a, b) => (b ? fmt((100 * a) / b) + '%' : '—');
const short = (id) => String(id || '').slice(0, 8);

let toastTimer;
function toast(s) {
  $('toast').textContent = s;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 3500);
}
const setErr = (el, s) => { el.textContent = s || ''; el.hidden = !s; };
const errText = (e) => (e instanceof Error ? e.message : String(e));

function confirmDialog(title, text, { danger = false, okLabel = 'Подтвердить' } = {}) {
  return new Promise((resolve) => {
    const d = $('confirmDialog');
    $('dialogTitle').textContent = title;
    $('dialogText').textContent = text;
    $('confirmAction').textContent = okLabel;
    $('confirmAction').className = 'btn' + (danger ? ' danger' : '');
    const done = (v) => { d.close(); $('confirmAction').onclick = null; $('cancelDialog').onclick = null; d.onclose = null; resolve(v); };
    $('confirmAction').onclick = () => done(true);
    $('cancelDialog').onclick = () => done(false);
    d.onclose = () => resolve(false);
    d.showModal();
  });
}

/* ───────────── Экраны: настройка / вход / приложение ───────────── */

function show(which) {
  $('setup').hidden = which !== 'setup';
  $('auth').hidden = which !== 'auth';
  $('shell').hidden = which !== 'app';
}

let registerMode = false;
function setAuthMode(reg) {
  registerMode = reg;
  $('loginTab').classList.toggle('active', !reg);
  $('registerTab').classList.toggle('active', reg);
  $('loginTab').setAttribute('aria-pressed', String(!reg));
  $('registerTab').setAttribute('aria-pressed', String(reg));
  $('authSubmit').textContent = reg ? 'Создать аккаунт' : 'Войти';
  $('password').autocomplete = reg ? 'new-password' : 'current-password';
  $('passwordHint').hidden = !reg;
  setErr($('authError'), '');
  $('authInfo').hidden = true;
}

async function onAuthSubmit(ev) {
  ev.preventDefault();
  if (st.busy) return;
  setErr($('authError'), '');
  $('authInfo').hidden = true;
  const email = $('email').value.trim().toLowerCase();
  const password = $('password').value;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return setErr($('authError'), 'Введите корректный email.');
  if (registerMode && password.length < 8) return setErr($('authError'), 'Пароль: не короче 8 символов.');
  if (!password) return setErr($('authError'), 'Введите пароль.');
  st.busy = true;
  $('authSubmit').disabled = true;
  try {
    if (registerMode) {
      const r = await api.auth.signUp(email, password);
      if (r.needsConfirm) {
        $('authInfo').textContent = 'Аккаунт создан. Подтвердите email по ссылке из письма, затем войдите.';
        $('authInfo').hidden = false;
        return;
      }
      await enter(r.session);
    } else {
      await enter(await api.auth.signIn(email, password));
    }
    $('password').value = '';
  } catch (e) {
    setErr($('authError'), errText(e));
  } finally {
    st.busy = false;
    $('authSubmit').disabled = false;
  }
}

async function enter(session) {
  $('userEmail').textContent = session.user.email;
  st.userId = session.user.id;
  try { st.role = await api.profile.role(session.user.id); } catch (e) {
    st.role = 'user'; // безопасное значение по умолчанию, но не молча: иначе администратор не поймёт, почему пропала панель
    toast('Не удалось определить роль: ' + errText(e) + ' Обновите страницу.');
  }
  const admin = st.role === 'admin';
  $('teamNav').hidden = !admin;
  $('userRole').textContent = admin ? 'Роль: администратор' : 'Роль: пользователь';
  $('roleBadge').textContent = admin ? 'Администратор' : 'Пользователь';
  try {
    const s = await api.settings.get();
    if (s) { st.selected = s.selected; st.custom = s.custom_terms; }
  } catch (e) { toast('Не удалось загрузить ограничения: ' + errText(e)); }
  st.saved = { selected: [...st.selected], custom: [...st.custom] };
  resetCheckPage();
  renderRestrictions();
  show('app');
  routeFromHash();
}

async function logout() {
  try { await api.auth.signOut(); } catch (e) { toast(errText(e)); return; }
  leave();
}
function leave() {
  tgDialog.close(); resetTg();
  st.current = null; st.editingId = null; st.history = []; st.lastSig = '';
  $('resultcard').hidden = true;
  st.userId = null;
  forgetToken(); // следующий пользователь этой вкладки не должен писать в чужую таблицу
  $('sheetsStatus').hidden = true;
  $('sheetsJournal').open = false;
  $('sheetsLog').replaceChildren();
  show('auth');
  setAuthMode(false);
}

/* ───────────── Навигация ───────────── */

function go(page) {
  if (page === 'team' && st.role !== 'admin') page = 'check';
  document.querySelectorAll('main > section').forEach((el) => (el.hidden = el.id !== 'page-' + page));
  document.querySelectorAll('.nav button').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === page);
    if (el.dataset.page === page) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });
  if (page === 'history') loadHistory();
  if (page === 'analytics') loadAnalytics();
  if (page === 'team') loadTeam();
  try { history.replaceState(null, '', '#' + page); } catch { /* file:// может запрещать */ }
  window.scrollTo({ top: 0 });
}
function routeFromHash() {
  const p = location.hash.slice(1);
  go(['check', 'history', 'analytics', 'team'].includes(p) ? p : 'check');
}

/* ───────────── Ограничения пользователя ───────────── */

let persistTimer;
function persistSettings() {
  if (st.editingId) return; // во время правки сохранённой проверки настройки аккаунта не трогаем
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    try {
      await api.settings.save({ selected: st.selected, custom_terms: st.custom });
      st.saved = { selected: [...st.selected], custom: [...st.custom] };
    } catch (e) { toast('Не удалось сохранить ограничения: ' + errText(e)); }
  }, 500);
}

function renderRestrictions() {
  const list = $('ruleList');
  list.replaceChildren();
  for (const [key, rule] of Object.entries(RULES)) {
    const label = node('label', 'rule');
    const cb = node('input');
    cb.type = 'checkbox';
    cb.checked = st.selected.includes(key);
    cb.onchange = () => {
      st.selected = cb.checked ? [...st.selected, key] : st.selected.filter((k) => k !== key);
      persistSettings();
    };
    const span = node('span');
    span.append(node('b', '', rule.label), node('small', '', rule.hint));
    label.append(cb, span);
    list.append(label);
  }
  const tpl = $('templates');
  tpl.replaceChildren();
  for (const t of TEMPLATES) {
    const b = node('button', 'chip', t.label);
    b.type = 'button';
    b.onclick = () => { st.selected = [...t.selected]; renderRestrictions(); persistSettings(); };
    tpl.append(b);
  }
  const cl = $('customList');
  cl.replaceChildren();
  for (const w of st.custom) {
    const b = node('button', 'chip removable', w);
    b.type = 'button';
    b.title = 'Убрать';
    b.onclick = () => { st.custom = st.custom.filter((x) => x !== w); renderRestrictions(); persistSettings(); };
    cl.append(b);
  }
}

function addCustom() {
  const w = $('customTerm').value.trim().toLowerCase();
  setErr($('formError'), '');
  if (!w) return;
  if (w.length > 40 || w.startsWith('!') || !/\p{L}/u.test(w)) return setErr($('formError'), 'Своё слово: до 40 символов, с буквами, без «!» в начале.');
  if (st.custom.length >= 10) return setErr($('formError'), 'Можно добавить не больше 10 своих слов.');
  if (!st.custom.includes(w)) st.custom = [...st.custom, w];
  $('customTerm').value = '';
  renderRestrictions();
  persistSettings();
}

/* ───────────── Форма проверки ───────────── */

function setTab(photo) {
  $('photoPanel').hidden = !photo;
  $('photoTab').classList.toggle('active', photo);
  $('textTab').classList.toggle('active', !photo);
  $('photoTab').setAttribute('aria-pressed', String(photo));
  $('textTab').setAttribute('aria-pressed', String(!photo));
}

let photoUrl = null;
let photoFile = null;
let ocrSeq = 0;

function clearPhoto() {
  ocrSeq++;
  cancelOcr();
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = null; photoFile = null; st.ocr = null;
  $('photo').value = '';
  $('preview').hidden = true;
  $('preview').removeAttribute('src');
  $('ocrStatus').hidden = true;
  $('ocrRetry').hidden = true;
  $('ocrHint').hidden = true;
  $('nutriHint').hidden = true;
}

function ocrUi({ stage, percent }) {
  const box = $('ocrStatus');
  box.hidden = false;
  box.classList.remove('fail');
  $('ocrStage').textContent = stage;
  $('ocrPercent').textContent = percent + '%';
  $('ocrBar').style.width = percent + '%';
  $('ocrBar').parentElement.hidden = false;
}

function ocrFail(msg) {
  const box = $('ocrStatus');
  box.hidden = false;
  box.classList.add('fail');
  $('ocrStage').textContent = msg;
  $('ocrPercent').textContent = '';
  $('ocrBar').parentElement.hidden = true;
  $('ocrRetry').hidden = !photoFile;
}

const NUTRI_SHORT = { kcal: 'ккал', protein: 'белки', fat: 'жиры', carbs: 'углеводы', sugars: 'сахара' };

// КБЖУ, найденные в таблице пищевой ценности на фото, подставляем в пустые поля (введённое пользователем не трогаем).
function fillNutrition(n) {
  if (!n || !n.count) return 0;
  const filled = [];
  for (const k of NUM) {
    if (n[k] !== null && n[k] !== undefined && $(k).value === '') { $(k).value = String(n[k]); filled.push(NUTRI_SHORT[k] + ' ' + String(n[k]).replace('.', ',')); }
  }
  if (!filled.length) return 0;
  $('nutritionDetails').open = true;
  $('nutriHint').textContent = 'КБЖУ распознаны с фото (на 100 г или 100 мл): ' + filled.join(', ') + '. Сверьте с этикеткой и исправьте при необходимости; размер порции по умолчанию 100 г.';
  $('nutriHint').hidden = false;
  return filled.length;
}

async function runOcr(file) {
  const id = ++ocrSeq;
  $('ocrRetry').hidden = true;
  st.ocr = null;
  $('ocrHint').hidden = true;
  ocrUi({ stage: 'Готовим изображение…', percent: 0 });
  try {
    const r = await recognize(file, (p) => { if (id === ocrSeq) ocrUi(p); });
    if (id !== ocrSeq) return;
    if (!looksLikeText(r.text) || r.confidence < 35) { // совсем неуверенный результат — это почти наверняка мусор, не подставляем его в поле
      return ocrFail('Не удалось уверенно распознать текст. Сфотографируйте этикетку ровнее, ближе и без бликов — или введите состав вручную.');
    }
    const nFilled = fillNutrition(r.nutrition);
    const box = $('composition');
    const typed = box.value.trim();
    if (typed) {
      const ok = await confirmDialog('Заменить текст состава?', 'В поле уже есть текст. Заменить его текстом, распознанным с фото?', { okLabel: 'Заменить' });
      if (id !== ocrSeq) return;
      if (!ok) { $('ocrStatus').hidden = true; return; }
    }
    box.value = r.text.slice(0, 4000);
    st.ocr = { text: box.value, ms: r.ms };
    const low = r.confidence < 65;
    $('ocrHint').textContent = low
      ? `Распознавание неуверенное (${Math.round(r.confidence)}%): в тексте могут быть пропуски и ошибки. Сверьте его с этикеткой или введите состав вручную.`
      : 'Текст распознан с фото — сверьте его с этикеткой и исправьте ошибки до проверки.';
    $('ocrHint').classList.toggle('low', low);
    $('ocrHint').hidden = false;
    $('ocrStatus').hidden = true;
    toast(r.text.length > 4000 ? 'Текст длиннее 4000 символов и был обрезан. Проверьте его.' : nFilled ? 'Текст и КБЖУ распознаны. Проверьте их перед проверкой.' : 'Текст распознан. Проверьте его перед проверкой.');
  } catch (e) {
    if (id !== ocrSeq || e.message === 'cancelled') return;
    ocrFail(errText(e) + ' Введите состав вручную.');
  }
}

function onPhoto() {
  const f = $('photo').files[0];
  if (!f) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(f.type) || f.size > 10 * 1024 * 1024) {
    clearPhoto();
    return setErr($('formError'), 'Выберите JPG, PNG или WEBP размером до 10 МБ.');
  }
  setErr($('formError'), '');
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = URL.createObjectURL(f);
  photoFile = f;
  $('preview').src = photoUrl;
  $('preview').hidden = false;
  runOcr(f);
}

function fillForm(x) {
  $('name').value = x.name ?? '';
  $('composition').value = x.composition ?? '';
  for (const k of NUM) $(k).value = x[k] ?? '';
  $('portion').value = x.portion ?? 100;
  $('isTest').checked = Boolean(x.is_test);
}

function collectInput() {
  const nutrition = {};
  for (const k of NUM) {
    const input = $(k);
    if (input.validity.badInput) throw new ValidationError('Проверьте допустимые значения КБЖУ.', k);
    nutrition[k] = input.value === '' ? null : Number(input.value);
  }
  if ($('portion').validity.badInput || !$('portion').value) throw new ValidationError('Введите положительный размер порции от 1 до 10 000 г.', 'portion');
  return validateCheckInput({
    name: $('name').value,
    composition: $('composition').value,
    selected: st.selected,
    custom_terms: st.custom,
    nutrition,
    portion: Number($('portion').value),
    is_test: $('isTest').checked,
  });
}

const toRow = (input, res, extra = {}) => ({
  ...extra,
  name: input.name,
  composition: input.composition,
  selected: input.selected,
  custom_terms: input.customTerms,
  nutrition: input.nutrition,
  portion: input.portion,
  is_test: input.is_test,
  findings: res.findings,
  verdict: res.verdict,
});

function setBusy(b, label) {
  st.busy = b;
  $('analyze').disabled = b;
  $('analyzeLabel').textContent = b ? 'Подождите…' : label;
}
const analyzeLabel = () => (st.editingId ? 'Пересчитать и сохранить изменения' : 'Проверить состав');

async function onAnalyze() {
  if (st.busy) return;
  setErr($('formError'), '');
  let input;
  try { input = collectInput(); } catch (e) { return setErr($('formError'), errText(e)); }

  if (st.editingId) return doUpdate(input);

  const sig = JSON.stringify(input);
  if (st.current && !st.editingId && sig === st.lastSig) { // повтор того же действия — показываем прежний результат
    renderResult();
    $('resultcard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  setBusy(true);
  try {
    const t0 = performance.now();
    const res = analyze({ composition: input.composition, selected: input.selected, customTerms: input.customTerms });
    const duration = performance.now() - t0;
    const extra = st.ocr
      ? { source: 'photo', ocr_ms: Math.round(st.ocr.ms), ocr_edit_ratio: Number(editRatio(st.ocr.text, input.composition).toFixed(4)) }
      : { source: 'text' };
    st.current = await api.checks.create({ ...toRow(input, res, extra), duration_ms: duration });
    st.lastSig = sig;
    st.votes.clear(); st.reported.clear();
    renderResult();
    $('resultcard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setErr($('formError'), 'Проверка не выполнена: ' + errText(e));
  } finally {
    setBusy(false, analyzeLabel());
  }
}

async function doUpdate(input) {
  const ok = await confirmDialog('Сохранить изменения?', 'Результат проверки будет пересчитан и заменит прежнюю запись в истории.', { okLabel: 'Сохранить' });
  if (!ok) return;
  setBusy(true);
  try {
    const res = analyze({ composition: input.composition, selected: input.selected, customTerms: input.customTerms });
    st.current = await api.checks.update(st.editingId, toRow(input, res));
    endEdit();
    st.lastSig = '';
    renderResult();
    toast('Изменения сохранены');
    $('resultcard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setErr($('formError'), 'Не удалось сохранить изменения: ' + errText(e));
  } finally {
    setBusy(false, analyzeLabel());
  }
}

function startEdit(c) {
  clearPhoto();
  st.editingId = c.id;
  st.selected = [...c.selected];
  st.custom = [...(c.custom_terms || [])];
  const n = c.nutrition || {};
  fillForm({ name: c.name, composition: c.composition, portion: Number(c.portion), is_test: c.is_test, ...n });
  $('nutritionDetails').open = true;
  $('editBanner').hidden = false;
  $('inputTitle').textContent = 'Изменить проверку';
  $('analyzeLabel').textContent = analyzeLabel();
  $('resultcard').hidden = true;
  renderRestrictions();
  go('check');
}

function endEdit() {
  st.editingId = null;
  st.selected = [...st.saved.selected];
  st.custom = [...st.saved.custom];
  $('editBanner').hidden = true;
  $('inputTitle').textContent = 'Проверить продукт';
  $('analyzeLabel').textContent = analyzeLabel();
  renderRestrictions();
}

function resetCheckPage() {
  st.current = null; st.lastSig = '';
  st.votes.clear(); st.reported.clear();
  $('resultcard').hidden = true;
  $('step2').classList.remove('on');
  $('step3').classList.remove('on');
  for (const k of ['name', 'composition', ...NUM]) $(k).value = '';
  $('portion').value = 100;
  $('isTest').checked = false;
  clearPhoto();
  setErr($('formError'), '');
  if (st.editingId) endEdit();
  $('analyzeLabel').textContent = analyzeLabel();
}

/* ───────────── Результат ───────────── */

function renderResult() {
  const c = st.current;
  $('resultcard').hidden = false;
  $('step2').classList.add('on');
  $('step3').classList.toggle('on', c.saved);
  $('resultName').textContent = c.name;
  $('resultType').textContent = c.is_test ? 'Учебные данные' : 'Фактический ввод';

  const v = VERDICT[c.verdict];
  const status = $('resultStatus');
  status.className = 'status ' + v.cls;
  status.replaceChildren(node('b', '', v.title), node('div', '', v.text));

  const items = $('resultItems');
  items.replaceChildren();
  for (const f of c.findings) {
    const present = f.items.filter((i) => !i.trace);
    const trace = f.items.filter((i) => i.trace);
    const cls = present.length ? 'bad' : trace.length ? 'warn' : 'good';
    const row = node('div', 'resultitem');
    const info = node('div', 'grow');
    info.append(node('b', '', f.label));
    if (!f.items.length) info.append(node('small', '', 'Совпадений по словарю нет'));
    for (const it of f.items) {
      const line = node('small');
      line.append(document.createTextNode(it.text));
      if (it.trace) line.append(node('span', 'tag', 'возможны следы'));
      else if (it.position <= 3) line.append(node('span', 'tag hot', 'в начале состава · №' + it.position));
      else line.append(node('span', 'tag', '№' + it.position + ' в составе'));
      const key = f.key + '|' + it.text;
      const b = node('button', 'linkbtn', st.reported.has(key) ? 'Отправлено' : 'Неверно?');
      b.type = 'button';
      b.disabled = st.reported.has(key);
      b.style.marginLeft = '8px';
      b.onclick = () => report('wrong_match', it.text, key);
      line.append(b);
      info.append(line);
    }
    row.append(node('span', 'miniicon ' + cls, present.length ? '!' : trace.length ? '~' : '✓'), info);
    items.append(row);
  }

  $('nutritionTitle').textContent = 'КБЖУ на порцию ' + fmt(c.portion, 2) + ' г';
  const grid = $('nutritionResult');
  grid.replaceChildren();
  for (const k of NUM) {
    const val = (c.nutrition || {})[k];
    const m = node('div', 'metric');
    m.append(node('small', '', NUM_NAMES[k]), node('strong', '', val === null || val === undefined ? '—' : fmt((val * c.portion) / 100, 2)));
    grid.append(m);
  }
  $('resultComposition').textContent = c.composition;

  $('save').disabled = c.saved;
  $('save').textContent = c.saved ? 'Сохранено ✓' : 'Сохранить результат';
  $('saveMessage').hidden = !c.saved;
  $('saveMessage').textContent = c.saved ? 'Результат сохранён в вашей истории.' : '';
  $('voteUp').setAttribute('aria-pressed', String(st.votes.has('helpful')));
  $('voteDown').setAttribute('aria-pressed', String(st.votes.has('not_helpful')));
  $('feedbackMessage').hidden = true;
}

async function loadFeedbackState(checkId) {
  try {
    const rows = await api.feedback.forCheck(checkId);
    if (st.current?.id !== checkId) return;
    st.votes.clear(); st.reported.clear();
    for (const r of rows) {
      if (r.kind === 'helpful' || r.kind === 'not_helpful') st.votes.add(r.kind);
      else if (r.kind === 'wrong_match') for (const f of st.current.findings) st.reported.add(f.key + '|' + r.term);
    }
    renderResult();
  } catch { /* состояние оценок не критично */ }
}

async function onSave() {
  const c = st.current;
  if (!c || c.saved || st.busy) return;
  const ok = await confirmDialog('Сохранить проверку?', 'Результат появится в вашей истории.', { okLabel: 'Сохранить' });
  if (!ok) return;
  $('save').disabled = true;
  try {
    st.current = await api.checks.save(c.id);
    renderResult();
    toast('Проверка сохранена');
  } catch (e) {
    $('save').disabled = false;
    $('saveMessage').hidden = false;
    $('saveMessage').textContent = 'Не удалось сохранить данные: ' + errText(e) + ' Повторите попытку.';
  }
}

async function vote(kind) {
  if (!st.current) return;
  try {
    await api.feedback.vote(st.current.id, kind);
    st.votes.clear(); st.votes.add(kind);
    renderResult();
    flash('Спасибо за оценку!');
  } catch (e) { flash(errText(e)); }
}

async function report(kind, term, key) {
  if (!st.current) return;
  try {
    await api.feedback.report(st.current.id, kind, term);
    if (key) st.reported.add(key);
    renderResult();
    flash('Спасибо! Обращение попало в очередь команды.');
  } catch (e) { flash(errText(e)); }
}

function flash(s) { $('feedbackMessage').textContent = s; $('feedbackMessage').hidden = false; }

async function onMissed() {
  const term = $('missedTerm').value.trim();
  if (!term) return flash('Введите слово или фразу, которой не хватает в результате.');
  if (term.length > 60) return flash('Слишком длинно: не больше 60 символов.');
  await report('missed', term);
  if (!$('feedbackMessage').textContent.startsWith('Нет') ) $('missedTerm').value = '';
}

/* ───────────── История ───────────── */

async function loadHistory() {
  const el = $('historyList');
  setErr($('historyError'), '');
  try { st.history = await api.checks.list(); } catch (e) { setErr($('historyError'), 'Не удалось загрузить историю: ' + errText(e)); return; }
  el.replaceChildren();
  $('sheetsBox').hidden = !GOOGLE_CLIENT_ID;
  $('sheetsExport').disabled = st.exporting || !st.history.length;
  if (GOOGLE_CLIENT_ID) loadGoogle().catch(() => {}); // заранее, чтобы окно Google открылось прямо по клику
  if (!st.history.length) {
    const e = node('div', 'empty');
    e.append(node('h3', '', 'Пока нет сохранённых проверок'), node('p', '', 'Проверьте первый продукт и нажмите «Сохранить результат».'));
    el.append(e);
    return;
  }
  for (const c of st.history) {
    const row = node('div', 'historyrow');
    const left = node('div');
    const v = VERDICT[c.verdict];
    left.append(
      node('h3', '', c.name),
      node('small', '', new Date(c.saved_at).toLocaleString('ru-RU') + ' · ' + (c.is_test ? 'Учебная' : 'Фактическая')),
      node('div', 'badge ' + v.cls, c.verdict === 'avoid' ? 'Не подходит' : c.verdict === 'caution' ? 'Осторожно' : 'Совпадений не найдено'),
    );
    const act = node('div', 'actions');
    const open = node('button', 'btn secondary', 'Открыть'); open.type = 'button';
    open.onclick = () => {
      st.current = c; st.lastSig = ''; st.votes.clear(); st.reported.clear();
      go('check'); renderResult(); loadFeedbackState(c.id);
      $('resultcard').scrollIntoView({ behavior: 'smooth' });
    };
    const edit = node('button', 'btn secondary', 'Изменить'); edit.type = 'button';
    edit.onclick = () => startEdit(c);
    const del = node('button', 'btn danger', 'Удалить'); del.type = 'button';
    del.onclick = async () => {
      const ok = await confirmDialog('Удалить проверку?', `«${c.name}» будет удалена без возможности восстановления.`, { danger: true, okLabel: 'Удалить' });
      if (!ok) return;
      try {
        await api.checks.remove(c.id);
        if (st.current?.id === c.id) { st.current = null; $('resultcard').hidden = true; }
        toast('Проверка удалена');
        loadHistory();
      } catch (e) { setErr($('historyError'), 'Не удалось удалить: ' + errText(e)); }
    };
    act.append(open, edit, del);
    row.append(left, act);
    el.append(row);
  }
}

/* ───────────── Выгрузка в Google Таблицы ───────────── */

const sheetKey = (userId) => 'foodcheck.sheet.' + userId;
function rememberSheet(userId, id) { try { localStorage.setItem(sheetKey(userId), id); } catch { /* хранилище запрещено — возьмём из журнала */ } }
async function knownSheet(userId) {
  try { const id = localStorage.getItem(sheetKey(userId)); if (id) return id; } catch { /* см. выше */ }
  return api.exportLog.spreadsheetId(userId).catch(() => null); // другое устройство — ищем таблицу в журнале
}

function sheetsStatus(text, { url, fail } = {}) {
  const box = $('sheetsStatus');
  box.hidden = false;
  box.classList.toggle('fail', Boolean(fail));
  box.replaceChildren(document.createTextNode(text));
  if (url) {
    const a = node('a', '', 'Открыть таблицу ↗');
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    box.append(' ', a);
  }
}

async function onSheetsExport() {
  if (st.exporting) return;
  const userId = st.userId;
  const started = performance.now();
  const tokenPromise = getToken(GOOGLE_CLIENT_ID); // первым делом, пока это ещё «клик пользователя»
  st.exporting = true;
  $('sheetsExport').disabled = true;
  sheetsStatus('1 из 3 · Ждём разрешение Google…');
  let spreadsheetId = null;
  const entry = { status: 'ok', total: 0, added: 0, updated: 0, unchanged: 0 };
  try {
    const token = await tokenPromise;
    sheetsStatus('2 из 3 · Читаем и проверяем сохранённые проверки…');
    const checks = await api.checks.list();
    spreadsheetId = await knownSheet(userId);
    sheetsStatus('3 из 3 · Записываем строки в таблицу…');
    const run = () => exportChecks({ checks, token, spreadsheetId, onSpreadsheet: (id) => { spreadsheetId = id; rememberSheet(userId, id); } });
    // Две вкладки не должны писать одновременно — иначе обе решат, что строки ещё нет.
    const r = navigator.locks ? await navigator.locks.request('foodcheck-sheets', run) : await run();
    spreadsheetId = r.spreadsheetId;
    rememberSheet(userId, r.spreadsheetId);
    Object.assign(entry, { total: r.total, added: r.added, updated: r.updated, unchanged: r.unchanged });
    const done = r.added || r.updated ? `Готово: добавлено ${r.added}, обновлено ${r.updated}, без изменений ${r.unchanged}.` : `В таблице уже всё есть (${r.unchanged}) — дубли не добавлены.`;
    sheetsStatus(done + (r.created ? ' Создана новая таблица.' : '') + (r.skipped ? ` Пропущено неполных записей: ${r.skipped}.` : ''), { url: r.url });
  } catch (e) {
    if (e.code === 'auth') forgetToken();
    entry.status = 'error';
    entry.error = errText(e).slice(0, 300);
    sheetsStatus('Не выгружено. ' + errText(e), { fail: true });
  } finally {
    st.exporting = false;
    $('sheetsExport').disabled = false;
  }
  if (st.userId !== userId) return; // пользователь успел выйти
  entry.duration_ms = Math.min(599999, Math.round(performance.now() - started));
  entry.spreadsheet_id = spreadsheetId;
  try { await api.exportLog.add(entry); } catch (e) { toast('Запись в журнал не сохранилась: ' + errText(e)); }
  if ($('sheetsJournal').open) loadExportLog();
}

async function loadExportLog() {
  const el = $('sheetsLog');
  let rows;
  try { rows = await api.exportLog.list(st.userId); } catch (e) { el.replaceChildren(node('p', 'muted', 'Журнал недоступен: ' + errText(e))); return; }
  el.replaceChildren();
  if (!rows.length) el.append(node('p', 'muted', 'Выгрузок ещё не было.'));
  for (const x of rows) {
    const row = node('div', 'logrow');
    row.append(
      node('span', 'badge ' + (x.status === 'ok' ? 'good' : 'bad'), x.status === 'ok' ? 'Успех' : 'Ошибка'),
      node('small', '', new Date(x.at).toLocaleString('ru-RU') + ' · ' + (x.status === 'ok'
        ? `проверок ${x.total}: добавлено ${x.added}, обновлено ${x.updated}, без изменений ${x.unchanged}`
        : x.error) + ' · ' + fmt((x.duration_ms || 0) / 1000, 1) + ' с'),
    );
    el.append(row);
  }
  if (rows[0]?.spreadsheet_id) {
    const a = node('a', '', 'Открыть мою таблицу ↗');
    a.href = spreadsheetUrl(rows[0].spreadsheet_id); a.target = '_blank'; a.rel = 'noopener noreferrer';
    el.append(a);
  }
}

/* ───────────── Моя статистика ───────────── */

function barRow(target, label, value, max, note) {
  const r = node('div', 'barlabel');
  r.append(node('span', '', label), node('b', '', note));
  const t = node('div', 'bartrack'), f = node('div', 'barfill');
  f.style.width = (max ? (100 * value) / max : 0) + '%';
  t.append(f);
  target.append(r, t);
}

async function loadAnalytics() {
  try { st.history = await api.checks.list(); } catch (e) { toast('Не удалось загрузить данные: ' + errText(e)); return; }
  renderPersonal();
}

function renderPersonal() {
  const filter = $('metricFilter').value;
  const checks = st.history.filter((c) => filter === 'all' || c.is_test === (filter === 'test'));
  const total = checks.length;
  const flagged = checks.filter((c) => c.verdict !== 'ok').length;
  const clear = total - flagged;
  const m = $('personalMetrics');
  m.replaceChildren();
  for (const [label, val] of [['Сохранено проверок', total], ['С совпадениями', flagged], ['Без совпадений', clear], ['Доля без совпадений', pct(clear, total)]]) {
    const n = node('div', 'metric');
    n.append(node('small', '', label), node('strong', '', String(val)));
    m.append(n);
  }
  $('personalEmpty').hidden = total !== 0;
  $('personalSummary').textContent = total ? 'Повторная проверка одного товара считается отдельной записью.' : '';

  const cat = $('categoryBars');
  cat.replaceChildren();
  const labels = { ...Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.label])), custom: 'Свои слова' };
  for (const [key, label] of Object.entries(labels)) {
    let assessed = 0, found = 0;
    for (const c of checks) {
      const f = c.findings.find((x) => x.key === key);
      if (f) { assessed++; if (f.items.some((i) => !i.trace)) found++; }
    }
    barRow(cat, label, found, assessed, assessed ? found + ' из ' + assessed : 'Не проверялось');
  }

  const dayKey = (d) => d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); days.push({ d, key: dayKey(d), n: 0 }); }
  for (const c of checks) { const f = days.find((x) => x.key === dayKey(new Date(c.saved_at))); if (f) f.n++; }
  const max = Math.max(1, ...days.map((x) => x.n));
  const list = $('dayBars');
  list.replaceChildren();
  for (const x of days) barRow(list, x.d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }), x.n, max, String(x.n));
}

/* ───────────── Панель команды (admin) ───────────── */

const METRIC_DEFS = [
  { label: 'Попытки', val: (m) => m.attempts, measures: 'Сколько раз пользователи запускали проверку.', how: 'Число уникальных ID проверок среди событий analysis_started.', source: 'events (пишет триггер при создании записи в checks)' },
  { label: 'Результаты', val: (m) => m.results, measures: 'Сколько проверок завершились результатом.', how: 'Число уникальных ID проверок среди analysis_completed.', source: 'events' },
  { label: 'Успешность', val: (m) => pct(m.results, m.attempts), measures: 'Какая доля запущенных проверок дошла до результата.', how: 'Результаты / попытки × 100%. При нуле попыток — прочерк.', source: 'events' },
  { label: 'Среднее время анализа', val: (m) => (m.avg_duration_ms == null ? '—' : fmt(m.avg_duration_ms, 2) + ' мс'), measures: 'Скорость работы словарного анализа (без времени ввода).', how: 'Среднее duration_ms по событиям analysis_completed.', source: 'events.duration_ms ← checks.duration_ms' },
  { label: 'Активные пользователи', val: (m) => m.active_users, measures: 'Сколько разных людей запускали проверку.', how: 'Число уникальных user_id среди analysis_started.', source: 'events' },
  { label: 'Доля с совпадениями', val: (m) => pct(m.flagged, m.results), measures: 'Как часто проверка находит что-то из ограничений или следы.', how: 'Результаты с итогом «не подходит» или «осторожно» / все результаты × 100%.', source: 'events.meta.verdict' },
  { label: 'Сохранения', val: (m) => m.saves, measures: 'Сколько проверок сохранено в историю.', how: 'Число уникальных ID проверок среди result_saved.', source: 'events' },
  { label: 'Доля сохранений', val: (m) => pct(m.saves, m.results), measures: 'Какая доля результатов оказалась достаточно ценной, чтобы сохранить.', how: 'Сохранения / результаты × 100%.', source: 'events' },
  { label: 'Изменения сохранённых', val: (m) => m.updates, measures: 'Как часто пользователи правят сохранённые проверки.', how: 'Число событий check_updated.', source: 'events' },
  { label: 'Полезность результата', val: (m) => pct(m.helpful, m.votes), measures: 'Доля проверок, которые пользователь оценил 👍.', how: 'Проверки с оценкой «Да» / проверки с любой оценкой × 100%.', source: 'feedback (kind = helpful / not_helpful)' },
  { label: 'Обращения об ошибках словаря', val: (m) => pct(m.reports, m.results), measures: 'Как часто на результат жалуются: неверное совпадение или пропущенное слово.', how: 'Проверки хотя бы с одним обращением / результаты × 100%.', source: 'feedback (wrong_match, missed)' },
  { label: 'Проверки по фото', val: (m) => pct(m.photo_results, m.results), measures: 'Какая доля проверок началась с распознавания фото, а не с ручного ввода.', how: 'Результаты с source = photo / все результаты × 100%.', source: 'events.meta.source ← checks.source' },
  { label: 'Исправленные распознавания', val: (m) => pct(m.photo_edited, m.photo_results), measures: 'Как часто пользователю пришлось править текст, распознанный с фото (качество распознавания).', how: 'Проверки по фото, где исправлен хотя бы один символ / все проверки по фото × 100%.', source: 'events.meta.ocr_edit_ratio ← checks.ocr_edit_ratio' },
  { label: 'Средняя доля исправлений', val: (m) => (m.avg_ocr_edit_ratio == null ? '—' : fmt(m.avg_ocr_edit_ratio * 100) + '%'), measures: 'Какую часть текста приходится переписывать после распознавания.', how: 'Среднее ocr_edit_ratio: расстояние Левенштейна между распознанным и итоговым текстом / длина более длинного, по проверкам по фото.', source: 'events.meta.ocr_edit_ratio' },
  { label: 'Среднее время распознавания', val: (m) => (m.avg_ocr_ms == null ? '—' : fmt(m.avg_ocr_ms / 1000, 1) + ' с'), measures: 'Сколько ждёт пользователь результата распознавания фото (включая первую загрузку данных).', how: 'Среднее ocr_ms по проверкам по фото.', source: 'events.meta.ocr_ms' },
  { label: 'Вернулись', val: (m) => pct(m.returned_users, m.saving_users), measures: 'Доля пользователей, сохранявших проверки не менее чем в два разных дня (UTC).', how: 'Пользователи с сохранениями в ≥2 датах / пользователи с ≥1 сохранением × 100%.', source: 'checks.saved_at' },
];

const teamTitle = { actual: 'фактические', test: 'учебные', all: 'все' };

async function loadTeam() {
  setErr($('teamError'), '');
  const data = $('teamFilter').value;
  try {
    const [m, events, queue] = await Promise.all([api.admin.metrics(data), api.admin.events(data), api.admin.queue()]);
    st.teamEvents = events;
    renderTeam(m, events, queue, data);
  } catch (e) {
    setErr($('teamError'), 'Не удалось загрузить панель: ' + errText(e));
  }
}

function renderTeam(m, events, queue, data) {
  const grid = $('teamMetrics');
  grid.replaceChildren();
  for (const d of METRIC_DEFS.slice(0, 7)) {
    const n = node('div', 'metric');
    n.append(node('small', '', d.label), node('strong', '', String(d.val(m))));
    grid.append(n);
  }
  const body = $('metricDefs');
  body.replaceChildren();
  body.parentElement.classList.add('defs');
  for (const d of METRIC_DEFS) {
    const tr = node('tr');
    const heads = ['Метрика', 'Значение', 'Что измеряет', 'Как считается', 'Источник данных'];
    [d.label, String(d.val(m)), d.measures, d.how, d.source].forEach((v, i) => { const td = node('td', '', v); td.dataset.label = heads[i]; tr.append(td); });
    body.append(tr);
  }

  const rec = $('reconcile');
  rec.replaceChildren();
  const r = m.reconcile;
  const same = r.expected_records === r.actual_records;
  const metricGrid = node('div', 'metricgrid auto');
  for (const [label, val] of [['Сохранено − удалено (по событиям)', r.expected_records], ['Записей в таблице checks', r.actual_records]]) {
    const n = node('div', 'metric');
    n.append(node('small', '', label), node('strong', '', String(val)));
    metricGrid.append(n);
  }
  rec.append(metricGrid, node('p', same ? 'ok-text' : 'bad-text', same ? 'Совпадает ✓ — события и исходные записи согласованы.' : 'Не совпадает — проверьте журнал событий и записи.'));
  rec.append(node('p', 'muted', 'Показаны данные: ' + teamTitle[data] + '.'));

  const maxT = Math.max(1, ...m.top_terms.map((t) => t.n));
  const tt = $('topTerms'); tt.replaceChildren();
  if (!m.top_terms.length) tt.append(node('p', 'muted', 'Пока нет данных.'));
  for (const t of m.top_terms) barRow(tt, t.term, t.n, maxT, String(t.n));
  const maxR = Math.max(1, ...m.top_restrictions.map((t) => t.n));
  const tr = $('topRestrictions'); tr.replaceChildren();
  if (!m.top_restrictions.length) tr.append(node('p', 'muted', 'Пока нет данных.'));
  for (const t of m.top_restrictions) barRow(tr, RULES[t.key]?.label || t.key, t.n, maxR, String(t.n));

  const q = $('queue'); q.replaceChildren();
  if (!queue.length) q.append(node('p', 'muted', 'Новых обращений нет.'));
  for (const f of queue) {
    const row = node('div', 'queueitem');
    const info = node('div');
    info.append(node('b', '', KIND_NAMES[f.kind] + ': «' + f.term + '»'), node('small', '', new Date(f.created_at).toLocaleString('ru-RU') + ' · пользователь ' + short(f.user_id) + ' · проверка ' + short(f.check_id) + (f.is_test ? ' · учебная' : '')));
    info.lastChild.style.display = 'block';
    const b = node('button', 'btn secondary', 'Учтено'); b.type = 'button';
    b.onclick = async () => {
      const ok = await confirmDialog('Закрыть обращение?', `«${f.term}» будет отмечено как учтённое и уйдёт из очереди.`, { okLabel: 'Закрыть' });
      if (!ok) return;
      try { await api.admin.resolve(f.id); toast('Обращение закрыто'); loadTeam(); } catch (e) { setErr($('teamError'), errText(e)); }
    };
    row.append(info, b);
    q.append(row);
  }

  const rows = $('eventRows'); rows.replaceChildren();
  for (const e of events) {
    const tr2 = node('tr');
    for (const v of [new Date(e.at).toLocaleString('ru-RU'), EVENT_NAMES[e.type] || e.type, short(e.user_id), short(e.check_id), e.is_test ? 'Учебные' : 'Фактические']) tr2.append(node('td', '', v));
    rows.append(tr2);
  }
  if (!events.length) { const tr2 = node('tr'); const td = node('td', 'muted', 'Событий пока нет.'); td.colSpan = 5; tr2.append(td); rows.append(tr2); }
}

function exportEvents() {
  const blob = new Blob([JSON.stringify({ events: st.teamEvents }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'foodcheck-events.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ───────────── Старт ───────────── */

function bind() {
  $('authForm').onsubmit = onAuthSubmit;
  $('loginTab').onclick = () => setAuthMode(false);
  $('registerTab').onclick = () => setAuthMode(true);
  $('logout').onclick = logout;
  document.querySelectorAll('[data-page]').forEach((b) => (b.onclick = () => go(b.dataset.page)));
  document.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => go(b.dataset.go)));
  $('photoTab').onclick = () => setTab(true);
  $('textTab').onclick = () => setTab(false);
  setTab(true);
  $('photo').onchange = onPhoto;
  $('ocrRetry').onclick = () => { if (photoFile) runOcr(photoFile); };
  // Браузер молча обрезает вставленный текст по maxlength — предупреждаем, что часть состава не поместилась.
  $('composition').addEventListener('paste', (e) => {
    const box = $('composition');
    const pasted = (e.clipboardData && e.clipboardData.getData('text')) || '';
    if (box.value.length - (box.selectionEnd - box.selectionStart) + pasted.length > box.maxLength) toast(`Вставленный текст длиннее ${box.maxLength} символов и будет обрезан.`);
  });
  $('composition').addEventListener('input', () => { if (!$('composition').value.trim()) { st.ocr = null; $('ocrHint').hidden = true; } });
  $('preview').onerror = () => { clearPhoto(); setErr($('formError'), 'Не удалось открыть изображение. Попробуйте другое фото.'); };
  document.querySelectorAll('[data-example]').forEach((b) => (b.onclick = () => {
    const x = EXAMPLES[b.dataset.example];
    if (st.editingId) endEdit();
    clearPhoto(); setTab(false);
    fillForm({ ...x, is_test: true });
    $('nutritionDetails').open = true;
    setErr($('formError'), '');
    toast('Учебный пример заполнен');
  }));
  $('analyze').onclick = onAnalyze;
  $('cancelEdit').onclick = () => { endEdit(); resetCheckPage(); };
  $('addCustom').onclick = addCustom;
  $('customTerm').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } };
  $('save').onclick = onSave;
  $('newCheck').onclick = () => { resetCheckPage(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  $('voteUp').onclick = () => vote('helpful');
  $('voteDown').onclick = () => vote('not_helpful');
  $('missedBtn').onclick = onMissed;
  $('metricFilter').onchange = renderPersonal;
  $('teamFilter').onchange = loadTeam;
  $('teamRefresh').onclick = loadTeam;
  $('export').onclick = exportEvents;
  $('sheetsExport').onclick = onSheetsExport;
  $('sheetsJournal').ontoggle = () => { if ($('sheetsJournal').open) loadExportLog(); };
  window.addEventListener('hashchange', () => { if (!$('shell').hidden) routeFromHash(); });
}

async function main() {
  bind();
  if (!api.configured || !api.init()) { show('setup'); return; }
  api.auth.onSignedOut(leave);
  setAuthMode(false);
  try {
    const s = await api.auth.session();
    if (s) await enter(s); else show('auth');
  } catch { show('auth'); }
}

main();
