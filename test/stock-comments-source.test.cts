'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EastmoneyCommentProvider } = require('../dist/features/charts/eastmoney-comments.js');
const { supportsStockComments } = require('../dist/features/charts/comment-text.js');

const post = (changes = {}) => ({
  post_type: 0,
  post_state: 0,
  post_guba: { stockbar_code: '002156', stockbar_exchange: 101 },
  post_id: 123,
  post_publish_time: '2026-11-30 10:02:00',
  post_user: { user_nickname: '股友甲' },
  post_title: '',
  post_content: '关注 } { 成交量',
  source_post_id: 0,
  post_has_pic: false,
  post_pic_url: [],
  post_pic_url2: [],
  modules: [],
  content_type: 0,
  media_type: 0,
  ...changes
});
const page = (rows, rc = 1) => Buffer.from(JSON.stringify({ rc, re: rows }));

test('只保留当前股票普通股评，按发布时间排序、去重并提取纯文本', async () => {
  const abort = new AbortController();
  const provider = new EastmoneyCommentProvider(async (url, signal, headers, form) => {
    assert.equal(
      url,
      'https://mguba.eastmoney.com/mguba2020/interface/GetData.aspx?path=/webarticlelist/api/Article/WebArticleListV2'
    );
    assert.equal(signal, abort.signal);
    assert.equal(headers.Cookie, undefined);
    assert.equal(form.get('param'), 'code=002156&p=1&ps=40&sorttype=0');
    return page([
      post({ post_guba: { stockbar_code: '600929', stockbar_exchange: 101 }, post_id: 456 }),
      post({ post_guba: { stockbar_code: '002156', stockbar_exchange: 100 }, post_id: 789 }),
      post({ post_type: 1 }),
      post({ post_state: 2 }),
      post({ post_publish_time: '2026-02-30 12:00:00' }),
      post(),
      post(),
      post({ post_id: 321, post_content: '<b>新帖</b> &amp; 行情', post_publish_time: '2026-11-30 10:03:00' })
    ]);
  });
  assert.deepEqual(await provider.load('sz002156', abort.signal), [
    { id: '321', time: '2026-11-30 10:03:00', author: '股友甲', text: '新帖 & 行情', source: '东方财富股吧' },
    { id: '123', time: '2026-11-30 10:02:00', author: '股友甲', text: '关注 } { 成交量', source: '东方财富股吧' }
  ]);
});

test('超过 60 个可见字符或疑似截断的帖子整条跳过，只请求一次列表', async () => {
  const limit = '👩‍💻'.repeat(59) + '股';
  const rows = [
    post({ post_id: 1, post_content: limit }),
    post({ post_id: 2, post_content: limit + '市' }),
    post({ post_id: 3, post_title: '短标题', post_content: '文'.repeat(201) + '...' }),
    post({ post_id: 4, post_title: '短标题', post_content: null }),
    post({ post_id: 5, post_title: '短标题', post_content: '摘要…' }),
    post({ post_id: 6, post_content: '这段文字...', post_abstract: '完整版' }),
    post({ post_id: 7, post_title: '短标题', post_content: '文'.repeat(58) }),
    post({ post_id: 8, post_title: '短标题', post_content: '正文  \n &nbsp;换行' }),
    post({ post_id: 9, post_title: '相同', post_content: '相同' })
  ];
  let requests = 0;
  const provider = new EastmoneyCommentProvider(async () => {
    requests++;
    return page(rows);
  });
  const comments = await provider.load('sz002156', new AbortController().signal);
  assert.deepEqual(
    comments.map(({ id, text }) => [id, text]),
    [
      ['1', limit],
      ['8', '短标题 正文 换行'],
      ['9', '相同']
    ]
  );
  assert.equal(requests, 1);
});

test('有图片标记、配图、图片占位、图片链接、富媒体或图片信息缺失均整条跳过', async () => {
  const rejected = [
    { post_has_pic: true, post_content: '' },
    { post_has_pic: true, post_content: '这是一段配图文字' },
    { post_pic_url: ['image.jpg'] },
    { post_pic_url2: ['sharepic.jpg'] },
    { post_has_pic: undefined },
    { post_pic_url2: undefined },
    { media_type: 1 },
    { content_type: 2 },
    { source_post_id: 234 },
    { modules: [{ type: 'picture' }] },
    { post_content: '<img src="a.jpg">文字' },
    { post_content: '含 &amp;lt;img src="a"&amp;gt; 图片' },
    { post_content: '含 &#x3c;img src="emoji"&#62; 表情图' },
    { post_content: '个人看法[图片]' },
    { post_content: '参考 https://example.org/share/123' },
    { post_content: '图为 ![图](figure.png)' },
    { post_content: '图片' },
    { post_title: '[图片]' },
    { post_content: '', post_title: '只有标题的旧列表' }
  ];
  const provider = new EastmoneyCommentProvider(async () =>
    page(rejected.map((item, i) => post({ ...item, post_id: i + 1 })))
  );
  assert.deepEqual(await provider.load('sz002156', new AbortController().signal), []);
});

test('区分没有普通帖、来源不可用及取消，不对指数和 ETF 发起请求', async () => {
  const signal = new AbortController().signal;
  for (const symbol of ['sh600519', 'sz000001', 'sz300750', 'bj920002']) assert.ok(supportsStockComments(symbol));
  for (const symbol of ['sh000001', 'sz399001', 'bj899050', 'sh510300', 'sz159915', 'sz002156/other'])
    assert.equal(supportsStockComments(symbol), false);
  let count = 0;
  const empty = new EastmoneyCommentProvider(async () => {
    count++;
    return page([]);
  });
  await assert.rejects(empty.load('sh000001', signal), /不支持/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(empty.load('sz002156', abort.signal), { name: 'AbortError' });
  assert.equal(count, 0);
  assert.deepEqual(await empty.load('sz002156', signal), []);
  for (const body of [Buffer.from('<html>服务暂不可用</html>'), page([], 0)])
    await assert.rejects(new EastmoneyCommentProvider(async () => body).load('sz002156', signal), /列表暂不可用/);
});
