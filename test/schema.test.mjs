import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, addUser, makeAdmin, as, insertCheck } from './db-helper.mjs';

let db, alice, bob, admin;
before(async () => {
  db = await createDb();
  alice = await addUser(db, 'alice@example.com');
  bob = await addUser(db, 'bob@example.com');
  admin = await addUser(db, 'admin@example.com');
  await makeAdmin(db, admin);
});

const rejects = (promise, re) => assert.rejects(promise, re);
const q = (uid, sql, params) => as(db, uid, () => db.query(sql, params));

test('новый пользователь получает профиль с ролью user', async () => {
  const r = await q(alice, 'select role from public.profiles');
  assert.deepEqual(r.rows, [{ role: 'user' }]);
});

test('пользователь не может сам стать админом', async () => {
  await rejects(q(alice, "update public.profiles set role='admin' where id=$1", [alice]), /permission denied/);
  await rejects(q(alice, "insert into public.profiles (id, role) values (gen_random_uuid(), 'admin')"), /permission denied/);
});

test('вставка проверки пишет события started+completed, сохранение — result_saved', async () => {
  const id = await insertCheck(db, alice, { name: 'Ev1' });
  await q(alice, 'update public.checks set saved = true where id=$1', [id]);
  const ev = await q(alice, 'select type, duration_ms from public.events where check_id=$1 order by at', [id]);
  assert.deepEqual(ev.rows.map((e) => e.type), ['analysis_started', 'analysis_completed', 'result_saved']);
  assert.equal(Number(ev.rows[1].duration_ms), 1.5);
});

test('повторное сохранение не создаёт дубль события', async () => {
  const id = await insertCheck(db, alice, { name: 'Dup' });
  await q(alice, 'update public.checks set saved = true where id=$1', [id]);
  await q(alice, 'update public.checks set saved = true where id=$1', [id]);
  const ev = await q(alice, "select count(*)::int n from public.events where check_id=$1 and type='result_saved'", [id]);
  assert.equal(ev.rows[0].n, 1);
});

test('сохранённую проверку нельзя вернуть в черновик', async () => {
  const id = await insertCheck(db, alice, { saved: true });
  await rejects(q(alice, 'update public.checks set saved=false where id=$1', [id]), /черновик/);
});

test('изменение пишет check_updated; смена имени без смены содержимого — тоже; удаление — check_deleted', async () => {
  const id = await insertCheck(db, alice, { name: 'Old', saved: true });
  await q(alice, "update public.checks set name='New' where id=$1", [id]);
  await q(alice, 'delete from public.checks where id=$1', [id]);
  const ev = await q(alice, 'select type from public.events where check_id=$1 order by at', [id]);
  assert.deepEqual(ev.rows.map((e) => e.type), ['analysis_started', 'analysis_completed', 'result_saved', 'check_updated', 'check_deleted']);
});

test('пользователь видит только свои проверки; чужую не прочитать, не изменить, не удалить', async () => {
  const id = await insertCheck(db, alice, { name: 'Secret', saved: true });
  assert.equal((await q(bob, 'select * from public.checks where id=$1', [id])).rows.length, 0);
  assert.equal((await q(bob, "update public.checks set name='hack' where id=$1 returning id", [id])).rows.length, 0);
  assert.equal((await q(bob, 'delete from public.checks where id=$1 returning id', [id])).rows.length, 0);
  assert.equal((await q(alice, 'select name from public.checks where id=$1', [id])).rows[0].name, 'Secret');
});

test('нельзя создать проверку от имени другого пользователя', async () => {
  await rejects(as(db, bob, () => db.query(
    `insert into public.checks (user_id, name, composition, selected, findings, verdict) values ($1,'x','молоко','{milk}','[]','ok')`, [alice])), /row-level security/);
});

test('нельзя сменить владельца проверки', async () => {
  const id = await insertCheck(db, alice);
  await q(alice, 'update public.checks set user_id=$2 where id=$1', [id, bob]).catch(() => {});
  const owner = await db.query('select user_id from public.checks where id=$1', [id]);
  assert.equal(owner.rows[0].user_id, alice);
});

test('события нельзя создавать, менять и удалять из клиента', async () => {
  const id = await insertCheck(db, alice);
  await rejects(q(alice, "insert into public.events (check_id,user_id,type,is_test) values ($1,$2,'result_saved',false)", [id, alice]), /permission denied/);
  await rejects(q(alice, "update public.events set type='result_saved'"), /permission denied/);
  await rejects(q(alice, 'delete from public.events'), /permission denied/);
});

test('пользователь видит только свои события, админ — все', async () => {
  const mine = await q(alice, 'select distinct user_id from public.events');
  assert.deepEqual(mine.rows.map((r) => r.user_id), [alice]);
  const all = await q(admin, 'select distinct user_id from public.events');
  assert.ok(all.rows.length >= 1 && all.rows.some((r) => r.user_id === alice));
});

test('админ не видит содержимое чужих проверок', async () => {
  const r = await q(admin, 'select * from public.checks');
  assert.equal(r.rows.length, 0);
});

test('анонимный клиент не имеет доступа ни к одной таблице', async () => {
  for (const t of ['checks', 'events', 'feedback', 'profiles', 'user_settings'])
    await rejects(as(db, null, () => db.query(`select * from public.${t}`)), /permission denied/);
  await rejects(as(db, null, () => db.query("select public.admin_metrics('all')")), /permission denied/);
});

test('ограничения БД отклоняют неверные данные при прямом запросе', async () => {
  const bad = [
    ['пустое имя', { name: '  ' }],
    ['имя > 100', { name: 'x'.repeat(101) }],
    ['порция 0', { portion: 0 }],
    ['порция 10001', { portion: 10001 }],
    ['неизвестное ограничение', { selected: ['hack'] }],
    ['нет ограничений', { selected: [], custom_terms: [] }],
    ['11 своих слов', { custom_terms: Array.from({ length: 11 }, (_, i) => 'слово' + i) }],
    ['кбжу > 100', { nutrition: { protein: 60, fat: 30, carbs: 30 } }],
    ['отрицательные ккал', { nutrition: { kcal: -5 } }],
    ['чужие ключи КБЖУ', { nutrition: { evil: 1 } }],
    ['вердикт', { verdict: 'maybe' }],
    ['findings не массив', { findings: { a: 1 } }],
    ['findings без items', { findings: [{ key: 'a', label: 'b' }] }],
    ['источник не из списка', { source: 'camera' }],
    ['ocr-поля у ручного ввода', { source: 'text', ocr_ms: 500 }],
    ['доля исправлений > 1', { source: 'photo', ocr_edit_ratio: 1.5 }],
    ['trace не boolean', { findings: [{ key: 'a', label: 'b', items: [{ text: 't', position: 1, trace: 'yes' }] }] }],
  ];
  for (const [label, over] of bad) await assert.rejects(insertCheck(db, alice, over), undefined, label);
});

test('настройки: только свои, upsert работает', async () => {
  await q(alice, "insert into public.user_settings (selected, custom_terms) values ('{sugar}', '{лук}') on conflict (user_id) do update set selected=excluded.selected");
  assert.equal((await q(bob, 'select * from public.user_settings')).rows.length, 0);
  assert.deepEqual((await q(alice, 'select selected from public.user_settings')).rows[0].selected, ['sugar']);
  await rejects(q(bob, 'insert into public.user_settings (user_id, selected) values ($1, $2)', [alice, ['milk']]), /row-level security/);
});

test('обратная связь: оценка только по своей проверке, копирует is_test, дубль не проходит', async () => {
  const id = await insertCheck(db, alice, { is_test: true, saved: true });
  await q(alice, "insert into public.feedback (check_id, kind) values ($1, 'helpful')", [id]);
  const row = (await q(alice, 'select is_test, status from public.feedback where check_id=$1', [id])).rows[0];
  assert.deepEqual(row, { is_test: true, status: 'new' });
  await rejects(q(alice, "insert into public.feedback (check_id, kind) values ($1, 'helpful')", [id]), /duplicate key/);
  await rejects(q(bob, "insert into public.feedback (check_id, kind) values ($1, 'helpful')", [id]), /row-level security/);
  await rejects(q(alice, "insert into public.feedback (check_id, kind) values ($1, 'wrong_match')", [id]), /check constraint/);
  await q(alice, "insert into public.feedback (check_id, kind, term) values ($1, 'wrong_match', 'сахар')", [id]);
});

test('очередь обращений: админ видит все и закрывает; пользователь не может менять статус', async () => {
  const id = await insertCheck(db, bob, { saved: true });
  await q(bob, "insert into public.feedback (check_id, kind, term) values ($1, 'missed', 'агава')", [id]);
  const queue = (await q(admin, "select id, user_id, status from public.feedback where kind in ('wrong_match','missed') and status='new'")).rows;
  assert.ok(queue.some((f) => f.user_id === bob) && queue.some((f) => f.user_id === alice));
  const fid = queue.find((f) => f.user_id === bob).id;
  assert.equal((await q(bob, "update public.feedback set status='done' where id=$1 returning id", [fid])).rows.length, 0);
  const done = (await q(admin, "update public.feedback set status='done', term='подмена' where id=$1 returning status, term, resolved_by", [fid])).rows[0];
  assert.equal(done.status, 'done');
  assert.equal(done.term, 'агава');
  assert.equal(done.resolved_by, admin);
});

test('смена is_test у проверки обновляет события и обращения', async () => {
  const id = await insertCheck(db, alice, { saved: true });
  await q(alice, "insert into public.feedback (check_id, kind) values ($1, 'not_helpful')", [id]);
  await q(alice, 'update public.checks set is_test = true where id=$1', [id]);
  const ev = await q(alice, 'select distinct is_test from public.events where check_id=$1', [id]);
  assert.deepEqual(ev.rows, [{ is_test: true }]);
  assert.equal((await q(alice, 'select is_test from public.feedback where check_id=$1', [id])).rows[0].is_test, true);
});

test('удаление проверки оставляет обращение без ссылки и событие check_deleted', async () => {
  const id = await insertCheck(db, alice, { saved: true });
  await q(alice, "insert into public.feedback (check_id, kind, term) values ($1,'missed','x1')", [id]);
  await q(alice, 'delete from public.checks where id=$1', [id]);
  const fb = await q(alice, "select check_id from public.feedback where term='x1'");
  assert.equal(fb.rows[0].check_id, null);
});

test('admin_metrics: только админ; расчёт и сверка с исходными записями', async () => {
  await rejects(q(alice, "select public.admin_metrics('all')"), /Только для администратора/);
  const m = (await q(admin, "select public.admin_metrics('all') m")).rows[0].m;
  assert.ok(m.attempts >= m.results && m.results >= m.saves);
  assert.equal(m.reconcile.expected_records, m.reconcile.actual_records, 'saved − deleted по событиям = записи в checks');
  // Сверка с исходными таблицами вручную
  const src = (await db.query(`select
      (select count(distinct check_id)::int from public.events where type='analysis_started') a,
      (select count(*)::int from public.checks where saved) recs,
      (select count(*)::int from public.checks where saved and verdict <> 'ok') flagged`)).rows[0];
  assert.equal(m.attempts, src.a);
  assert.equal(m.reconcile.actual_records, src.recs);
  assert.ok(m.top_terms.some((t) => t.term === 'сахар'));
  await rejects(q(admin, "select public.admin_metrics('weird')"), /Неизвестный тип данных/);
});

test('admin_metrics: разделение учебных и фактических данных', async () => {
  const test = (await q(admin, "select public.admin_metrics('test') m")).rows[0].m;
  const actual = (await q(admin, "select public.admin_metrics('actual') m")).rows[0].m;
  const all = (await q(admin, "select public.admin_metrics('all') m")).rows[0].m;
  assert.equal(test.attempts + actual.attempts, all.attempts);
});

test('распознавание фото: поля сохраняются, попадают в событие и в метрики', async () => {
  const before = (await q(admin, "select public.admin_metrics('all') m")).rows[0].m;
  const a = await insertCheck(db, alice, { source: 'photo', ocr_ms: 4200, ocr_edit_ratio: 0, saved: true });
  const b = await insertCheck(db, alice, { source: 'photo', ocr_ms: 6200, ocr_edit_ratio: 0.2, saved: true });
  await insertCheck(db, alice, { source: 'text', saved: true });
  const ev = await q(alice, "select meta from public.events where check_id=$1 and type='analysis_completed'", [b]);
  assert.deepEqual(ev.rows[0].meta, { verdict: 'avoid', source: 'photo', ocr_ms: 6200, ocr_edit_ratio: 0.2 });
  const after = (await q(admin, "select public.admin_metrics('all') m")).rows[0].m;
  assert.equal(after.photo_results - before.photo_results, 2);
  assert.equal(after.photo_edited - before.photo_edited, 1);
  assert.ok(after.avg_ocr_ms > 0 && after.avg_ocr_edit_ratio >= 0);
  assert.equal(a === b, false);
});

test('метрики распознавания считаются по исходным записям', async () => {
  const m = (await q(admin, "select public.admin_metrics('all') m")).rows[0].m;
  const src = (await db.query(`select count(*)::int n, count(*) filter (where ocr_edit_ratio > 0)::int edited,
      avg(ocr_ms) ms, avg(ocr_edit_ratio) ratio from public.checks where source = 'photo'`)).rows[0];
  assert.equal(m.photo_results, src.n);
  assert.equal(m.photo_edited, src.edited);
  assert.ok(Math.abs(m.avg_ocr_ms - Number(src.ms)) < 1e-6);
  assert.ok(Math.abs(m.avg_ocr_edit_ratio - Number(src.ratio)) < 1e-6);
});

test('роль читается по своему id: админ видит все профили, но свой запрос возвращает ровно одну строку', async () => {
  // Регрессия: приложение спрашивало «select role from profiles» без фильтра. У админа это все профили,
  // поэтому при двух и более пользователях maybeSingle() падал и админ молча становился «пользователем».
  const all = await q(admin, 'select id, role from public.profiles');
  assert.ok(all.rows.length > 1, 'админ видит несколько профилей');
  const mine = await q(admin, 'select role from public.profiles where id = $1', [admin]);
  assert.deepEqual(mine.rows, [{ role: 'admin' }]);
  const aliceRows = await q(alice, 'select id from public.profiles');
  assert.equal(aliceRows.rows.length, 1, 'обычный пользователь видит только свой профиль');
});

test('журнал выгрузок: пишет и читает только свои записи, изменить и удалить нельзя', async () => {
  await q(alice, "insert into public.export_log (status, total, added, spreadsheet_id) values ('ok', 2, 2, 'abcdefghij1234567890')");
  await q(bob, "insert into public.export_log (status, error) values ('error', 'Окно Google закрыто')");
  assert.deepEqual((await q(alice, 'select status, user_id from public.export_log')).rows, [{ status: 'ok', user_id: alice }]);
  assert.equal((await q(admin, 'select * from public.export_log')).rows.length, 2);
  await rejects(q(alice, "update public.export_log set added = 100"), /permission denied/);
  await rejects(q(alice, 'delete from public.export_log'), /permission denied/);
  await rejects(q(alice, "insert into public.export_log (status, user_id) values ('ok', $1)", [bob]), /permission denied/);
  await rejects(q(alice, "insert into public.export_log (status, at) values ('ok', now())"), /permission denied/);
  await rejects(q(null, 'select * from public.export_log'), /permission denied/);
});
