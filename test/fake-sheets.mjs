// Поддельный Google Sheets API в памяти: только те запросы, которые делает public/sheets.js.
export function fakeGoogle() {
  const books = new Map(); // id → Map(название листа → строки)
  const urls = [];
  let writes = 0, seq = 0, failure = null;
  const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
  const title = (a1) => a1.slice(1, a1.lastIndexOf("'"));

  async function handle(method, url, body) {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.slice('/v4/spreadsheets'.length));
    if (method === 'POST' && path === '') {
      const id = 'sheet-' + String(++seq).padStart(8, '0');
      const s = body.sheets[0];
      books.set(id, new Map([[s.properties.title, [s.data[0].rowData[0].values.map((v) => v.userEnteredValue.stringValue)]]]));
      writes++;
      return reply(200, { spreadsheetId: id });
    }
    const [, id, rest = ''] = path.match(/^\/([^/:]+)(.*)$/);
    const book = books.get(id);
    if (!book) return reply(404, { error: { message: 'Requested entity was not found.' } });
    if (method === 'GET' && rest === '') return reply(200, { sheets: [...book.keys()].map((t) => ({ properties: { title: t } })) });
    if (rest === ':batchUpdate') { book.set(body.requests[0].addSheet.properties.title, []); return reply(200, {}); }
    if (rest === '/values:batchUpdate') {
      for (const d of body.data) book.get(title(d.range))[Number(d.range.split('!A')[1]) - 1] = d.values[0];
      writes++;
      return reply(200, {});
    }
    const rows = book.get(title(rest.slice('/values/'.length)));
    if (method === 'GET') return reply(200, rows.length ? { values: rows.map((r) => [...r]) } : {});
    if (method === 'PUT') rows.splice(0, 1, ...body.values);
    else rows.push(...body.values);
    writes++;
    return reply(200, {});
  }

  return {
    async fetch(url, { method, body }) {
      urls.push(url);
      const f = failure && url.includes(failure.match) ? failure : null;
      if (f) failure = null;
      if (f && f.how !== 'lost') return reply(f.how, { error: { message: 'boom' } });
      const res = await handle(method, url, body && JSON.parse(body));
      if (f) throw new TypeError('Failed to fetch'); // запись выполнена, ответ не дошёл
      return res;
    },
    failNext: (match, how) => (failure = { match, how }),
    rows: (id, t = 'Составы') => books.get(id).get(t),
    rename: (id, from, to) => { const b = books.get(id); b.set(to, b.get(from)); b.delete(from); },
    count: () => books.size,
    writes: () => writes,
    urls: () => urls,
  };
}
