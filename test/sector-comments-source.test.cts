'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SectorCommentProvider, supportsSectorComments } = require('../dist/features/sectors/comments.js');

const bank = { stockbar_code: 'bk0475', stockbar_market: 'BK0475.BK', stockbar_type: 103, stockbar_exchange: -1 };
const post = (extra = {}) => ({
  post_type: 0,
  post_state: 0,
  source_post_id: 0,
  post_guba: bank,
  post_user: { user_nickname: '板块股友' },
  post_id: 123,
  post_publish_time: '2026-11-30 11:00:30',
  post_title: '',
  post_content: '关注银行板块',
  post_abstract: '',
  post_has_pic: false,
  post_pic_url: [],
  post_pic_url2: [],
  media_type: 0,
  content_type: 0,
  modules: [],
  ...extra
});
const page = (re) => Buffer.from(JSON.stringify({ rc: 1, re }));
const now = () => Date.parse('2026-11-30T12:00:00+08:00');

test('板块弹幕只有当前 BK 本吧普通短评，按北京时间截取最近七天', async () => {
  const abort = new AbortController();
  let calls = 0;
  const provider = new SectorCommentProvider(async (url, signal, headers, form) => {
    calls++;
    assert.equal(
      url,
      'https://mguba.eastmoney.com/mguba2020/interface/GetData.aspx?path=/webarticlelist/api/Article/WebArticleListV2'
    );
    assert.equal(signal, abort.signal);
    assert.equal(headers.Cookie, undefined);
    assert.equal(form.get('param'), 'code=bk0475&p=1&ps=40&sorttype=0');
    return page(
      [
        post(),
        post({ post_id: 124 }),
        post({ post_id: 125, post_publish_time: '2026-11-23 11:59:59', post_content: '一周前' }),
        post({ post_guba: { stockbar_code: '601398', stockbar_type: 100, stockbar_exchange: 100 } }),
        post({ post_guba: { ...bank, stockbar_code: 'bk1036' } }),
        post({ post_guba: { ...bank, stockbar_type: 100 } }),
        post({ post_guba: { ...bank, stockbar_exchange: 101 } }),
        post({ post_guba: { ...bank, stockbar_market: 'BK0800.BK' } }),
        post({ post_guba: { ...bank, stockbar_market: undefined } }),
        post({ post_id: 126, post_pic_url2: ['chart.png'] }),
        post({ post_id: 127, post_content: '行'.repeat(61) }),
        post({ post_id: 128, post_title: '摘要', post_content: null }),
        post({ post_id: 129, post_type: 20 })
      ].map((row, idx) => ({ ...row, post_id: idx + 1 }))
    );
  }, now);
  const { items, unavailable } = await provider.load('BK0475', abort.signal);
  assert.deepEqual(unavailable, []);
  assert.deepEqual(items, [
    { id: '1', time: '2026-11-30 11:00:30', text: '关注银行板块', author: '板块股友', source: '东方财富股吧' }
  ]);
  assert.equal(calls, 1);
});

test('空股吧、不可用和取消分别处理，无效板块不发请求', async () => {
  assert.ok(supportsSectorComments('BK0800'));
  assert.ok(supportsSectorComments('BK10001'));
  let requests = 0;
  const provider = new SectorCommentProvider(async () => {
    requests++;
    return page([]);
  }, now);
  const signal = new AbortController().signal;
  for (const key of ['sh600519', 'bk0800', 'BK0800/f']) {
    assert.equal(supportsSectorComments(key), false);
    await assert.rejects(provider.load(key, signal), /板块代码无效/);
  }
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(provider.load('BK0800', cancel.signal), { name: 'AbortError' });
  assert.equal(requests, 0);
  assert.deepEqual(await provider.load('BK0800', signal), { items: [], unavailable: [] });
  assert.equal(requests, 1);
  await assert.rejects(
    new SectorCommentProvider(async () => Buffer.from('<html>未找到</html>'), now).load('BK9999', signal),
    /暂不可用/
  );
});

test('新浪分类须通过板块名称和编码解析，无法唯一映射时不尝试股吧或成分股', async () => {
  const controller = new AbortController();
  let requests = 0;
  const resolved = [];
  const input = async (url, signal, headers, form) => {
    requests++;
    assert.equal(form.get('param'), 'code=bk0475&p=1&ps=40&sorttype=0');
    return page([post()]);
  };
  const provider = new SectorCommentProvider(
    input,
    now,
    async (key, name, signal) => {
      resolved.push([key, name]);
      assert.equal(signal, controller.signal);
      return key === 'new_bank' && name === '银行' ? 'BK0475' : undefined;
    },
    async () => undefined
  );
  assert.ok(supportsSectorComments('new_bank'));
  assert.ok(supportsSectorComments('gn_rgzn'));
  const result = await provider.load('new_bank', controller.signal, '银行');
  assert.equal(result.items.length, 1);
  for (const name of ['人工智能', undefined]) {
    const unsupported = await provider.load('gn_rgzn', controller.signal, name);
    assert.deepEqual(unsupported, { items: [], unavailable: [], notice: '未找到同名同类别的板块讨论区' });
  }
  assert.deepEqual(resolved, [
    ['new_bank', '银行'],
    ['gn_rgzn', '人工智能']
  ]);
  assert.equal(requests, 1);
  const failed = new SectorCommentProvider(
    input,
    now,
    async () => {
      throw new Error('搜索源暂不可用');
    },
    async () => undefined
  );
  await assert.rejects(failed.load('new_bank', controller.signal, '银行'), /暂不可用/);
  assert.equal(requests, 1);
});

test('板块并行读取已匹配的来源，较快渠道先显示，之后合并过滤过期及重复内容', async () => {
  const signal = new AbortController().signal;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let first;
  const shown = new Promise((resolve) => (first = resolve));
  const provider = new SectorCommentProvider(
    async () => {
      await gate;
      return page([post()]);
    },
    now,
    async () => {
      throw new Error('BK 无需解析');
    },
    async (key, name, category, s) => {
      assert.deepEqual([key, name, category, s], ['BK0475', '银行Ⅱ', 'industry', signal]);
      return [
        {
          id: 'baidu1',
          time: '2026-11-30 11:20:01',
          text: '今天的银行成交量不错',
          source: '百度股市通',
          author: '股友'
        },
        { id: 'baidu2', time: '2026-11-23 11:10:01', text: '太早了', source: '百度股市通', author: '股友' },
        { id: 'baidu3', time: '2026-11-30 11:00:30', text: '关注银行板块', source: '百度股市通', author: '股友' }
      ];
    }
  );
  const pending = provider.load('BK0475', signal, '银行Ⅱ', 'industry', first);
  const partial = await shown;
  assert.deepEqual(
    partial.map((item) => item.id),
    ['baidu1', 'baidu3']
  );
  release();
  const result = await pending;
  assert.deepEqual(result.unavailable, []);
  assert.deepEqual(
    result.items.map((item) => item.id),
    ['baidu1', '123']
  );
});

test('新浪按原始编码判断百度板块类别，两源独立匹配，区分无匹配、真实空评论与故障', async () => {
  const signal = new AbortController().signal;
  let baidu;
  const provider = new SectorCommentProvider(
    async () => {
      throw new Error('未匹配的东财不能请求');
    },
    now,
    async () => undefined,
    async (key, name, category) => {
      assert.deepEqual([key, name, category], ['gn_rgzn', '人工智能', 'concept']);
      return baidu;
    }
  );
  const load = () => provider.load('gn_rgzn', signal, '人工智能', 'industry');
  assert.deepEqual(await load(), { items: [], unavailable: [], notice: '未找到同名同类别的板块讨论区' });
  baidu = [];
  assert.deepEqual(await load(), { items: [], unavailable: [] });
  const failed = new SectorCommentProvider(
    async () => {
      throw new Error('连接中断');
    },
    now,
    async () => undefined,
    async () => []
  );
  assert.deepEqual(await failed.load('BK0800', signal, '人工智能', 'concept'), {
    items: [],
    unavailable: ['东方财富股吧']
  });
  const partialFailure = new SectorCommentProvider(
    async () => page([post()]),
    now,
    async () => undefined,
    async () => {
      throw new Error('百度连接中断');
    }
  );
  const mixed = await partialFailure.load('BK0475', signal, '银行Ⅱ', 'industry');
  assert.equal(mixed.items.length, 1);
  assert.deepEqual(mixed.unavailable, ['百度股市通']);
});
