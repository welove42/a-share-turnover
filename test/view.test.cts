'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMinute, parseHistory, buildSnapshot, session } = require('../dist/features/turnover/market.js');
const { view } = require('../dist/features/turnover/view.js');
const { SYMBOLS, minutePayload, historyPayload } = require('./fixtures.cts');
const NOW = new Date('2026-10-26T10:30:30+08:00');
const snapshot = () =>
  buildSnapshot(
    SYMBOLS.map((s) => parseMinute(minutePayload(s), s)),
    SYMBOLS.map((s) => parseHistory(historyPayload(s), s)),
    NOW
  );
const config = { comparisonMode: 'sameTime', showDifferenceAmount: true, colorMode: 'neutral' };

test('精简状态栏只显示成交量、缩放量和可选差额，同刻时间与收盘状态留在悬浮', () => {
  const result = view(snapshot(), {}, config, session(NOW), NOW);
  assert.equal(result.text, '$(graph) 400.00亿 | +99.00% (+198.00亿)');
  assert.doesNotMatch(result.text, /沪深A|同刻|10:30|交易中/);
  assert.match(result.markdown, /较昨同刻 10:30/);
  assert.match(result.markdown, /放量 99\.00% \(\+198\.00亿\)/);
  assert.match(result.accessibility, /成交额 400\.00亿.*放量 99\.00%/);
  assert.match(result.markdown, /上一交易日：2026-10-23/);
  assert.match(result.markdown, /不含北交所/);
  assert.equal(result.color, undefined);
  const closed = new Date('2026-10-26T16:00:00+08:00');
  const afterClose = view(snapshot(), {}, config, session(closed), closed);
  assert.equal(afterClose.text, result.text);
  assert.match(afterClose.markdown, /已收盘/);
  assert.equal(
    view(snapshot(), {}, { ...config, showDifferenceAmount: false }, session(NOW), NOW).text,
    '$(graph) 400.00亿 | +99.00%'
  );
});

test('全天口径明确标注，使用全天的差额与百分比', () => {
  const result = view(snapshot(), {}, { ...config, comparisonMode: 'previousDay' }, session(NOW), NOW);
  assert.match(result.text, /较昨全天 -33\.33% \(-200\.00亿\)/);
  assert.match(result.markdown, /较昨全天：缩量 33\.33% \(-200\.00亿\)/);
  assert.match(result.accessibility, /较昨全天 缩量 33\.33%/);
});

test('接近零的缩放量保留方向和精度，只有真实持平显示零', () => {
  const s = snapshot();
  const present = (difference, percent, withAmount = true) => {
    s.sameTime = { ...s.sameTime, delta: difference, percent };
    return view(s, {}, { ...config, showDifferenceAmount: withAmount }, session(NOW), NOW);
  };
  assert.match(present(0, 0).text, /\| 0\.00%$/);
  assert.match(present(-3e8, -0.004).text, /\| -<0\.01% \(-3\.00亿\)$/);
  const slightDrop = present(-100, -0.004);
  assert.match(slightDrop.text, /\| -<0\.01% \(-<0\.01亿\)$/);
  assert.match(slightDrop.markdown, /缩量 不足0\.01% \(减少不足0\.01亿\)/);
  assert.match(slightDrop.accessibility, /缩量 不足0\.01%/);
  assert.match(present(-100, -0.004, false).text, /\| -<0\.01%$/);
  assert.match(present(100, 0.004, false).text, /\| \+<0\.01%$/);
  assert.match(present(100, 0.004).text, /\| \+<0\.01% \(\+<0\.01亿\)$/);
  s.sameTime = null;
  const missing = view(s, {}, config, session(NOW), NOW);
  assert.match(missing.text, /\| 比较待更新$/);
  assert.match(missing.accessibility, /比较待更新/);
});

test('交易日9点后旧快照不再显示为当前成交额，出错时保留未更新提示', () => {
  const s = snapshot();
  const tomorrow = new Date('2026-10-27T10:30:30+08:00');
  const result = view(s, { cached: true, error: '网络断开' }, config, session(tomorrow), tomorrow);
  assert.match(result.text, /\$\(graph\) 待获取/);
  assert.match(result.text, /比较待更新/);
  assert.doesNotMatch(result.text, /\$\(graph\) (?:400\.00|0\.00)亿|[+-]<?\d+\.\d+%/);
  assert.match(result.text, /行情未更新/);
  assert.match(result.accessibility, /成交额 待获取/);
});

test('交易日9点清零旧成交额，9点25分起等待今日行情，休市保留最近行情', () => {
  const s = snapshot();
  const at = (time, closedDates = [], mode = 'sameTime') => {
    const now = new Date(time);
    return view(s, {}, { ...config, comparisonMode: mode }, session(now, closedDates), now);
  };

  assert.match(at('2026-10-27T08:59:59+08:00').text, /\$\(graph\) 400\.00亿/);
  for (const time of ['09:00:00', '09:24:59']) {
    for (const mode of ['sameTime', 'previousDay']) {
      const result = at(`2026-10-27T${time}+08:00`, [], mode);
      assert.match(result.text, /\$\(graph\) 0\.00亿/, `${time} ${mode}`);
      assert.match(result.text, /比较待更新/, `${time} ${mode}`);
      assert.doesNotMatch(result.text, /400\.00亿|[+-]<?\d+\.\d+%/, `${time} ${mode}`);
    }
  }
  for (const time of ['09:25:00', '09:25:10', '10:30:00']) {
    for (const mode of ['sameTime', 'previousDay']) {
      const result = at(`2026-10-27T${time}+08:00`, [], mode);
      assert.match(result.text, /\$\(graph\) 待获取/, `${time} ${mode}`);
      assert.match(result.text, /比较待更新/, `${time} ${mode}`);
      assert.doesNotMatch(result.text, /\$\(graph\) (?:400\.00|0\.00)亿|[+-]<?\d+\.\d+%/, `${time} ${mode}`);
    }
  }
  assert.match(at('2026-10-31T09:00:00+08:00').text, /\$\(graph\) 400\.00亿/);
  assert.match(at('2026-10-27T09:00:00+08:00', ['2026-10-27']).text, /\$\(graph\) 400\.00亿/);
});

test('交易日已有当日成交额时保留真实数据，无快照不凭空构造零成交', () => {
  const now = new Date('2026-10-27T09:25:00+08:00');
  const value = snapshot();
  value.date = '2026-10-27';
  value.amount = 12e8;
  value.sameTime = null;
  value.previousDay = null;
  value.markets.forEach((market) => {
    market.timestamp = '20261027092500';
  });
  assert.match(view(value, {}, config, session(now), now).text, /\$\(graph\) 12\.00亿/);
  assert.doesNotMatch(view(null, {}, config, session(now), now).text, /0\.00亿/);
  assert.match(view(null, { error: '超时' }, config, session(now), now).text, /点击重试/);
});

test('分时缺失显示比较待更新，不伪装成全天比较', () => {
  const s = snapshot();
  s.sameTime = null;
  s.comparisonTime = null;
  assert.match(view(s, {}, config, session(NOW), NOW).text, /\| 比较待更新/);
});

test('无数据时提供重试；暂停保留展示；红放绿缩为可选设置', () => {
  assert.match(view(null, { error: '超时' }, config, session(NOW), NOW).text, /点击重试/);
  assert.match(view(snapshot(), { paused: true }, config, session(NOW), NOW).text, /已暂停/);
  assert.equal(view(snapshot(), {}, { ...config, colorMode: 'redUpGreenDown' }, session(NOW), NOW).color, 'charts.red');
  assert.equal(
    view(snapshot(), {}, { ...config, colorMode: 'redUpGreenDown', comparisonMode: 'previousDay' }, session(NOW), NOW)
      .color,
    'charts.green'
  );
});

test('同一行情和状态下，经过几秒不会改变悬浮提示文本', () => {
  const s = snapshot();
  const first = view(s, {}, config, session(NOW), NOW);
  const later = new Date(NOW.getTime() + 9000);
  assert.equal(view(s, {}, config, session(later), later).markdown, first.markdown);
});
