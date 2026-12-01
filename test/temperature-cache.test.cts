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
  assert.equal(view.text, '温度 65 偏热 · 缓存 10:30:30');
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
    assert.equal(view.text, '温度 32 偏冷 · 缓存 10:31:00');
    assert.match(view.markdown, /历史记录只保存了温度总分/);
    assert.doesNotMatch(view.markdown, /NaN|Infinity|\| 涨跌家数 \| 60% \|/);
  }
  const zero = cachedTemperature(null, { date: '2026-10-26', points: [point('10:29:00', 0)] }, LUNCH);
  assert.equal(zero.score, 0);
  assert.match(temperatureView(zero).text, /温度 0 冰点 · 缓存 10:29:00/);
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
