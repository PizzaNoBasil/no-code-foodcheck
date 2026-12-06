import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, normalize } from '../public/analyzer.js';
import { validateCheckInput, ValidationError } from '../public/validate.js';

const run = (composition, selected, customTerms = []) => analyze({ composition, selected, customTerms });
const found = (r, key) => r.findings.find((f) => f.key === key).items.filter((i) => !i.trace).map((i) => i.text);

test('учебные примеры из прототипа v0.4 дают прежний результат', () => {
  const y = run('Молоко, клубника, глюкозный сироп, сухое молоко, закваска.', ['sugar', 'milk']);
  assert.deepEqual(found(y, 'sugar'), ['глюкозный сироп']);
  assert.deepEqual(found(y, 'milk'), ['молоко']);
  assert.equal(y.verdict, 'avoid');
  const o = run('Хлопья овсяные.', ['sugar', 'milk']);
  assert.equal(o.verdict, 'ok');
  const b = run('Овсяные хлопья, глюкозно-фруктозный сироп, мука пшеничная, сорбат калия.', ['sugar', 'wheat', 'preservatives']);
  assert.deepEqual(found(b, 'sugar'), ['глюкозно-фруктозный сироп']);
  assert.deepEqual(found(b, 'wheat'), ['пшеничная']);
  assert.deepEqual(found(b, 'preservatives'), ['сорбат']);
});

test('падежи и формы слов находятся (баг v0.4: «сахара», «молока»)', () => {
  assert.deepEqual(found(run('вода, сахара 5%', ['sugar']), 'sugar'), ['сахара']);
  assert.deepEqual(found(run('порошок молока, соль', ['milk']), 'milk'), ['молока']);
  assert.deepEqual(found(run('из муки пшеничной', ['wheat']), 'wheat'), ['пшеничной']);
  assert.deepEqual(found(run('экстракт чая, вода', ['caffeine']), 'caffeine'), ['чая']);
});

test('ложные срабатывания не возникают', () => {
  assert.equal(run('сахарозаменитель сорбит', ['sugar']).verdict, 'ok');
  assert.equal(run('регулятор кислотности молочная кислота', ['milk']).verdict, 'ok');
  assert.equal(run('сахарин', ['sugar']).verdict, 'ok');
  assert.equal(run('сливы сушёные', ['milk']).verdict, 'ok');
  assert.equal(run('сырой картофель', ['milk']).verdict, 'ok');
  assert.equal(run('глюкозамин', ['sugar']).verdict, 'ok');
  assert.equal(run('мясо, консервированный горошек', ['preservatives']).verdict, 'ok');
});

test('«без сахара» / «не содержит консервантов» не считаются совпадением', () => {
  assert.equal(run('Без добавления сахара. Вода, яблоки', ['sugar']).verdict, 'ok');
  assert.equal(run('Вода. Не содержит консервантов', ['preservatives']).verdict, 'ok');
});

test('отрицание в кавычках и со знаками перед формулировкой (баг команды, п. 2.7 чек-листа)', () => {
  for (const c of ['«Без добавления сахара. Вода, яблоки»', '«Не содержит сахар»', '"Не содержит сахар"', '- Не содержит сахар', '• Без сахара', '(без сахара)', '1) Не содержит сахар', 'Йогурт без сахара', 'Не   содержит   сахар'])
    assert.equal(run(c, ['sugar']).verdict, 'ok', c);
});

test('отрицание: перечисления, «отсутствует», «нет», «0%», «не является источником»', () => {
  assert.equal(run('Не содержит сахара, консервантов, красителей', ['sugar', 'preservatives']).verdict, 'ok');
  assert.equal(run('Не содержит сахара и молока', ['sugar', 'milk']).verdict, 'ok');
  assert.equal(run('Продукт не содержит: сахар, молоко', ['sugar', 'milk']).verdict, 'ok');
  for (const c of ['Сахар отсутствует', 'Сахара нет', 'Сахар (не содержит)', 'Вода, 0% сахара', 'Вода, 0 г сахара', 'Не является источником сахара', 'Не содержит добавленного сахара'])
    assert.equal(run(c, ['sugar']).verdict, 'ok', c);
});

test('отрицание не прячет настоящий ингредиент рядом (пропустить сахар хуже, чем поднять ложную тревогу)', () => {
  for (const c of ['Содержит сахар', 'Вода, сахар. Без консервантов', 'Вода, 0,5% сахара', 'Вода, сахар 0,5%', 'Вода, яблоки, без добавления красителей, сахар',
    'Вода (без сахара), сахар', 'Без сахара, но содержит сахар', 'Не содержит консервантов, содержит сахар', 'Не содержит консервантов. Содержит сахар',
    'Не содержит сахар и соль, яблоки, груши, вода, лимонный сок, мята, сахар', '«Вода, сахар»'])
    assert.equal(run(c, ['sugar']).verdict, 'avoid', c);
  assert.equal(run('Без сахара, но содержит сахарозаменители', ['sugar', 'sweeteners']).verdict, 'avoid');
});

test('«может содержать следы молока» — осторожно, а не «не подходит»', () => {
  const r = run('Мука, вода. Может содержать следы молока.', ['milk']);
  assert.equal(r.verdict, 'caution');
  assert.deepEqual(r.findings[0].items.map((i) => i.trace), [true]);
});

test('E-коды: разные написания, диапазоны консервантов и подсластителей', () => {
  assert.deepEqual(found(run('краситель, Е-202, E 211, е250', ['preservatives']), 'preservatives'), ['e202', 'e211', 'e250']);
  assert.equal(run('регулятор кислотности E330', ['preservatives']).verdict, 'ok');
  assert.equal(run('E270 молочная кислота', ['preservatives']).verdict, 'ok');
  assert.deepEqual(found(run('подсластитель (аспартам), Е951', ['sweeteners']), 'sweeteners').sort(), ['e951', 'подсластитель', 'аспартам'].sort());
});

test('позиция ингредиента считается с учётом скобок и префикса «Состав:»', () => {
  const r = run('Состав: вода, мука (пшеничная, ржаная), сахар', ['sugar']);
  assert.equal(r.findings[0].items[0].position, 3);
  assert.equal(run('Сахар, вода', ['sugar']).findings[0].items[0].position, 1);
});

test('свои слова пользователя', () => {
  const r = run('Вода, лук, соль', [], ['лук']);
  assert.deepEqual(r.findings[0].label, 'Свои слова');
  assert.equal(r.verdict, 'avoid');
});

test('шаблонные символы в своих словах не ломают поиск', () => {
  assert.equal(run('вода, соль', [], ['a.*b', '(x']).verdict, 'ok');
});

test('особенности распознанных этикеток: заглавные, О вместо 0, латинские «двойники», тире, десятичная запятая', () => {
  assert.equal(run('СОСТАВ: МОЛОКО, САХАР', ['milk', 'sugar']).verdict, 'avoid');
  assert.deepEqual(found(run('краситель, Е2О2, соль', ['preservatives']), 'preservatives'), ['e202']); // буква О вместо нуля
  assert.deepEqual(found(run('E2О2', ['preservatives']), 'preservatives'), ['e202']);
  assert.deepEqual(found(run('Е202а, соль', ['preservatives']), 'preservatives'), ['e202a']);
  assert.equal(run('еооо, соль', ['preservatives']).verdict, 'ok'); // не код
  assert.deepEqual(found(run('вода, caxap, соль', ['sugar']), 'sugar'), ['сахар']); // латиница вместо кириллицы
  assert.deepEqual(found(run('Moлoкo, соль', ['milk']), 'milk'), ['молоко']);
  assert.equal(run('sugar, milk', ['sugar', 'milk']).verdict, 'ok'); // английский текст не искажается и не ищется
  assert.deepEqual(found(run('глюкозно–фруктозный сироп', ['sugar']), 'sugar'), ['глюкозно-фруктозный сироп']); // длинное тире
  assert.equal(run('вода, соль 1,5%, сахар', ['sugar']).findings[0].items[0].position, 3); // десятичная запятая не делит ингредиенты
});

test('«краситель сахарный колор» (карамель E150) не считается добавленным сахаром, а «сахар» рядом — считается', () => {
  const r = run('вода, сахар, краситель сахарный колор IV (Е150d), кофеин', ['sugar']);
  assert.deepEqual(found(r, 'sugar'), ['сахар']);
  assert.equal(run('вода, краситель сахарный колор IV', ['sugar']).verdict, 'ok');
});

test('нормализация', () => {
  assert.equal(normalize('Ёж  Е-202'), 'еж e202');
  assert.equal(normalize('сёмга'), 'семга');
});

test('валидация: пустой ввод, нет букв, нет ограничений, КБЖУ, порция', () => {
  const ok = { name: 'Йогурт', composition: 'молоко, сахар', selected: ['sugar'], nutrition: { kcal: 95, protein: 3.5, fat: 2.5, carbs: 14.6 }, portion: 150 };
  assert.equal(validateCheckInput(ok).portion, 150);
  const fails = (over, msg) => assert.throws(() => validateCheckInput({ ...ok, ...over }), (e) => e instanceof ValidationError && msg.test(e.message));
  fails({ name: '  ' }, /название/);
  fails({ composition: '' }, /состав/);
  fails({ composition: '123 456' }, /текст ингредиентов/);
  fails({ selected: [] }, /хотя бы одно/);
  fails({ selected: ['nope'] }, /Неизвестное/);
  fails({ nutrition: { kcal: -1 } }, /ккал/);
  fails({ nutrition: { protein: 60, fat: 30, carbs: 30 } }, /не могут превышать 100/);
  fails({ nutrition: { carbs: 10, sugars: 20 } }, /Сахара/);
  fails({ portion: 0 }, /порции/);
  fails({ portion: 'abc' }, /порции/);
  fails({ name: 'x'.repeat(101) }, /100/);
  fails({ custom_terms: Array.from({ length: 11 }, (_, i) => 'w' + i) }, /10/);
});
