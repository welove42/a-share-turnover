'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./vscode-mock.cts');

const FIRST_NIGHT = '2026-12-07T02:05:00Z'; // Sunday 21:05 ET; Monday's trading session.
function regularLine(symbol = 'usAAPL') {
  const f = Array(40).fill('0');
  f[1] = symbol === 'usAAPL' ? '苹果' : symbol;
  f[2] = symbol.slice(2);
  f[3] = '100.00';
  f[4] = '98.00';
  f[30] = '2026-12-04 16:00:00';
  f[31] = '2.00';
  f[32] = '2.00';
  f[33] = '101';
  f[34] = '98';
  return `v_${symbol}="${f.join('~')}";`;
}
function nightLine({
  symbol = 'usAAPL',
  traded = 'Dec 06 09:05PM EST',
  updated = '2026-12-07 10:05:00',
  price = '102',
  percent = '2',
  delta = '2'
} = {}) {
  const f = Array(36).fill('0');
  f[0] = symbol === 'usAAPL' ? '苹果' : symbol;
  f[1] = '100';
  f[3] = updated;
  f[21] = price;
  f[22] = percent;
  f[23] = delta;
  f[24] = traded;
  f[25] = 'Dec 04 04:00PM EST';
  f[29] = '2026';
  f[35] = '100';
  return `var hq_str_gb_${symbol.slice(2).toLowerCase()}="${f.join(',')}";`;
}
function setup(symbols = ['usAAPL']) {
  const h = harness({ 'aShareTurnover.stocks.usSymbols': symbols });
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const { UsExtendedProvider } = require('../dist/features/watchlist/overseas/extended-session.js');
  let now = new Date(FIRST_NIGHT);
  let regularCalls = 0;
  let extendedCalls = 0;
  const extendedUrls = [];
  let result = nightLine();
  const c = new WatchlistController(h.context, {
    now: () => now,
    provider: { load: async () => ({ quotes: new Map(), errors: new Map() }) }
  });
  c.overseas.request = async () => {
    regularCalls++;
    return symbols.map(regularLine).join('');
  };
  c.overseas.extendedProvider = new UsExtendedProvider(async (url) => {
    extendedCalls++;
    extendedUrls.push(url);
    if (result instanceof Error) throw result;
    return typeof result === 'function' ? result(url) : result;
  });
  return {
    ...h,
    c,
    regularCalls: () => regularCalls,
    extendedCalls: () => extendedCalls,
    extendedUrls,
    setNow(value) {
      now = new Date(value);
    },
    setResult(value) {
      result = value;
    }
  };
}
async function tick(h, value) {
  h.setNow(value);
  h.c.overseas.tick();
  await h.c.overseas.inflight.us;
}

test('自动与手动夜盘展示独立报价、基准和交易日，切换不会额外请求', async () => {
  const h = setup();
  try {
    await h.c.overseas.refresh('us');
    assert.equal(h.c.getTreeItem(h.c.overseas.groups.us).description, '自动：夜盘');
    let row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.label, /\+2.00%.*102.*苹果/);
    assert.equal(row.description, '夜盘');
    assert.match(row.tooltip.value, /所属交易日：2026-12-07/);
    assert.match(row.tooltip.value, /基准日期：2026-12-04/);
    assert.match(row.tooltip.value, /常规：100.00/);
    await h.c.overseas.setUsDisplayMode('overnight');
    assert.equal(h.store.get('usDisplayMode'), 'overnight');
    assert.equal(h.c.getTreeItem(h.c.overseas.groups.us).description, '夜盘');
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
    await h.c.overseas.setUsDisplayMode('regular');
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.label, /100.00/);
    assert.equal(h.c.overseas.quotes.get('usAAPL').price, 100);
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
  } finally {
    h.c.dispose();
  }
});

test('周一20点整开始的有效成交显示为次一交易日夜盘', async () => {
  const h = setup();
  try {
    h.setNow('2026-12-08T01:00:30Z'); // Monday 20:00:30 ET.
    h.c.overseas.request = async () => regularLine().replace('2026-12-04 16:00:00', '2026-12-07 16:00:00');
    h.setResult(
      nightLine({ traded: 'Dec 07 08:00:30PM EST', updated: '2026-12-08 09:00:30' }).replace(
        'Dec 04 04:00PM EST',
        'Dec 07 04:00PM EST'
      )
    );
    await h.c.overseas.refresh('us');
    const info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.phase, 'overnight');
    assert.equal(info.quote.tradingDate, '2026-12-08');
    assert.equal(info.quote.price, 102);
    assert.equal(info.description, '夜盘');
    const row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.tooltip.value, /所属交易日：2026-12-08/);
    assert.doesNotMatch(row.description, /夜盘暂无/);
  } finally {
    h.c.dispose();
  }
});

test('夜盘跨纽约午夜依所属交易日展示，重启时明确标为缓存', async () => {
  const h = setup();
  let restored;
  try {
    h.setNow('2026-12-07T04:59:00Z');
    h.setResult(nightLine({ traded: 'Dec 06 11:59PM EST', updated: '2026-12-07 12:59:00' }));
    await h.c.overseas.refresh('us');
    h.setNow('2026-12-07T05:01:00Z');
    const info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.phase, 'overnight');
    assert.equal(info.quote.price, 102);
    assert.equal(info.stale, false);
    assert.match(info.description, /夜盘 12-06/);
    const row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.doesNotMatch(row.tooltip.value, /历史夜盘报价/);
    const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
    restored = new WatchlistController(h.context, { now: () => new Date('2026-12-07T05:01:00Z') });
    assert.match(restored.overseas.displayInfo('usAAPL').description, /夜盘.*缓存/);
  } finally {
    restored?.dispose();
    h.c.dispose();
  }
});

test('夜盘暂无时回退有标记的常规价；失败退避后有数据自动恢复，手动刷新可立即重试', async () => {
  const h = setup();
  try {
    h.setResult('');
    await tick(h, FIRST_NIGHT);
    let info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.phase, 'regular');
    assert.equal(info.stale, true);
    assert.match(info.description, /常规 12-04.*夜盘暂无/);
    await h.c.overseas.setUsDisplayMode('overnight');
    assert.equal(h.c.overseas.displayInfo('usAAPL').quote, undefined);
    assert.equal(h.c.overseas.displayInfo('usAAPL').description, '暂无夜盘行情');
    await h.c.overseas.setUsDisplayMode('auto');
    await tick(h, '2026-12-07T02:05:10Z');
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
    await tick(h, '2026-12-07T02:06:00Z');
    assert.equal(h.extendedCalls(), 2);
    await tick(h, '2026-12-07T02:07:59Z');
    assert.equal(h.extendedCalls(), 2);
    h.setResult(nightLine({ traded: 'Dec 06 09:08PM EST', updated: '2026-12-07 10:08:00' }));
    await tick(h, '2026-12-07T02:08:00Z');
    assert.equal(h.extendedCalls(), 3);
    assert.equal(h.c.overseas.displayInfo('usAAPL').phase, 'overnight');
    await tick(h, '2026-12-07T02:08:10Z');
    assert.equal(h.extendedCalls(), 4);
    assert.equal(h.regularCalls(), 1);
    h.setResult(new Error('网络故障'));
    await h.c.overseas.refresh('us', true);
    assert.equal(h.extendedCalls(), 5);
    assert.equal(h.regularCalls(), 2);
    info = h.c.overseas.displayInfo('usAAPL');
    assert.match(info.description, /缓存/);
    assert.match(h.c.getTreeItem(h.c.overseas.element('usAAPL')).tooltip.value, /网络故障/);
    await h.c.overseas.refresh('us', true);
    assert.equal(h.extendedCalls(), 6);
    assert.equal(h.regularCalls(), 3);
  } finally {
    h.c.dispose();
  }
});

test('周一晚间缺少夜盘行情时，常规收盘价即使是同一自然日也显示日期', async () => {
  const h = setup();
  try {
    h.setNow('2026-12-08T01:10:00Z'); // Monday 20:10 ET, Tuesday's trading date.
    h.c.overseas.request = async () => regularLine().replace('2026-12-04 16:00:00', '2026-12-07 16:00:00');
    h.setResult('');
    await h.c.overseas.refresh('us');
    const info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.phase, 'regular');
    assert.equal(info.stale, true);
    assert.match(info.description, /常规 12-07.*夜盘暂无/);
  } finally {
    h.c.dispose();
  }
});

test('夜盘暂停或隐藏时不发请求，常规盘继续刷新腾讯行情', async () => {
  const h = setup();
  try {
    h.c.paused = true;
    await tick(h, FIRST_NIGHT);
    await h.c.overseas.refresh('us');
    assert.equal(h.regularCalls(), 0);
    assert.equal(h.extendedCalls(), 0);
    h.c.paused = false;
    h.c.setHidden(true);
    await h.c.overseas.refresh('us');
    assert.equal(h.regularCalls(), 0);
    assert.equal(h.extendedCalls(), 0);
    h.c.hidden = false;
    await tick(h, '2026-12-07T14:31:00Z'); // 09:31 ET.
    assert.equal(h.regularCalls(), 1);
    await tick(h, '2026-12-07T14:31:10Z');
    assert.equal(h.regularCalls(), 2);
  } finally {
    h.c.dispose();
  }
});

test('接口返回其他时段的旧报价时，当前夜盘不冒充刚更新', async () => {
  const h = setup();
  try {
    await h.c.overseas.refresh('us');
    h.setResult(
      nightLine({
        traded: 'Dec 04 06:00PM EST',
        updated: '2026-12-05 07:00:00',
        price: '101',
        percent: '1',
        delta: '1'
      })
    );
    await tick(h, '2026-12-07T02:05:10Z');
    const info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.quote.price, 102);
    assert.equal(info.stale, true);
    assert.match(info.description, /夜盘.*缓存/);
    assert.match(h.c.getTreeItem(h.c.overseas.element('usAAPL')).tooltip.value, /夜盘：102.*\+2.00%/);
  } finally {
    h.c.dispose();
  }
});

test('提前收盘日 17 点后显示休市，最多确认一次，手动刷新仍可用', async () => {
  const h = setup();
  try {
    h.setNow('2026-11-27T18:30:00Z'); // Black Friday 13:30 ET.
    h.setResult(
      nightLine({ traded: 'Nov 27 01:30PM EST', updated: '2026-11-28 02:30:00' }).replace(
        'Dec 04 04:00PM EST',
        'Nov 27 01:00PM EST'
      )
    );
    await h.c.overseas.refresh('us');
    assert.equal(h.c.overseas.displayInfo('usAAPL').phase, 'post');
    const extended = h.extendedCalls(),
      regular = h.regularCalls();
    await tick(h, '2026-11-27T22:00:00Z'); // 17:00 ET.
    assert.equal(h.c.getTreeItem(h.c.overseas.groups.us).description, '自动：休市');
    assert.match(h.c.overseas.displayInfo('usAAPL').description, /盘后.*休市/);
    assert.equal(h.c.overseas.displayInfo('usAAPL').stale, true);
    assert.equal(h.extendedCalls(), extended + 1);
    assert.equal(h.regularCalls(), regular + 1);
    await tick(h, '2026-11-27T22:00:10Z');
    await tick(h, '2026-11-27T23:00:00Z');
    assert.equal(h.extendedCalls(), extended + 1);
    assert.equal(h.regularCalls(), regular + 1);
    await h.c.overseas.refresh('us', true);
    assert.equal(h.extendedCalls(), extended + 2);
    assert.equal(h.regularCalls(), regular + 2);
  } finally {
    h.c.dispose();
  }
});

test('周末、假日休市跨日不请求，夜盘开盘时恢复请求', async () => {
  const h = setup();
  try {
    await tick(h, '2026-12-12T18:00:00Z'); // Saturday.
    await tick(h, '2026-12-13T05:00:00Z'); // Sunday 00:00 ET.
    assert.equal(h.extendedCalls(), 0);
    assert.equal(h.regularCalls(), 0);
    await tick(h, '2026-12-14T02:00:00Z'); // Sunday 21:00 ET.
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
    await tick(h, '2026-12-25T02:00:00Z'); // Christmas trading date is closed.
    await tick(h, '2026-12-26T05:00:00Z');
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
  } finally {
    h.c.dispose();
  }
});

test('日历未覆盖时显示夜盘待确认，跨年边界不伪称休市', async () => {
  const h = setup();
  try {
    h.setNow('2029-01-01T02:00:00Z'); // 2028-12-31 21:00 ET; next day is outside the calendar.
    assert.equal(h.c.getTreeItem(h.c.overseas.groups.us).description, '自动：夜盘待确认');
    let row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /夜盘待确认/);
    assert.match(row.tooltip.value, /交易日历未覆盖/);
    await tick(h, '2029-01-02T06:00:00Z'); // 2029-01-02 01:00 ET.
    assert.equal(h.c.getTreeItem(h.c.overseas.groups.us).description, '自动：夜盘待确认');
    assert.equal(h.extendedCalls(), 0);
    assert.equal(h.regularCalls(), 0);
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /夜盘待确认/);
  } finally {
    h.c.dispose();
  }
});

test('夜盘按股票分别退避，少数股票有行情时不频繁请求无数据股票', async () => {
  const h = setup(['usAAPL', 'usTSLA']);
  let teslaAvailable = false;
  try {
    h.setResult(
      (url) =>
        nightLine() +
        (teslaAvailable && url.includes('gb_tsla')
          ? nightLine({ symbol: 'usTSLA', traded: 'Dec 06 09:06PM EST', updated: '2026-12-07 10:06:00' })
          : '')
    );
    await tick(h, FIRST_NIGHT);
    assert.match(h.extendedUrls[0], /gb_aapl,gb_tsla/);
    await tick(h, '2026-12-07T02:05:10Z');
    assert.match(h.extendedUrls[1], /gb_aapl/);
    assert.doesNotMatch(h.extendedUrls[1], /gb_tsla/);
    assert.equal(h.c.overseas.displayInfo('usTSLA').phase, 'regular');
    teslaAvailable = true;
    await tick(h, '2026-12-07T02:06:00Z');
    assert.match(h.extendedUrls[2], /gb_aapl,gb_tsla/);
    assert.equal(h.c.overseas.displayInfo('usTSLA').phase, 'overnight');
    await tick(h, '2026-12-07T02:06:10Z');
    assert.match(h.extendedUrls[3], /gb_aapl,gb_tsla/);
    assert.equal(h.regularCalls(), 1);
  } finally {
    h.c.dispose();
  }
});

test('较早夜盘成交不当作故障，每分钟检查并在新成交后恢复正常节奏', async () => {
  const h = setup();
  try {
    await tick(h, '2026-12-07T02:11:00Z');
    let info = h.c.overseas.displayInfo('usAAPL');
    assert.match(info.description, /较早报价/);
    assert.equal(info.error, undefined);
    await tick(h, '2026-12-07T02:11:10Z');
    assert.equal(h.extendedCalls(), 1);
    h.setResult(nightLine({ traded: 'Dec 06 09:12PM EST', updated: '2026-12-07 10:12:00' }));
    await tick(h, '2026-12-07T02:12:00Z');
    assert.equal(h.extendedCalls(), 2);
    info = h.c.overseas.displayInfo('usAAPL');
    assert.equal(info.stale, false);
    await tick(h, '2026-12-07T02:12:10Z');
    assert.equal(h.extendedCalls(), 3);
  } finally {
    h.c.dispose();
  }
});

test('夜盘退避期间恢复暂停或老板键会立即重试', async () => {
  const h = setup();
  try {
    h.setResult('');
    await tick(h, FIRST_NIGHT);
    await h.c.togglePause();
    h.setNow('2026-12-07T02:05:05Z');
    await h.c.togglePause();
    assert.equal(h.extendedCalls(), 2);
    h.c.setHidden(true);
    h.setNow('2026-12-07T02:05:10Z');
    h.c.setHidden(false);
    await new Promise((resolve) => setImmediate(resolve));
    await h.c.overseas.inflight.us;
    assert.equal(h.extendedCalls(), 3);
  } finally {
    h.c.dispose();
  }
});

test('休市启动和恢复优先读取已有缓存，显式刷新仍请求', async () => {
  const h = setup();
  let restored;
  try {
    await h.c.overseas.refresh('us');
    h.setNow('2026-12-12T18:00:00Z');
    await h.c.overseas.refreshAll();
    assert.equal(h.extendedCalls(), 1);
    assert.equal(h.regularCalls(), 1);
    const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
    restored = new WatchlistController(h.context, {
      now: () => new Date('2026-12-12T18:00:00Z'),
      provider: { load: async () => ({ quotes: new Map(), errors: new Map() }) }
    });
    let sourceCalls = 0;
    restored.overseas.request = async () => {
      sourceCalls++;
      return regularLine();
    };
    restored.overseas.extendedProvider = {
      load: async () => {
        sourceCalls++;
        return { quotes: new Map(), errors: new Map() };
      }
    };
    restored.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sourceCalls, 0);
    assert.match(restored.overseas.displayInfo('usAAPL').description, /常规/);
    restored.setHidden(true);
    restored.setHidden(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sourceCalls, 0);
    await restored.overseas.refresh('us', true);
    assert.equal(sourceCalls, 2);
  } finally {
    restored?.dispose();
    h.c.dispose();
  }
});

test('夜盘价格未改变时不重复写入缓存', async () => {
  const h = setup();
  try {
    const writes = [];
    const update = h.context.globalState.update;
    h.context.globalState.update = async (key, value) => {
      writes.push(key);
      return update(key, value);
    };
    await tick(h, FIRST_NIGHT);
    await tick(h, '2026-12-07T02:05:10Z');
    await tick(h, '2026-12-07T02:05:20Z');
    assert.equal(h.extendedCalls(), 3);
    assert.equal(writes.filter((key) => key === 'overseasQuotes').length, 1);
    assert.equal(writes.filter((key) => key === 'usExtendedQuotes').length, 1);
    h.setResult(
      nightLine({
        traded: 'Dec 06 09:06PM EST',
        updated: '2026-12-07 10:06:00',
        price: '103',
        percent: '3',
        delta: '3'
      })
    );
    await tick(h, '2026-12-07T02:06:00Z');
    assert.equal(writes.filter((key) => key === 'usExtendedQuotes').length, 2);
  } finally {
    h.c.dispose();
  }
});

test('夜盘请求跨入盘前时，完成在途请求后补查新阶段', async () => {
  const h = setup();
  try {
    const { parseExtended } = require('../dist/features/watchlist/overseas/extended-session.js');
    const overnight = parseExtended(
      nightLine({ traded: 'Dec 07 03:59AM EST', updated: '2026-12-07 16:59:00' }),
      ['usAAPL'],
      new Date('2026-12-07T08:59:59Z')
    ).quotes.get('usAAPL');
    const pre = parseExtended(
      nightLine({ traded: 'Dec 07 04:00AM EST', updated: '2026-12-07 17:00:00' }),
      ['usAAPL'],
      new Date('2026-12-07T09:00:00Z')
    ).quotes.get('usAAPL');
    assert.ok(overnight && pre);
    let calls = 0;
    let release;
    h.c.overseas.extendedProvider = {
      load: () => {
        calls++;
        return calls === 1
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve({ quotes: new Map([['usAAPL', pre]]), errors: new Map() });
      }
    };
    h.setNow('2026-12-07T08:59:59Z');
    h.c.overseas.tick();
    h.setNow('2026-12-07T09:00:00Z');
    h.c.overseas.tick();
    const boundary = h.c.overseas.pendingBoundary.us;
    assert.ok(boundary);
    release({ quotes: new Map([['usAAPL', overnight]]), errors: new Map() });
    await boundary;
    assert.equal(calls, 2);
    assert.equal(h.c.overseas.displayInfo('usAAPL').phase, 'pre');
  } finally {
    h.c.dispose();
  }
});

test('跨阶段补查在隐藏或暂停后取消', async () => {
  for (const hide of [true, false]) {
    const h = setup();
    try {
      let calls = 0;
      let release;
      h.c.overseas.extendedProvider = {
        load: () => {
          calls++;
          return new Promise((resolve) => {
            release = resolve;
          });
        }
      };
      h.setNow('2026-12-07T08:59:59Z');
      h.c.overseas.tick();
      h.setNow('2026-12-07T09:00:00Z');
      h.c.overseas.tick();
      const boundary = h.c.overseas.pendingBoundary.us;
      assert.ok(boundary);
      if (hide) h.c.setHidden(true);
      else await h.c.togglePause();
      release({ quotes: new Map(), errors: new Map() });
      await boundary;
      assert.equal(calls, 1);
    } finally {
      h.c.dispose();
    }
  }
});

test('重启最多恢复 100 只美股各三个扩展时段的缓存', async () => {
  const symbols = Array.from({ length: 100 }, (_, i) => 'usS' + String(i).padStart(3, '0'));
  const h = harness({ 'aShareTurnover.stocks.usSymbols': symbols });
  const { parseExtended } = require('../dist/features/watchlist/overseas/extended-session.js');
  const now = new Date('2026-12-08T18:00:00Z');
  const saved = [];
  for (const symbol of symbols) {
    for (const [traded, updated] of [
      ['Dec 07 09:05PM EST', '2026-12-08 10:05:00'],
      ['Dec 08 06:30AM EST', '2026-12-08 19:30:00'],
      ['Dec 07 05:00PM EST', '2026-12-08 06:00:00']
    ]) {
      const text = nightLine({ symbol, traded, updated }).replace('Dec 04 04:00PM EST', 'Dec 07 04:00PM EST');
      const q = parseExtended(text, [symbol], now).quotes.get(symbol);
      assert.ok(q, symbol + ' ' + traded);
      saved.push(q);
    }
  }
  await h.context.globalState.update('usExtendedQuotes', saved);
  const { WatchlistController } = h.load('../dist/features/watchlist/controller.js');
  const c = new WatchlistController(h.context, { now: () => now });
  try {
    assert.equal(c.overseas.extended.size, 100);
    assert.deepEqual(Object.keys(c.overseas.extended.get('usS099')).sort(), ['overnight', 'post', 'pre']);
    assert.equal(c.overseas.extendedCached.size, 300);
  } finally {
    c.dispose();
  }
});

test('手动查看已经结束的时段显示历史成交日期和时间，当前时段不误标历史', async () => {
  const h = setup();
  try {
    h.setNow('2026-12-07T08:59:00Z'); // Monday 03:59 ET.
    h.setResult(nightLine({ traded: 'Dec 07 03:59AM EST', updated: '2026-12-07 16:59:00' }));
    await h.c.overseas.refresh('us');
    await h.c.overseas.setUsDisplayMode('overnight');
    assert.doesNotMatch(h.c.overseas.displayInfo('usAAPL').description, /历史/);
    const initialCalls = h.extendedCalls();
    h.setNow('2026-12-07T09:10:00Z'); // Pre-market, same trading date.
    let row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /夜盘 12-07 03:59.*历史/);
    assert.equal(h.c.overseas.displayInfo('usAAPL').stale, true);
    assert.match(row.tooltip.value, /当前行是历史夜盘报价/);
    assert.equal(h.extendedCalls(), initialCalls);

    h.setNow('2026-12-07T13:00:00Z'); // Monday 08:00 ET.
    h.setResult(nightLine({ traded: 'Dec 07 08:00AM EST', updated: '2026-12-07 21:00:00' }));
    await h.c.overseas.refresh('us');
    await h.c.overseas.setUsDisplayMode('pre');
    assert.doesNotMatch(h.c.overseas.displayInfo('usAAPL').description, /历史/);
    h.setNow('2026-12-07T14:31:00Z'); // Regular session.
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /盘前 12-07 08:00.*历史/);
    assert.match(row.tooltip.value, /当前行是历史盘前\/盘后报价/);

    h.setNow('2026-12-07T22:30:00Z'); // Monday 17:30 ET.
    h.c.overseas.request = async () => regularLine().replace('2026-12-04 16:00:00', '2026-12-07 16:00:00');
    h.setResult(
      nightLine({ traded: 'Dec 07 05:30PM EST', updated: '2026-12-08 06:30:00' }).replace(
        'Dec 04 04:00PM EST',
        'Dec 07 04:00PM EST'
      )
    );
    await h.c.overseas.refresh('us', true);
    await h.c.overseas.setUsDisplayMode('regular');
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /盘中 12-07 16:00.*历史/);
    assert.equal(h.c.overseas.displayInfo('usAAPL').stale, true);
    assert.match(row.tooltip.value, /腾讯行情（历史\/缓存/);
    await h.c.overseas.setUsDisplayMode('post');
    assert.doesNotMatch(h.c.overseas.displayInfo('usAAPL').description, /历史/);
    h.setNow('2026-12-08T01:00:00Z'); // Monday 20:00 ET, next trading date.
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /盘后 12-07 17:30.*历史/);
    assert.match(row.tooltip.value, /当前行是历史盘前\/盘后报价/);
    await h.c.overseas.setUsDisplayMode('overnight');
    row = h.c.getTreeItem(h.c.overseas.element('usAAPL'));
    assert.match(row.description, /夜盘 12-07 03:59.*历史/);
    assert.equal(h.c.overseas.displayInfo('usAAPL').stale, true);
  } finally {
    h.c.dispose();
  }
});

test('普通交易日收盘后最多自动确认一次，手动刷新仍可请求', async () => {
  const h = setup();
  try {
    // Friday has no subsequent 20:00 ATS night session.
    await tick(h, '2026-12-12T00:59:50Z');
    const extended = h.extendedCalls(),
      regular = h.regularCalls();
    await tick(h, '2026-12-12T01:00:00Z');
    assert.equal(h.extendedCalls(), extended + 1);
    assert.equal(h.regularCalls(), regular + 1);
    await tick(h, '2026-12-12T01:00:10Z');
    await tick(h, '2026-12-12T01:01:00Z');
    await tick(h, '2026-12-12T01:02:00Z');
    assert.equal(h.extendedCalls(), extended + 1);
    assert.equal(h.regularCalls(), regular + 1);
    await h.c.overseas.refresh('us', true);
    assert.equal(h.extendedCalls(), extended + 2);
    assert.equal(h.regularCalls(), regular + 2);
  } finally {
    h.c.dispose();
  }
});

test('普通收盘前请求跨过20点时，结束在途请求后只补查一次', async () => {
  const h = setup();
  try {
    let calls = 0;
    let release;
    h.c.overseas.extendedProvider = {
      load: () => {
        calls++;
        return calls === 1
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve({ quotes: new Map(), errors: new Map() });
      }
    };
    h.setNow('2026-12-12T00:59:59Z');
    h.c.overseas.tick();
    h.setNow('2026-12-12T01:00:00Z');
    h.c.overseas.tick();
    const boundary = h.c.overseas.pendingBoundary.us;
    assert.ok(boundary);
    release({ quotes: new Map(), errors: new Map() });
    await boundary;
    assert.equal(calls, 2);
    assert.equal(h.regularCalls(), 2);
    await tick(h, '2026-12-12T01:00:10Z');
    assert.equal(calls, 2);
    assert.equal(h.regularCalls(), 2);
  } finally {
    h.c.dispose();
  }
});

test('交易所夜盘21点重新检查一次，跨午夜不形成额外边界请求', async () => {
  const h = setup();
  try {
    h.setResult('');
    await tick(h, '2026-12-07T01:59:50Z'); // Sunday 20:59:50 ET.
    assert.equal(h.extendedCalls(), 1);
    await tick(h, '2026-12-07T02:00:00Z'); // Sunday 21:00 ET.
    assert.equal(h.extendedCalls(), 2);
    assert.equal(h.regularCalls(), 2);
    await tick(h, '2026-12-07T02:00:01Z');
    assert.equal(h.extendedCalls(), 2);
    h.c.overseas.overnightSchedule.set('usAAPL', {
      failures: 1,
      next: Date.parse('2026-12-07T05:01:00Z')
    });
    await tick(h, '2026-12-07T04:59:59Z');
    await tick(h, '2026-12-07T05:00:00Z'); // Monday 00:00 ET, same trading date.
    assert.equal(h.extendedCalls(), 2);
    assert.equal(h.regularCalls(), 2);
  } finally {
    h.c.dispose();
  }
});

test('20点场外夜盘的在途请求跨过21点时只补查一次', async () => {
  const h = setup();
  try {
    let calls = 0;
    let release;
    h.c.overseas.extendedProvider = {
      load: () => {
        calls++;
        return calls === 1
          ? new Promise((resolve) => {
              release = resolve;
            })
          : Promise.resolve({ quotes: new Map(), errors: new Map() });
      }
    };
    h.setNow('2026-12-07T01:59:59Z');
    h.c.overseas.tick();
    h.setNow('2026-12-07T02:00:00Z');
    h.c.overseas.tick();
    const boundary = h.c.overseas.pendingBoundary.us;
    assert.ok(boundary);
    release({ quotes: new Map(), errors: new Map() });
    await boundary;
    assert.equal(calls, 2);
    assert.equal(h.regularCalls(), 2);
    await tick(h, '2026-12-07T02:00:01Z');
    assert.equal(calls, 2);
    assert.equal(h.regularCalls(), 2);
  } finally {
    h.c.dispose();
  }
});

test('跨过交易所夜盘开盘后恢复界面只查询一次', async () => {
  const h = setup();
  try {
    h.setResult('');
    await tick(h, '2026-12-07T01:59:50Z');
    h.c.setHidden(true);
    h.setNow('2026-12-07T02:00:00Z');
    h.c.setHidden(false);
    await new Promise((resolve) => setImmediate(resolve));
    await h.c.overseas.inflight.us;
    assert.equal(h.extendedCalls(), 2);
    assert.equal(h.regularCalls(), 2);
    await tick(h, '2026-12-07T02:00:01Z');
    assert.equal(h.extendedCalls(), 2);
    assert.equal(h.regularCalls(), 2);
  } finally {
    h.c.dispose();
  }
});
