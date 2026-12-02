// Поднимает Postgres в памяти (PGlite), имитирует Supabase (схема auth, роли, auth.uid()) и применяет supabase/schema.sql.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const MOCK_SUPABASE = `
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create role anon nologin;
  create role authenticated nologin;
  grant usage on schema public, auth to anon, authenticated;
`;

export async function createDb() {
  const db = new PGlite();
  await db.exec(MOCK_SUPABASE);
  // Как в Supabase: по умолчанию новые таблицы доступны ролям API, дальше режет RLS и grant из schema.sql.
  await db.exec('alter default privileges in schema public grant all on tables to anon, authenticated;');
  await db.exec(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
  return db;
}

export async function addUser(db, email) {
  const id = randomUUID();
  await db.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
  return id;
}

export const makeAdmin = (db, id) => db.query("update public.profiles set role = 'admin' where id = $1", [id]);

/** Выполнить запрос от имени пользователя (роль authenticated + jwt sub) или анонимно (userId = null). */
export async function as(db, userId, fn) {
  await db.exec(`set role ${userId ? 'authenticated' : 'anon'}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? '']);
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
  }
}

export const sampleCheck = (over = {}) => ({
  name: 'Йогурт',
  composition: 'Молоко, сахар',
  selected: ['sugar', 'milk'],
  custom_terms: [],
  nutrition: { kcal: 95, protein: 3.5, fat: 2.5, carbs: 14.6, sugars: 12 },
  portion: 150,
  is_test: false,
  findings: [{ key: 'sugar', label: 'Добавленный сахар', items: [{ text: 'сахар', position: 2, trace: false }] }],
  verdict: 'avoid',
  duration_ms: 1.5,
  saved: false,
  source: 'text',
  ocr_ms: null,
  ocr_edit_ratio: null,
  ...over,
});

export async function insertCheck(db, userId, over = {}) {
  const c = sampleCheck(over);
  const r = await as(db, userId, () => db.query(
    `insert into public.checks (name, composition, selected, custom_terms, nutrition, portion, is_test, findings, verdict, duration_ms, saved, source, ocr_ms, ocr_edit_ratio)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [c.name, c.composition, c.selected, c.custom_terms, JSON.stringify(c.nutrition), c.portion, c.is_test, JSON.stringify(c.findings), c.verdict, c.duration_ms, c.saved, c.source, c.ocr_ms, c.ocr_edit_ratio]));
  return r.rows[0].id;
}
