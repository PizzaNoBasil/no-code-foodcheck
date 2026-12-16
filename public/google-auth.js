// Разрешение Google на запись в таблицу (Google Identity Services, «token model»).
// Токен живёт только в памяти вкладки: не сохраняется и не отправляется никуда, кроме Google.
import { SheetsError } from './sheets.js';

// drive.file — доступ только к файлам, которые создало само приложение; остальной Google Диск не виден.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SRC = 'https://accounts.google.com/gsi/client';

let loading = null;
let token = null;
let expiresAt = 0;

const ready = () => Boolean(window.google?.accounts?.oauth2);

export function loadGoogle() {
  if (ready()) return Promise.resolve();
  loading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loading = null; s.remove(); reject(new SheetsError('Не удалось загрузить вход Google. Проверьте интернет или блокировщик рекламы.', { code: 'network' })); };
    document.head.append(s);
  });
  return loading;
}

export function forgetToken() { token = null; expiresAt = 0; }

/** Вызывать прямо из обработчика клика: иначе браузер заблокирует окно Google. */
export function getToken(clientId) {
  if (token && Date.now() < expiresAt) return Promise.resolve(token);
  if (!ready()) {
    loadGoogle().catch(() => {});
    return Promise.reject(new SheetsError('Вход Google ещё не загрузился. Подождите пару секунд и повторите.', { code: 'network' }));
  }
  return new Promise((resolve, reject) => {
    const fail = (message) => reject(new SheetsError(message, { code: 'denied' }));
    const tc = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (r) => {
        if (r.error || !window.google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return fail('Доступ к Google Таблицам не разрешён. Выгрузка отменена.');
        token = r.access_token;
        expiresAt = Date.now() + (Number(r.expires_in) - 60) * 1000;
        resolve(token);
      },
      error_callback: (e) => fail(e?.type === 'popup_failed_to_open'
        ? 'Браузер заблокировал окно Google. Разрешите всплывающие окна и повторите.'
        : 'Окно Google закрыто без разрешения. Выгрузка отменена.'),
    });
    tc.requestAccessToken();
  });
}
