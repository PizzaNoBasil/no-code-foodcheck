// Публичные параметры проекта Supabase (Project Settings → API).
// Publishable (anon) key рассчитан на публикацию в браузере: доступ к данным ограничивают политики RLS из supabase/schema.sql.
// НИКОГДА не вставляйте сюда secret / service_role key.
export const SUPABASE_URL = 'https://lmnyjxcvdficohezzlxy.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_VZrBach5T_pdb2h4oHh3hA_pCYXCwdA';

// Выгрузка в Google Таблицы: OAuth Client ID (тип «Web application») из Google Cloud Console.
// Это публичный идентификатор, не секрет; client secret сюда не нужен. Пусто — кнопка выгрузки скрыта.
export const GOOGLE_CLIENT_ID = '826504117687-nksp1ru0mii26k6e145ripace05qa22t.apps.googleusercontent.com';
// Имя бота из BotFather без @. Оставьте пустым до запуска. Токен сюда не вставляйте.
export const TELEGRAM_BOT_USERNAME = 'FoodCheck_KBZHU_bot';
