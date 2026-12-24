const fields = { 日期: 'date', 写作字数: 'number', 写作用时: 'rich_text', 置顶语录: 'rich_text' };

const readText = property => (property?.rich_text ?? [])
  .map(part => part.plain_text ?? part.text?.content ?? '').join('');

async function notion(path, token, body) {
  const response = await fetch('https://api.notion.com/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      'Notion-Version': '2025-09-03',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const message = {
      401: 'Notion Token 无效。',
      403: '请确认 Notion 集成有读取权限。',
      404: '找不到每日记录数据库。请检查数据库 ID，并将数据库连接到此集成。',
      429: 'Notion 请求过于频繁，请稍后刷新。',
    }[response.status] ?? data?.message ?? '读取 Notion 失败。';
    throw new Error(message);
  }
  return response.json();
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: '只支持 GET。' });
  }
  const year = req.query?.year;
  if (typeof year !== 'string' || !/^(19|20)\d{2}$/.test(year)) {
    return res.status(400).json({ error: '年份格式有误。' });
  }

  const token = process.env.NOTION_TOKEN?.trim();
  const databaseId = process.env.NOTION_DATABASE_ID?.trim();
  if (!token || !databaseId) {
    return res.status(500).json({ error: '请配置 NOTION_TOKEN 和 NOTION_DATABASE_ID。' });
  }

  try {
    const db = await notion('/databases/' + encodeURIComponent(databaseId), token);
    if (db.data_sources?.length !== 1) throw new Error('请选择只有一个数据源的每日记录数据库。');
    const sourcePath = '/data_sources/' + encodeURIComponent(db.data_sources[0].id);
    const source = await notion(sourcePath, token);
    const params = new URLSearchParams();
    for (const [name, type] of Object.entries(fields)) {
      const property = source.properties?.[name];
      if (property?.type !== type) throw new Error('请检查每日记录数据库里的「' + name + '」字段名称和类型。');
      params.append('filter_properties[]', property.id);
    }

    const dateRange = [
      { property: '日期', date: { on_or_after: year + '-01-01' } },
      { property: '日期', date: { before: (Number(year) + 1) + '-01-01' } },
    ];
    const filter = { or: [
      { and: [...dateRange, { property: '写作字数', number: { is_not_empty: true } }] },
      { and: [...dateRange, { property: '写作用时', rich_text: { is_not_empty: true } }] },
      { property: '置顶语录', rich_text: { is_not_empty: true } },
    ] };

    const records = {};
    const quotes = new Set();
    let cursor;
    do {
      const result = await notion(sourcePath + '/query?' + params, token, {
        filter,
        page_size: 100,
        start_cursor: cursor,
        sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
      });
      for (const page of result.results) {
        if (!page.properties) continue;
        const p = page.properties;
        const date = p.日期?.date?.start?.slice(0, 10);
        for (const line of readText(p.置顶语录).split(/\r?\n/)) {
          const quote = line.trim();
          if (quote && quotes.size < 5) quotes.add(quote);
        }
        if (!date?.startsWith(year + '-') || Object.hasOwn(records, date)) continue;
        const words = p.写作字数?.number ?? null;
        const duration = readText(p.写作用时).trim();
        if (words !== null || duration) records[date] = { words, duration };
      }
      cursor = result.has_more ? result.next_cursor : undefined;
    } while (cursor);

    return res.status(200).json({ records, quotes: [...quotes] });
  } catch (error) {
    return res.status(502).json({ error: error.message });
  }
};
