// Слой доступа к данным (Supabase). Весь обмен с базой — только здесь.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

export const configured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
let sb = null;

export function init() {
  if (!configured || !window.supabase) return false;
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  return true;
}

export class ApiError extends Error {}

function friendly(e) {
  const msg = String(e?.message || e || '');
  const code = e?.code;
  if (/failed to fetch|network|load failed/i.test(msg)) return 'Нет связи с сервером. Проверьте подключение и повторите.';
  if (/invalid login credentials/i.test(msg)) return 'Неверный email или пароль.';
  if (/already registered|already been registered/i.test(msg)) return 'Этот email уже зарегистрирован. Войдите.';
  if (/email not confirmed/i.test(msg)) return 'Подтвердите email по ссылке из письма и войдите снова.';
  if (/rate limit|too many/i.test(msg)) return 'Слишком много попыток. Подождите минуту и повторите.';
  if (/password/i.test(msg) && /(least|short|weak)/i.test(msg)) return 'Пароль слишком простой или короткий (минимум 8 символов).';
  if (code === '42501' || /row-level security|permission denied/i.test(msg)) return 'Нет доступа к этим данным.';
  if (code === '23514') return 'Данные не прошли проверку на сервере. Проверьте значения.';
  if (code === '23505') return 'Такая запись уже есть.';
  if (/jwt|not authenticated/i.test(msg)) return 'Сессия истекла. Войдите снова.';
  return 'Не удалось выполнить действие: ' + msg;
}

function unwrap({ data, error }) {
  if (error) { const err = new ApiError(friendly(error)); err.code = error.code; throw err; }
  return data;
}

const guard = async (p) => {
  try { return unwrap(await p); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(friendly(e)); }
};

export const auth = {
  async session() { const { data } = await sb.auth.getSession(); return data.session; },
  async signIn(email, password) { const d = await guard(sb.auth.signInWithPassword({ email, password })); return d.session; },
  async signUp(email, password) {
    const d = await guard(sb.auth.signUp({ email, password }));
    return { session: d.session, needsConfirm: !d.session };
  },
  signOut: () => guard(sb.auth.signOut()),
  onSignedOut(cb) { sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') cb(); }); },
};

export const profile = {
  // Админ по политике RLS видит ВСЕ профили, поэтому без фильтра по id запрос вернул бы много строк
  // (и maybeSingle() завершился бы ошибкой). Всегда спрашиваем только свой профиль.
  async role(userId) { const d = await guard(sb.from('profiles').select('role').eq('id', userId).maybeSingle()); return d?.role || 'user'; },
};

export const settings = {
  get: () => guard(sb.from('user_settings').select('selected, custom_terms').maybeSingle()),
  save: (s) => guard(sb.from('user_settings').upsert({ selected: s.selected, custom_terms: s.custom_terms, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })),
};

const CHECK_FIELDS = ['name', 'composition', 'selected', 'custom_terms', 'nutrition', 'portion', 'is_test', 'findings', 'verdict', 'duration_ms', 'source', 'ocr_ms', 'ocr_edit_ratio'];
const pick = (row) => Object.fromEntries(CHECK_FIELDS.filter((k) => k in row).map((k) => [k, row[k]]));

export const checks = {
  create: (row) => guard(sb.from('checks').insert({ ...pick(row), saved: false }).select().single()),
  list: () => guard(sb.from('checks').select('*').eq('saved', true).order('saved_at', { ascending: false }).limit(1000)),
  save: (id) => guard(sb.from('checks').update({ saved: true }).eq('id', id).select().single()),
  update: (id, row) => guard(sb.from('checks').update(pick(row)).eq('id', id).select().single()),
  remove: (id) => guard(sb.from('checks').delete().eq('id', id)),
};

export const feedback = {
  forCheck: (checkId) => guard(sb.from('feedback').select('id, kind, term').eq('check_id', checkId)),
  async vote(checkId, kind) {
    const other = kind === 'helpful' ? 'not_helpful' : 'helpful';
    await guard(sb.from('feedback').delete().eq('check_id', checkId).eq('kind', other));
    const r = await sb.from('feedback').insert({ check_id: checkId, kind });
    if (r.error && r.error.code !== '23505') unwrap(r); // повторный голос того же вида — не ошибка
  },
  async report(checkId, kind, term) {
    const r = await sb.from('feedback').insert({ check_id: checkId, kind, term });
    if (r.error && r.error.code !== '23505') unwrap(r);
  },
};

const testFilter = (q, data) => (data === 'all' ? q : q.eq('is_test', data === 'test'));

export const admin = {
  metrics: (data) => guard(sb.rpc('admin_metrics', { p_data: data })),
  events: (data) => guard(testFilter(sb.from('events').select('id, check_id, user_id, type, is_test, at, duration_ms'), data).order('at', { ascending: false }).limit(100)),
  queue: () => guard(sb.from('feedback').select('id, check_id, user_id, kind, term, created_at, is_test').in('kind', ['wrong_match', 'missed']).eq('status', 'new').order('created_at', { ascending: true }).limit(200)),
  resolve: (id) => guard(sb.from('feedback').update({ status: 'done' }).eq('id', id)),
};

// Журнал выгрузок в Google Таблицы. Фильтр по user_id обязателен: администратор по RLS видит записи всех.
export const exportLog = {
  add: (row) => guard(sb.from('export_log').insert(row)),
  list: (userId) => guard(sb.from('export_log').select('at, status, total, added, updated, unchanged, duration_ms, error, spreadsheet_id').eq('user_id', userId).order('at', { ascending: false }).limit(10)),
  async spreadsheetId(userId) {
    const d = await guard(sb.from('export_log').select('spreadsheet_id').eq('user_id', userId).not('spreadsheet_id', 'is', null).order('at', { ascending: false }).limit(1));
    return d[0]?.spreadsheet_id || null;
  },
};
export const telegramLink = action_name => guard(sb.rpc('fc_tg_manage',{action_name}));
