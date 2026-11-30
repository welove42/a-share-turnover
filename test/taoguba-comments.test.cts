'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTaogubaComments } = require('../dist/features/charts/taoguba-comments.js');

const row = (extra = {}) => ({
  rType: 'R',
  rID: '123',
  deleteFlag: 'N',
  body: '中际旭创今天成交活跃',
  userName: '股友一',
  actionDate: '2026-11-30 10:00:30',
  img: 'avatar.jpg',
  imgurl: [],
  voices: '[]',
  flashs: '[]',
  ...extra
});
const page = (record, stockName = '中际旭创') =>
  Buffer.from(JSON.stringify({ status: true, dto: { type: 'x', coolAttr: { stockName, record } } }));

test('淘股吧单次只读个股列表，保留回复和说说本身，保留大整数编号与原始时间', async () => {
  const abort = new AbortController();
  let count = 0;
  const comments = await loadTaogubaComments('sz300308', abort.signal, async (url, signal, headers) => {
    count++;
    assert.equal(url, 'https://m.tgb.cn/uptodate?fullCode=sz300308&type=x');
    assert.equal(headers.Referer, 'https://m.tgb.cn/quotes/300308');
    assert.equal(signal, abort.signal);
    return page([
      row({ subject: '父帖标题', tops: { content: '别把父帖放进弹幕', imgurl: ['picture.png'] } }),
      row(),
      row({
        rID: '2127336467138732032',
        riD: 2127336467138732000,
        rType: 'W',
        body: '关注 300308 的量能',
        actionDate: '2026-11-30 11:00:30'
      })
    ]);
  });
  assert.equal(count, 1);
  assert.deepEqual(
    comments.map((r) => [r.id, r.time, r.text, r.source]),
    [
      ['tgb-W-2127336467138732032', '2026-11-30 11:00:30', '关注 300308 的量能', '淘股吧'],
      ['tgb-R-123', '2026-11-30 10:00:30', '中际旭创今天成交活跃', '淘股吧']
    ]
  );
});

test('淘股吧过滤长文摘要、资讯、其它股票、配图或音视频、删除帖和无法确认的记录', async () => {
  const excluded = [
    { rType: 'T' },
    { rType: 'N' },
    { rType: 'CLS' },
    { deleteFlag: 'Y' },
    { body: '只看贵州茅台', subject: '中际旭创' },
    { body: '93003083' },
    { body: '中际旭创：' + '字'.repeat(60) },
    { body: '中际旭创……' },
    { body: '中际旭创 ［图片］' },
    { imgurl: ['attachment.jpg'] },
    { imgurl: null },
    { flashs: '["video.mp4"]' },
    { voices: [{ url: 'note.amr' }] },
    { voices: undefined },
    { body: '中际旭创' + ' '.repeat(96) },
    { rType: 'W', body: '中际旭创' + ' '.repeat(396) },
    { actionDate: '2026-02-30 10:30:00' },
    { rID: 123 }
  ];
  const comments = await loadTaogubaComments('sz300308', new AbortController().signal, async () =>
    page(excluded.map(row))
  );
  assert.deepEqual(comments, []);
});

test('淘股吧取消时不发请求，服务错误或者缺少列表时可区别于空列表', async () => {
  const abort = new AbortController();
  abort.abort();
  let requests = 0;
  const load = async () => {
    requests++;
    return page([]);
  };
  await assert.rejects(loadTaogubaComments('sz300308', abort.signal, load), { name: 'AbortError' });
  const signal = new AbortController().signal;
  await assert.rejects(loadTaogubaComments('sz300308/other', signal, load), /代码无效/);
  assert.equal(requests, 0);
  for (const data of [Buffer.from('{}'), page([], ''), Buffer.from('{"status":false}')]) {
    await assert.rejects(
      loadTaogubaComments('sz300308', signal, async () => data),
      /暂不可用/
    );
  }
  assert.deepEqual(await loadTaogubaComments('sz300308', signal, load), []);
});
