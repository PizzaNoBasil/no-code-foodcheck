-- FoodCheck AI — схема данных для Supabase (Postgres).
-- Запуск: Supabase Dashboard → SQL Editor → вставить файл целиком → Run. Скрипт можно запускать повторно.
--
-- Модель доступа:
--   * пользователь видит и меняет только свои проверки, настройки и обращения (RLS);
--   * события (events) пользователь создать не может — их пишут триггеры при действиях с checks;
--   * роль admin выдаётся только вручную (см. README) и даёт: агрегированные метрики, журнал событий,
--     очередь обращений. Тексты составов и названия продуктов других людей админ НЕ видит.

-- ───────────────────────── Таблицы ─────────────────────────

create table if not exists public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  role       text not null default 'user' check (role in ('user', 'admin')),
  created_at timestamptz not null default now()
);

create table if not exists public.user_settings (
  user_id      uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  selected     text[] not null default '{sugar,milk}',
  custom_terms text[] not null default '{}',
  updated_at   timestamptz not null default now()
);

-- Проверка входных значений на стороне БД (дублирует проверки в браузере: защита от прямых запросов к API).
create or replace function public.valid_terms(t text[]) returns boolean
language sql immutable as $$
  select cardinality(t) <= 10
     and not exists (select 1 from unnest(t) x where x is null or char_length(x) not between 1 and 40 or left(x, 1) = '!');
$$;

create or replace function public.valid_selected(t text[]) returns boolean
language sql immutable as $$
  select t <@ array['sugar','milk','preservatives','sweeteners','wheat','gluten','caffeine','spicy']::text[]
     and cardinality(t) <= 8;
$$;

create or replace function public.valid_nutrition(n jsonb) returns boolean
language plpgsql immutable as $$
declare k text; v jsonb; maxv numeric; s numeric := 0;
begin
  if jsonb_typeof(n) <> 'object' then return false; end if;
  for k, v in select * from jsonb_each(n) loop
    if k not in ('kcal', 'protein', 'fat', 'carbs', 'sugars') then return false; end if;
    if jsonb_typeof(v) = 'null' then continue; end if;
    if jsonb_typeof(v) <> 'number' then return false; end if;
    maxv := case when k = 'kcal' then 1000 else 100 end;
    if (v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric > maxv then return false; end if;
    if k in ('protein', 'fat', 'carbs') then s := s + (v #>> '{}')::numeric; end if;
  end loop;
  return s <= 100.5;
end $$;

create or replace function public.valid_findings(f jsonb) returns boolean
language plpgsql immutable as $$
declare e jsonb; i jsonb;
begin
  if jsonb_typeof(f) is distinct from 'array' or jsonb_array_length(f) > 12 then return false; end if;
  for e in select * from jsonb_array_elements(f) loop
    if jsonb_typeof(e) is distinct from 'object'
       or jsonb_typeof(e -> 'key') is distinct from 'string'
       or jsonb_typeof(e -> 'label') is distinct from 'string'
       or jsonb_typeof(e -> 'items') is distinct from 'array'
       or jsonb_array_length(e -> 'items') > 100 then
      return false;
    end if;
    for i in select * from jsonb_array_elements(e -> 'items') loop
      if jsonb_typeof(i) is distinct from 'object'
         or jsonb_typeof(i -> 'text') is distinct from 'string'
         or jsonb_typeof(i -> 'trace') is distinct from 'boolean'
         or jsonb_typeof(i -> 'position') is distinct from 'number' then
        return false;
      end if;
    end loop;
  end loop;
  return true;
end $$;

create table if not exists public.checks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name         text not null check (char_length(btrim(name)) between 1 and 100),
  composition  text not null check (char_length(btrim(composition)) between 1 and 4000),
  selected     text[] not null check (public.valid_selected(selected)),
  custom_terms text[] not null default '{}' check (public.valid_terms(custom_terms)),
  nutrition    jsonb not null default '{}' check (public.valid_nutrition(nutrition)),
  portion      numeric not null default 100 check (portion between 1 and 10000),
  is_test      boolean not null default false,      -- учебная запись
  findings     jsonb not null check (public.valid_findings(findings) and octet_length(findings::text) < 50000),
  verdict      text not null check (verdict in ('ok', 'caution', 'avoid')),
  duration_ms  numeric not null default 0 check (duration_ms >= 0 and duration_ms < 600000),
  source         text not null default 'text' check (source in ('text', 'photo')),  -- откуда состав: введён вручную или распознан с фото
  ocr_ms         numeric check (ocr_ms >= 0 and ocr_ms < 600000),                     -- время распознавания фото
  ocr_edit_ratio numeric check (ocr_edit_ratio >= 0 and ocr_edit_ratio <= 1),         -- доля символов, исправленных пользователем после распознавания
  saved        boolean not null default false,      -- false = черновик результата, true = сохранено в истории
  created_at   timestamptz not null default now(),
  saved_at     timestamptz,
  updated_at   timestamptz not null default now(),
  check (selected <> '{}' or custom_terms <> '{}')
);
-- Для проектов, созданных до добавления распознавания фото (безопасно запускать повторно).
alter table public.checks add column if not exists source text not null default 'text' check (source in ('text', 'photo'));
alter table public.checks add column if not exists ocr_ms numeric check (ocr_ms >= 0 and ocr_ms < 600000);
alter table public.checks add column if not exists ocr_edit_ratio numeric check (ocr_edit_ratio >= 0 and ocr_edit_ratio <= 1);
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'checks_ocr_only_photo') then
    alter table public.checks add constraint checks_ocr_only_photo
      check (source = 'photo' or (ocr_ms is null and ocr_edit_ratio is null));
  end if;
end $$;
create index if not exists checks_user_saved_idx on public.checks (user_id, saved, saved_at desc);

create table if not exists public.events (
  id          uuid primary key default gen_random_uuid(),
  check_id    uuid not null,                          -- без FK: событие остаётся после удаления проверки
  user_id     uuid not null,
  type        text not null check (type in ('analysis_started', 'analysis_completed', 'result_saved', 'check_updated', 'check_deleted')),
  is_test     boolean not null,
  at          timestamptz not null default clock_timestamp(),
  duration_ms numeric,
  meta        jsonb not null default '{}'
);
create index if not exists events_type_idx on public.events (type, at desc);
create index if not exists events_check_idx on public.events (check_id);

create table if not exists public.feedback (
  id          uuid primary key default gen_random_uuid(),
  check_id    uuid references public.checks (id) on delete set null,
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind        text not null check (kind in ('helpful', 'not_helpful', 'wrong_match', 'missed')),
  term        text,
  status      text not null default 'new' check (status in ('new', 'done')),
  is_test     boolean not null default false,        -- копируется из проверки триггером
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid,
  check ((kind in ('helpful', 'not_helpful') and term is null)
      or (kind in ('wrong_match', 'missed') and term is not null and char_length(btrim(term)) between 1 and 60))
);
create unique index if not exists feedback_unique_idx on public.feedback (check_id, user_id, kind, coalesce(term, ''));
create index if not exists feedback_status_idx on public.feedback (status, created_at desc);

-- Журнал выгрузок в Google Таблицы (ДЗ №3): успехи, ошибки, повторы. Составы и названия сюда не пишутся.
create table if not exists public.export_log (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  at             timestamptz not null default clock_timestamp(),
  status         text not null check (status in ('ok', 'error')),
  total          int not null default 0 check (total between 0 and 1000),
  added          int not null default 0 check (added between 0 and 1000),
  updated        int not null default 0 check (updated between 0 and 1000),
  unchanged      int not null default 0 check (unchanged between 0 and 1000),
  duration_ms    numeric check (duration_ms >= 0 and duration_ms < 600000),
  error          text check (char_length(error) <= 300),
  spreadsheet_id text check (spreadsheet_id ~ '^[A-Za-z0-9_-]{10,100}$')
);
create index if not exists export_log_user_idx on public.export_log (user_id, at desc);

-- ───────────────────────── Функции и триггеры ─────────────────────────

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id) values (new.id) on conflict do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

create or replace function public.checks_before() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    new.user_id := old.user_id;
    new.created_at := old.created_at;
    if old.saved and not new.saved then
      raise exception 'Сохранённую проверку нельзя вернуть в черновик' using errcode = 'check_violation';
    end if;
    new.saved_at := case when new.saved and not old.saved then now() else old.saved_at end;
  else
    new.saved_at := case when new.saved then now() else null end;
  end if;
  return new;
end $$;
drop trigger if exists checks_before_trg on public.checks;
create trigger checks_before_trg before insert or update on public.checks for each row execute function public.checks_before();

-- События пишутся только здесь: клиент не может их подделать.
create or replace function public.checks_after() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into events (check_id, user_id, type, is_test, duration_ms, meta) values
      (new.id, new.user_id, 'analysis_started', new.is_test, null, '{}'),
      (new.id, new.user_id, 'analysis_completed', new.is_test, new.duration_ms,
       jsonb_build_object('verdict', new.verdict, 'source', new.source, 'ocr_ms', new.ocr_ms, 'ocr_edit_ratio', new.ocr_edit_ratio));
    if new.saved then
      insert into events (check_id, user_id, type, is_test) values (new.id, new.user_id, 'result_saved', new.is_test);
    end if;
  elsif tg_op = 'UPDATE' then
    if new.is_test is distinct from old.is_test then
      update events set is_test = new.is_test where check_id = new.id;
      update feedback set is_test = new.is_test where check_id = new.id;
    end if;
    if new.saved and not old.saved then
      insert into events (check_id, user_id, type, is_test) values (new.id, new.user_id, 'result_saved', new.is_test);
    elsif old.saved and (new.name, new.composition, new.selected, new.custom_terms, new.nutrition, new.portion, new.is_test, new.findings)
          is distinct from (old.name, old.composition, old.selected, old.custom_terms, old.nutrition, old.portion, old.is_test, old.findings) then
      insert into events (check_id, user_id, type, is_test) values (new.id, new.user_id, 'check_updated', new.is_test);
    end if;
  elsif tg_op = 'DELETE' then
    insert into events (check_id, user_id, type, is_test) values (old.id, old.user_id, 'check_deleted', old.is_test);
    return old;
  end if;
  return new;
end $$;
drop trigger if exists checks_after_trg on public.checks;
create trigger checks_after_trg after insert or update or delete on public.checks for each row execute function public.checks_after();

create or replace function public.feedback_before() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.user_id := coalesce(new.user_id, auth.uid());
    new.status := 'new';
    new.resolved_at := null;
    new.resolved_by := null;
    new.is_test := coalesce((select c.is_test from public.checks c where c.id = new.check_id), false);
    if new.term is not null then new.term := btrim(new.term); end if;
  else
    -- менять можно только статус обработки (и is_test из триггера checks)
    new.id := old.id; new.user_id := old.user_id;
    if new.check_id is not null then new.check_id := old.check_id; end if;  -- допустимо только обнуление (FK on delete set null)
    new.kind := old.kind; new.term := old.term; new.created_at := old.created_at;
    if new.status = 'done' and old.status <> 'done' then
      new.resolved_at := now(); new.resolved_by := auth.uid();
    elsif new.status = 'new' then
      new.resolved_at := null; new.resolved_by := null;
    else
      new.resolved_at := old.resolved_at; new.resolved_by := old.resolved_by;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists feedback_before_trg on public.feedback;
create trigger feedback_before_trg before insert or update on public.feedback for each row execute function public.feedback_before();

-- ───────────────────────── Права доступа (RLS) ─────────────────────────

alter table public.profiles      enable row level security;
alter table public.user_settings enable row level security;
alter table public.checks        enable row level security;
alter table public.events        enable row level security;
alter table public.feedback      enable row level security;
alter table public.export_log    enable row level security;

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated using (id = auth.uid() or public.is_admin());

drop policy if exists settings_own on public.user_settings;
create policy settings_own on public.user_settings for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists checks_select on public.checks;
drop policy if exists checks_insert on public.checks;
drop policy if exists checks_update on public.checks;
drop policy if exists checks_delete on public.checks;
create policy checks_select on public.checks for select to authenticated using (user_id = auth.uid());
create policy checks_insert on public.checks for insert to authenticated with check (user_id = auth.uid());
create policy checks_update on public.checks for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy checks_delete on public.checks for delete to authenticated using (user_id = auth.uid());

-- events: только чтение (своих или всех для admin); записи INSERT/UPDATE/DELETE политикой не разрешены.
drop policy if exists events_select on public.events;
create policy events_select on public.events for select to authenticated using (user_id = auth.uid() or public.is_admin());

drop policy if exists feedback_select on public.feedback;
drop policy if exists feedback_insert on public.feedback;
drop policy if exists feedback_update on public.feedback;
drop policy if exists feedback_delete on public.feedback;
create policy feedback_select on public.feedback for select to authenticated using (user_id = auth.uid() or public.is_admin());
create policy feedback_insert on public.feedback for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from public.checks c where c.id = check_id and c.user_id = auth.uid()));
create policy feedback_update on public.feedback for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy feedback_delete on public.feedback for delete to authenticated using (user_id = auth.uid() and status = 'new');

-- export_log: свои записи пишет и читает пользователь, администратор читает все; изменить или удалить нельзя.
drop policy if exists export_log_select on public.export_log;
drop policy if exists export_log_insert on public.export_log;
create policy export_log_select on public.export_log for select to authenticated using (user_id = auth.uid() or public.is_admin());
create policy export_log_insert on public.export_log for insert to authenticated with check (user_id = auth.uid());

revoke all on public.profiles, public.user_settings, public.checks, public.events, public.feedback, public.export_log from anon, authenticated;
grant select on public.export_log to authenticated;
-- без id, user_id и at: их всегда ставит база
grant insert (status, total, added, updated, unchanged, duration_ms, error, spreadsheet_id) on public.export_log to authenticated;
grant select on public.profiles to authenticated;
grant select, insert, update on public.user_settings to authenticated;
grant select, insert, update, delete on public.checks to authenticated;
grant select on public.events to authenticated;
grant select, insert, update, delete on public.feedback to authenticated;

-- ───────────────────────── Метрики для администратора ─────────────────────────

create or replace function public._flt(p_is_test boolean, p text) returns boolean
language sql immutable as $$ select p = 'all' or p_is_test = (p = 'test') $$;

-- p_data: 'actual' (фактические) | 'test' (учебные) | 'all'
create or replace function public.admin_metrics(p_data text default 'actual') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_attempts int; v_results int; v_flagged int; v_avg numeric; v_users int;
  v_saves int; v_deletes int; v_expected int; v_records int; v_updates int;
  v_helpful int; v_votes int; v_reports int; v_ret int; v_base int;
  v_photo int; v_photo_edited int; v_ocr_ms numeric; v_ocr_ratio numeric;
  v_terms jsonb; v_restr jsonb;
begin
  if not public.is_admin() then
    raise exception 'Только для администратора' using errcode = '42501';
  end if;
  if p_data not in ('actual', 'test', 'all') then
    raise exception 'Неизвестный тип данных' using errcode = '22023';
  end if;

  select count(distinct check_id), count(distinct user_id) into v_attempts, v_users
    from events where type = 'analysis_started' and public._flt(is_test, p_data);
  select count(distinct check_id), count(distinct check_id) filter (where meta ->> 'verdict' <> 'ok'), avg(duration_ms)
    into v_results, v_flagged, v_avg
    from events where type = 'analysis_completed' and public._flt(is_test, p_data);
  select count(distinct check_id), count(distinct check_id) filter (where (meta ->> 'ocr_edit_ratio')::numeric > 0),
         avg((meta ->> 'ocr_ms')::numeric), avg((meta ->> 'ocr_edit_ratio')::numeric)
    into v_photo, v_photo_edited, v_ocr_ms, v_ocr_ratio
    from events where type = 'analysis_completed' and meta ->> 'source' = 'photo' and public._flt(is_test, p_data);
  select count(distinct check_id) into v_saves from events where type = 'result_saved' and public._flt(is_test, p_data);
  select count(distinct check_id) into v_deletes from events where type = 'check_deleted' and public._flt(is_test, p_data);
  select count(*) into v_updates from events where type = 'check_updated' and public._flt(is_test, p_data);
  select count(*) into v_expected from (
    select check_id from events where type = 'result_saved' and public._flt(is_test, p_data)
    except
    select check_id from events where type = 'check_deleted' and public._flt(is_test, p_data)) q;
  select count(*) into v_records from checks where saved and public._flt(is_test, p_data);

  select count(distinct check_id) filter (where kind = 'helpful'),
         count(distinct check_id) filter (where kind in ('helpful', 'not_helpful')),
         count(distinct check_id) filter (where kind in ('wrong_match', 'missed'))
    into v_helpful, v_votes, v_reports
    from feedback where public._flt(is_test, p_data);

  select count(*) filter (where days >= 2), count(*) into v_ret, v_base from (
    select user_id, count(distinct (saved_at at time zone 'UTC')::date) as days
      from checks where saved and public._flt(is_test, p_data) group by user_id) q;

  select coalesce(jsonb_agg(jsonb_build_object('term', term, 'n', n) order by n desc, term), '[]'::jsonb) into v_terms from (
    select item ->> 'text' as term, count(distinct c.id) as n
      from checks c, jsonb_array_elements(c.findings) f, jsonb_array_elements(f -> 'items') item
     where c.saved and public._flt(c.is_test, p_data) and not coalesce((item ->> 'trace')::boolean, false)
     group by 1 order by 2 desc, 1 limit 10) q;

  select coalesce(jsonb_agg(jsonb_build_object('key', k, 'n', n) order by n desc, k), '[]'::jsonb) into v_restr from (
    select key as k, count(*) as n from checks c, unnest(c.selected) key
     where c.saved and public._flt(c.is_test, p_data) group by key) q;

  return jsonb_build_object(
    'attempts', v_attempts, 'results', v_results, 'avg_duration_ms', v_avg, 'active_users', v_users,
    'photo_results', v_photo, 'photo_edited', v_photo_edited, 'avg_ocr_ms', v_ocr_ms, 'avg_ocr_edit_ratio', v_ocr_ratio,
    'flagged', v_flagged, 'saves', v_saves, 'deletes', v_deletes, 'updates', v_updates,
    'helpful', v_helpful, 'votes', v_votes, 'reports', v_reports,
    'returned_users', v_ret, 'saving_users', v_base,
    'top_terms', v_terms, 'top_restrictions', v_restr,
    'reconcile', jsonb_build_object('expected_records', v_expected, 'actual_records', v_records)
  );
end $$;

revoke all on function public.admin_metrics(text), public.is_admin(), public._flt(boolean, text) from public, anon;
grant execute on function public.admin_metrics(text), public.is_admin() to authenticated;
grant execute on function public._flt(boolean, text) to authenticated;
revoke all on function public.checks_before(), public.checks_after(), public.feedback_before(), public.handle_new_user() from public, anon, authenticated;
