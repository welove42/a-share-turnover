'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const { cachedTemperature, marketTemperature, temperatureView } = require('../dist/features/temperature/service.js');
const { session, parseMinute, parseHistory, buildSnapshot } = require('../dist/features/turnover/market.js');
const { SYMBOLS, minutePayload, historyPayload } = require('./fixtures.cts');
const NOW = new Date('2026-10-26T10:30:30+08:00');
const LUNCH = new Date('2026-10-26T12:00:00+08:00');

function snapshot() {
  const result = buildSnapshot(
    SYMBOLS.map((symbol) => parseMinute(minutePayload(symbol), symbol)),
    SYMBOLS.map((symbol) => parseHistory(historyPayload(symbol), symbol)),
    NOW
  );
  result.markets.forEach((market, index) => {
    market.breadth = { advancing: 550, unchanged: 100, declining: 350 };
    market.percent = index + 1;
  });
  result.sameTime.percent = 20;
  return result;
}
function point(time, score, phase = '交易中', date = '2026-10-26') {
  return { time, score, phase, sampledAt: new Date(`${date}T${time}+08:00`).toISOString() };
}

function closeSnapshot(date, fetchedAt = `${date}T17:16:37+08:00`) {
  const result = snapshot();
  result.date = date;
  result.fetchedAt = new Date(fetchedAt).toISOString();
  result.comparisonTime = '15:00';
  result.sameTime.current = result.amount;
  result.markets[0].timestamp = `${date.replaceAll('-', '')}161427`;
  result.markets[1].timestamp = `${date.replaceAll('-', '')}161451`;
  return result;
}

test('缓存采用最新同日有效快照的原采集时间重新计算，保留真实因子', () => {
  const saved = snapshot();
  const history = { date: '2026-10-26', points: [point('10:29:00', 32)] };
  const result = cachedTemperature(saved, history, LUNCH);
  assert.equal(result.score, 65);
  assert.equal(result.label, '偏热');
  assert.equal(result.cached, true);
  assert.equal(result.cacheSource, 'snapshot');
  assert.equal(result.cacheTime, '10:30:30');
  assert.deepEqual(result.components, { breadth: 60, momentum: 75, turnover: 70 });
  const view = temperatureView(result);
  assert.equal(view.text, '65℃ 偏热 · 缓存 10:30:30');
  assert.match(view.markdown, /缓存：2026-10-26 10:30:30/);
  assert.match(view.markdown, /60%.*60.0/);
  assert.match(view.accessibility, /缓存时间10:30:30/);
  assert.equal(marketTemperature(saved, { cached: true }, session(LUNCH), LUNCH).score, null);
});

test('历史点晚于快照或快照无效时恢复最后一个有效总分，不伪造因子', () => {
  const history = { date: '2026-10-26', points: [point('10:29:00', 66), point('10:31:00', 32)] };
  for (const saved of [snapshot(), null, { ...snapshot(), sameTime: null }]) {
    const result = cachedTemperature(saved, history, LUNCH);
    assert.equal(result.score, 32);
    assert.equal(result.label, '偏冷');
    assert.equal(result.cached, true);
    assert.equal(result.cacheSource, 'history');
    assert.equal(result.cacheTime, '10:31:00');
    assert.equal(result.components, undefined);
    const view = temperatureView(result);
    assert.equal(view.text, '32℃ 偏冷 · 缓存 10:31:00');
    assert.match(view.markdown, /历史记录只保存了温度总分/);
    assert.doesNotMatch(view.markdown, /NaN|Infinity|\| 涨跌家数 \| 60% \|/);
  }
  const zero = cachedTemperature(null, { date: '2026-10-26', points: [point('10:29:00', 0)] }, LUNCH);
  assert.equal(zero.score, 0);
  assert.match(temperatureView(zero).text, /0℃ 冰点 · 缓存 10:29:00/);
});

test('在普通快照、最后有效快照和历史点之间按真实采集时间选最新有效值', () => {
  const general = snapshot();
  const lastValid = snapshot();
  lastValid.fetchedAt = new Date('2026-10-26T10:31:20+08:00').toISOString();
  lastValid.markets.forEach((market) => {
    market.breadth = { advancing: 100, unchanged: 100, declining: 800 };
    market.percent = -1;
  });

  const earlierHistory = { date: '2026-10-26', points: [point('10:31:10', 54)] };
  const recentSnapshot = cachedTemperature(general, earlierHistory, LUNCH, [], lastValid);
  assert.equal(recentSnapshot.cacheSource, 'snapshot');
  assert.equal(recentSnapshot.cacheTime, '10:31:20');
  assert.equal(recentSnapshot.sampledAt, lastValid.fetchedAt);
  assert.notEqual(recentSnapshot.score, 65);
  assert.equal(recentSnapshot.components.breadth, 15);

  const laterHistory = { date: '2026-10-26', points: [point('10:31:30', 71), point('10:31:10', 54)] };
  const recentPoint = cachedTemperature(general, laterHistory, LUNCH, [], lastValid);
  assert.equal(recentPoint.cacheSource, 'history');
  assert.equal(recentPoint.score, 71);
  assert.equal(recentPoint.cacheTime, '10:31:30');
  assert.equal(recentPoint.components, undefined);

  // 有完整因子的普通快照更新时仍优先普通快照，不应固定优先独立快照。
  general.fetchedAt = new Date('2026-10-26T10:31:40+08:00').toISOString();
  const recentGeneral = cachedTemperature(general, earlierHistory, LUNCH, [], lastValid);
  assert.equal(recentGeneral.cacheTime, '10:31:40');
  assert.equal(recentGeneral.score, 65);
  assert.deepEqual(recentGeneral.components, { breadth: 60, momentum: 75, turnover: 70 });

  // 相同采集时刻时优先能还原分项的快照。
  const equalHistory = { date: '2026-10-26', points: [point('10:31:40', 42)] };
  const tied = cachedTemperature(general, equalHistory, LUNCH, [], lastValid);
  assert.equal(tied.cacheSource, 'snapshot');
  assert.equal(tied.score, 65);
  assert.ok(tied.components);
});

test('最后有效快照无效、跨日或未来时退回其他有效候选，旧版四参数调用兼容', () => {
  const general = snapshot();
  const olderHistory = { date: '2026-10-26', points: [point('10:29:00', 32)] };
  const laterSnapshot = () => ({
    ...snapshot(),
    fetchedAt: new Date('2026-10-26T10:31:20+08:00').toISOString()
  });
  const futureQuote = laterSnapshot();
  futureQuote.markets.forEach((market) => (market.timestamp = '20261026120100'));
  const invalid = [
    { ...laterSnapshot(), sameTime: null },
    { ...laterSnapshot(), date: '2026-10-23' },
    { ...snapshot(), fetchedAt: new Date('2026-10-26T12:01:00+08:00').toISOString() },
    { ...laterSnapshot(), additionalBreadth: { advancing: 100001, unchanged: 0, declining: 0 } },
    { ...laterSnapshot(), markets: [] },
    futureQuote,
    null,
    undefined
  ];
  for (const lastValid of invalid) {
    const result = cachedTemperature(general, olderHistory, LUNCH, [], lastValid);
    assert.equal(result.score, 65);
    assert.equal(result.cacheTime, '10:30:30');
    assert.equal(result.cacheSource, 'snapshot');
  }
  const historyFallback = cachedTemperature(null, olderHistory, LUNCH, [], invalid[0]);
  assert.equal(historyFallback.cacheSource, 'history');
  assert.equal(historyFallback.score, 32);
  assert.equal(historyFallback.components, undefined);
  const oldVersion = cachedTemperature(general, olderHistory, LUNCH, []);
  assert.equal(oldVersion.score, 65);
  assert.equal(oldVersion.cacheTime, '10:30:30');
});

test('不恢复跨日、未来、非法或休市期间无法核实的缓存', () => {
  const saved = snapshot();
  const history = { date: '2026-10-26', points: [point('10:29:00', 32)] };
  assert.equal(cachedTemperature(saved, history, new Date('2026-10-27T10:30:30+08:00')), null);
  assert.equal(cachedTemperature(saved, history, new Date('2026-10-26T10:28:59+08:00')), null);
  assert.equal(cachedTemperature(saved, history, LUNCH, ['2026-10-26']), null);

  const futureQuote = snapshot();
  futureQuote.fetchedAt = new Date('2026-10-26T10:29:00+08:00').toISOString();
  futureQuote.markets.forEach((market) => (market.timestamp = '20261026103100'));
  assert.equal(cachedTemperature(futureQuote, null, new Date('2026-10-26T10:30:30+08:00')), null);

  const invalid = [
    point('09:34:00', 32),
    point('10:29:00', 101),
    point('10:29:00', -1),
    point('10:29:00', 32, '午休'),
    { ...point('10:29:00', 32), sampledAt: 'not-a-date' },
    { ...point('10:29:00', 32), time: '10:30:00' },
    point('10:29:00', 32, '交易中', '2026-10-23')
  ];
  assert.equal(cachedTemperature(null, { date: '2026-10-26', points: invalid }, LUNCH), null);
  assert.equal(cachedTemperature(null, { date: '2026-10-23', points: history.points }, LUNCH), null);
  assert.equal(cachedTemperature(null, history, new Date(NaN)), null);
});

test('确认的收盘温度重启后保留缓存时间，跨日和额外休市只恢复最近交易日', () => {
  const cases = [
    ['2026-12-09', '2026-12-09T18:00:00+08:00', []],
    ['2026-12-09', '2026-12-10T08:59:59+08:00', []],
    ['2026-10-30', '2026-10-31T12:00:00+08:00', []],
    ['2026-10-30', '2026-11-02T12:00:00+08:00', ['2026-11-02']],
    ['2026-10-30', '2026-11-03T08:59:59+08:00', ['2026-11-02']]
  ];
  for (const [date, time, closedDates] of cases) {
    const value = closeSnapshot(date);
    const now = new Date(time);
    const result = cachedTemperature(value, null, now, closedDates);
    assert.equal(result.score, 65, time);
    assert.equal(result.cached, true, time);
    assert.equal(result.closedSnapshot, true, time);
    assert.equal(result.cacheDate, date, time);
    assert.equal(result.cacheTime, '17:16:37', time);
    const display = temperatureView(result);
    assert.equal(display.text, '65℃ 偏热', time);
    assert.match(display.markdown, new RegExp(`缓存：${date} 17:16:37`), time);
    assert.equal(marketTemperature(value, { cached: true }, session(now, closedDates), now, closedDates).score, null);
  }
  const nextDay = new Date('2026-11-03T09:00:00+08:00');
  assert.equal(cachedTemperature(closeSnapshot('2026-10-30'), null, nextDay, ['2026-11-02']), null);
  assert.equal(
    cachedTemperature(closeSnapshot('2026-10-29'), null, new Date('2026-11-02T12:00:00+08:00'), ['2026-11-02']),
    null
  );
});

test('休市日手动采集上一交易日收盘快照，缓存日期使用真实采集日期', () => {
  const value = closeSnapshot('2026-10-30', '2026-11-02T10:30:00+08:00');
  const now = new Date('2026-11-02T11:00:00+08:00');
  const result = cachedTemperature(value, null, now, ['2026-11-02']);
  assert.equal(result.score, 65);
  assert.equal(result.date, '2026-10-30');
  assert.equal(result.cacheDate, '2026-11-02');
  assert.equal(result.cacheTime, '10:30:00');
  assert.match(temperatureView(result).markdown, /缓存：2026-11-02 10:30:00/);
  assert.match(temperatureView(result).markdown, /行情日期：2026-10-30/);
});

test('收盘时间心跳不能替代15:00分时或盘中报价，历史分数不能冒充收盘缓存', () => {
  const now = new Date('2026-10-26T17:30:00+08:00');
  for (const mutate of [
    (value) => (value.comparisonTime = '14:59'),
    (value) => (value.sameTime = null),
    (value) => (value.sameTime.current = value.amount * 0.98),
    (value) => (value.markets[0].timestamp = '20261026145959')
  ]) {
    const value = closeSnapshot('2026-10-26', '2026-10-26T17:16:37+08:00');
    mutate(value);
    assert.equal(marketTemperature(value, {}, session(now), now).score, null);
    assert.equal(cachedTemperature(value, null, now), null);
  }
  const history = { date: '2026-10-26', points: [point('14:59:00', 42)] };
  const result = cachedTemperature(null, history, now);
  assert.equal(result.score, 42);
  assert.equal(result.closedSnapshot, undefined);
  assert.match(temperatureView(result).text, /缓存 14:59:00/);
});

test('晚于完整收盘快照的单分数历史点不能覆盖已核实收盘结果', () => {
  const value = closeSnapshot('2026-10-26', '2026-10-26T15:00:00+08:00');
  value.markets.forEach((market) => (market.timestamp = '20261026150000'));
  const now = new Date('2026-10-26T15:20:00+08:00');
  const history = { date: '2026-10-26', points: [point('15:01:10', 33, '收盘确认')] };
  const result = cachedTemperature(value, history, now);
  assert.equal(result.score, 65);
  assert.equal(result.cacheSource, 'snapshot');
  assert.equal(result.cacheTime, '15:00:00');
  assert.equal(result.closedSnapshot, true);
  assert.equal(temperatureView(result).text, '65℃ 偏热');
});
