'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadSinaComments } = require('../dist/features/charts/sina-comments.js');
const { shanghaiClock } = require('../dist/features/turnover/market.js');

const config = { stockMarket: 'sz', stockType: 'cn', stockCode: '002156', bid: '1533' };
function page(cards, board = config) {
  return Buffer.from('<script>var PAGE_CONFIG = ' + JSON.stringify(board) + ';</script>' +
    '<section class="s-latest s-infoflow">' + cards.join('') + '</section>');
}
function card(tid, { title = '', body = '量能温和放大', extra = '', bid = '1533', time = '2025-11-17 10:45' } = {}) {
  return '<article class="normal-post post j-post" data-tid="' + tid + '" data-bid="' + bid + '">' +
    '<header><img class="face" src="avatar.jpg"><span class="nickname open-user">股友</span>' +
    '<time class="time">' + time + '</time></header><div class="post-body open-operation-1">' +
    '<div class="title open-mainpost">' + title + '</div><div class="content open-mainpost">' + body + '</div>' +
    extra + '</div><footer class="post-meta"></footer><aside>回帖<img src="reply.jpg"></aside></article>';
}

test('新浪股市汇一次匿名请求仅保留本吧完整短帖，忽略头像与回复内容', async () => {
  const abort = new AbortController();
  let calls = 0;
  const full = '看'.repeat(60);
  const rows = await loadSinaComments('sz002156', abort.signal, async (url, signal, headers) => {
    calls++;
    assert.equal(url, 'https://guba.sina.cn/list_sz002156.html');
    assert.equal(signal, abort.signal);
    assert.equal(headers.Cookie, undefined);
    return page([
      card(1, { title: '量能' }), card(1, { body: '重复帖子' }),
      card(2, { title: '收盘', body: '观察换手率', time: '10:01' }),
      card(3, { extra: '<div class="photos"><img src="a.jpg"></div>' }),
      card(4, { body: '表情<span><img src="emo.png"></span>' }),
      card(5, { body: '正文', extra: '<div class="readall open-mainpost">查看全文</div>' }),
      card(6, { body: '正文', title: '[图片]' }),
      card(7, { body: full + '看' }), card(8, { body: full }),
      card(9, { body: '&lt;img src=x&gt;' }), card(10, { bid: '999' }),
      card(11, { time: '2025-02-30 09:30' }), card(12, { body: '正文', extra: '<audio></audio>' })
    ]);
  });
  assert.equal(calls, 1);
  assert.deepEqual(rows.map(row => row.id), ['sina:1533:2', 'sina:1533:1', 'sina:1533:8']);
  assert.deepEqual(rows.map(row => row.text), ['收盘 观察换手率', '量能温和放大', full]);
  assert.equal(rows[0].time, shanghaiClock().date + ' 10:01:00');
  assert.equal(rows[1].source, '新浪股市汇');
  assert.equal(rows[1].author, '股友');
});

test('新浪股市汇检查板块代码、列表格式、请求取消，北交所不发送请求', async () => {
  const abort = new AbortController();
  const symbol = 'sz002156';
  await assert.rejects(loadSinaComments(symbol, abort.signal, async () =>
    page([card(1)], { ...config, stockMarket: 'sh' })), /列表暂不可用/);
  await assert.rejects(loadSinaComments(symbol, abort.signal, async () => Buffer.from('页面维护')), /列表暂不可用/);
  const empty = await loadSinaComments(symbol, abort.signal, async () => page([]));
  assert.deepEqual(empty, []);
  assert.deepEqual(await loadSinaComments('bj920819', abort.signal, async () => assert.fail('不应请求')), []);
  await assert.rejects(loadSinaComments(symbol, abort.signal, async () => {
    abort.abort();
    return page([card(1)]);
  }), { name: 'AbortError' });
});
