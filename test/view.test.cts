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

function closeSnapshot(date, fetchedAt = `${date}T17:16:37+08:00`) {
  const value = snapshot();
  value.date = date;
  value.fetchedAt = new Date(fetchedAt).toISOString();
  value.comparisonTime = '15:00';
  value.sameTime.current = value.amount;
  value.markets[0].timestamp = `${date.replaceAll('-', '')}161427`;
  value.markets[1].timestamp = `${date.replaceAll('-', '')}161451`;
  return value;
}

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
  const final = closeSnapshot('2026-10-26', '2026-10-26T15:10:00+08:00');
  final.markets.forEach((market) => (market.timestamp = '20261026150000'));
  const afterClose = view(final, {}, config, session(closed), closed);
  assert.equal(afterClose.text, result.text);
  assert.match(afterClose.markdown, /已收盘/);
  assert.equal(
    view(snapshot(), {}, { ...config, showDifferenceAmount: false }, session(NOW), NOW).text,
    '$(graph) 400.00亿 | +99.00%'
  );
});

test('确认的收盘缓存跨日、周末及额外休市保持正常展示，错误和真实时间留在悬浮', () => {
  const cases = [
    ['2026-12-09', '2026-12-09T18:00:00+08:00', []],
    ['2026-12-31', '2027-01-01T09:25:00+08:00', []],
    ['2026-12-31', '2027-01-02T12:00:00+08:00', []],
    ['2026-12-31', '2027-01-04T08:59:59+08:00', []],
    ['2026-12-09', '2026-12-10T08:59:59+08:00', []],
    ['2026-10-30', '2026-10-31T12:00:00+08:00', []],
    ['2026-10-30', '2026-11-02T12:00:00+08:00', ['2026-11-02']],
    ['2026-10-30', '2026-11-03T08:59:59+08:00', ['2026-11-02']]
  ];
  for (const [date, time, closedDates] of cases) {
    const now = new Date(time);
    const result = view(
      closeSnapshot(date),
      { cached: true, error: '网络断开' },
      { ...config, additionalClosedDates: closedDates },
      session(now, closedDates),
      now
    );
    assert.doesNotMatch(result.text, /warning|行情未更新/, time);
    assert.match(result.text, /400\.00亿/, time);
    assert.match(result.markdown, /收盘缓存/, time);
    assert.match(result.markdown, /请求失败：网络断开/, time);
    assert.match(result.markdown, /17:16:37/, time);
    assert.match(result.markdown, /16:14:27/, time);
  }
  const morning = new Date('2026-11-03T09:00:00+08:00');
  const reset = view(
    closeSnapshot('2026-10-30'),
    { cached: true },
    { ...config, additionalClosedDates: ['2026-11-02'] },
    session(morning, ['2026-11-02']),
    morning
  );
  assert.match(reset.text, /0\.00亿/);
  assert.doesNotMatch(reset.text, /400\.00亿/);
});

test('收盘后采集但行情不完整、日期不是最近交易日或行情时间异常，仍提示未更新', () => {
  const now = new Date('2026-12-09T18:00:00+08:00');
  const variants = [
    (value) => (value.markets[1].timestamp = '20261209145959'),
    (value) => (value.comparisonTime = '14:59'),
    (value) => (value.sameTime = null),
    (value) => (value.sameTime.current = value.amount * 0.98),
    (value) => (value.fetchedAt = new Date('2026-12-09T14:59:59+08:00').toISOString()),
    (value) => (value.markets[1].timestamp = '20261209171638'),
    (value) => (value.markets[1].timestamp = '20261209169900')
  ];
  for (const mutate of variants) {
    const value = closeSnapshot('2026-12-09');
    mutate(value);
    for (const state of [{ cached: true }, {}]) {
      const result = view(value, state, config, session(now), now);
      assert.match(result.text, /warning.*行情未更新/);
      assert.match(result.markdown, /尚未取得可确认的最近交易日收盘行情/);
    }
  }
  const older = closeSnapshot('2026-12-08');
  const result = view(older, { cached: true }, config, session(now), now);
  assert.match(result.text, /待获取.*等待今日行情/);
  assert.doesNotMatch(result.text, /400\.00亿/);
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
