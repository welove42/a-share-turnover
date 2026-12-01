'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict');
const xls = require('xls-reader');
const {
  IndexAttributionProvider,
  parseCsiTable,
  joinCsiReference,
  parseAttributionQuotes,
  calculateIndexAttribution
} = require('../dist/features/sectors/index-attribution.js');
const idx = 'sh000001',
  now = Date.parse('2026-12-01T10:00:00+08:00');
const head = ['日期Date', '指数代码 Index Code', '成份券代码Constituent Code', '交易所Exchange', '权重(%)weight'];
const refRow = (code, weight, date = '20261030') => [date, '000001', code, '上海证券交易所', weight];
const parse = (rows, kind) => parseCsiTable([head, ...rows], idx, kind);
const quote = (id, price = 101, prev = 100, extra = {}) => ({
  f12: id,
  f13: 1,
  f2: price,
  f18: prev,
  f5: 500,
  f14: '样本' + id,
  f100: '银行Ⅱ',
  f103: '主题甲,主题甲,主题乙',
  f124: now / 1000,
  ...extra
});
const payload = (diff) => ({ rc: 0, data: { diff } });
const parsed = (rows) =>
  new Map(parseAttributionQuotes(payload(rows), new Set(rows.map((x) => 'sh' + x.f12)), now).map((q) => [q.symbol, q]));

test('官方两表以真实日期与代码匹配，换入、换出、B 股和缺行情独立于贡献，不重新分摊权重', () => {
  const weights = parse(
    [
      refRow('600001', 40),
      refRow('600002', 20),
      refRow('600003', 15),
      refRow('600004', 10),
      refRow('900001', 10),
      refRow('600005', 5)
    ],
    'closeweight'
  );
  const members = parse(
    ['600001', '600002', '600003', '600004', '600006', '900001'].map((c) => refRow(c, null, '20261130')),
    'cons'
  );
  const ref = joinCsiReference(members, weights);
  const rows = [
    quote('000001', 1004, 1000),
    quote('600001', 103, 100, { f3: 0 }),
    quote('600002', 98, 100, { f100: null, f103: null }),
    quote('600003', 130, 100, { f124: now / 1000 - 180 }),
    quote('600004', 110, 100, { f5: 0 })
  ];
  const v = calculateIndexAttribution(idx, ref, parsed(rows));
  assert.equal(v.asOf, now);
  assert.equal(v.weightDate, '2026-10-30');
  assert.equal(v.coverageCount, 2);
  assert.equal(v.totalCount, 6);
  assert.equal(v.coverageWeightPercent, 60);
  assert.equal(v.indexPoints, 4);
  assert.equal(v.calculatedPoints, 8);
  assert.equal(v.residualPoints, -4);
  assert.deepEqual(
    v.groups.map((x) => [x.name, x.points, x.count]),
    [
      ['银行Ⅱ', 12, 1],
      ['未分类', -4, 1]
    ]
  );
  assert.deepEqual(
    v.concepts.map((x) => [x.name, x.points]),
    [
      ['主题甲', 12],
      ['主题乙', 12]
    ]
  );
  assert.equal(v.groups[0].stocks[0].quoteTime, now);
  assert.match(v.note, /1只B股/);
  assert.deepEqual(v.missingConceptSymbols, ['sh600002']);
  assert.equal(v.missingConceptCount, 1);
  assert.deepEqual(v.availablePeriods, { day: true, '5m': false, '30m': false });
});

test('拒绝错指数、重复代码、无效份额及错期表，不把非交易行情或其他股票计入', () => {
  assert.throws(() => parse([['20261030', '000300', '600001', '上海证券交易所', 100]], 'closeweight'));
  assert.throws(() => parse([refRow('600001', 50), refRow('600001', 50)], 'closeweight'), /重复/);
  assert.throws(() => parse([refRow('600001', null)], 'closeweight'), /权重无效/);
  assert.throws(() => parse([refRow('600001', 8)], 'closeweight'), /权重合计/);
  assert.throws(
    () =>
      joinCsiReference(
        parse([refRow('600001', 100)], 'cons'),
        parse([refRow('600001', 100, '20261130')], 'closeweight')
      ),
    /早于/
  );
  const rows = [
    quote('600002'),
    quote('600001', 101, 0),
    quote('600001', 0),
    quote('600001', 101, 100, { f124: now / 1000 + 120 }),
    quote('600001', 101, 100, { f5: 0 })
  ];
  assert.deepEqual(parseAttributionQuotes(payload(rows), new Set(['sh600001']), now), []);
});

function fixtures(t, num) {
  const codes = Array.from({ length: num }, (_, i) => String(600000 + i));
  t.mock.method(xls, 'readFirstSheet', (b) => ({
    rows: [head, ...codes.map((c) => refRow(c, 100 / num, b[8] ? '20261030' : '20261130'))]
  }));
  let count = 0;
  const bytes = async (url) => {
    count++;
    const b = Buffer.alloc(512);
    b.writeBigUInt64BE(0xd0cf11e0a1b11ae1n);
    b[8] = Number(url.includes('closeweight'));
    return b;
  };
  return { codes, bytes, refRequests: () => count };
}
const requested = (url) =>
  url.searchParams
    .get('secids')
    .split(',')
    .map((x) => x.slice(2));
const fallbacks = (url) => [...url.searchParams.get('filter').matchAll(/"(\d{6})\.SH"/g)].map((m) => m[1]);
const backupData = (codes) => ({
  success: true,
  result: {
    data: codes.map((c) => ({
      ...quote(c),
      SECURITY_CODE: c,
      SECUCODE: c + '.SH',
      SECURITY_NAME_ABBR: '样本' + c,
      f103: undefined
    }))
  }
});
const savedIndex = (time = '20261201100000') => ({
  load: async () => ({
    quotes: new Map([
      [
        idx,
        {
          name: '上证指数',
          symbol: idx,
          price: 1001,
          previousClose: 1000,
          date: time.slice(0, 4) + '-' + time.slice(4, 6) + '-' + time.slice(6, 8),
          timestamp: time
        }
      ]
    ])
  })
});

test('两主机故障后冷却，后续批次直接使用备用且不重复遍历全市场', async (t) => {
  const f = fixtures(t, 600);
  let failed = 0;
  const backups = [];
  const json = async (raw) => {
    const url = new URL(raw);
    if (!url.hostname.startsWith('datacenter-')) {
      failed++;
      throw new Error('连接超时');
    }
    const codes = fallbacks(url);
    backups.push(codes.length);
    return backupData(codes);
  };
  const provider = new IndexAttributionProvider(f.bytes, json, () => now, savedIndex());
  const signal = new AbortController().signal;
  const v = await provider.load(idx, signal);
  assert.equal(v.coverageCount, 600);
  assert.equal(v.totalCount, 600);
  assert.equal(failed, 2);
  assert.deepEqual(
    backups.sort((a, b) => a - b),
    [101, 249, 250]
  );
  assert.deepEqual(v.concepts, []);
  assert.match(v.quoteSource, /腾讯/);
  assert.equal(v.missingConceptSymbols.length, 600);
  await provider.load(idx, signal);
  assert.equal(f.refRequests(), 2);
  assert.equal(failed, 2);
});

test('指数后到时，保留有效报价并仅对不同步与缺失成分补取，不能混入其它证券', async (t) => {
  const f = fixtures(t, 4);
  const requests = [];
  const json = async (raw) => {
    const url = new URL(raw);
    if (url.hostname.startsWith('datacenter-')) {
      const codes = fallbacks(url);
      requests.push(codes);
      return backupData([...codes, '680000']);
    }
    const codes = requested(url);
    requests.push(codes);
    if (requests.length === 1) return payload([quote('600000', 101, 100, { f124: now / 1000 - 500 }), quote('600001')]);
    return payload([]);
  };
  const provider = new IndexAttributionProvider(f.bytes, json, () => now, savedIndex());
  const snap = await provider.load(idx, new AbortController().signal);
  assert.deepEqual(requests[1], ['000001', '600002', '600003']);
  assert.deepEqual(requests[2], ['600000', '600002', '600003']);
  assert.equal(snap.coverageCount, 4);
  assert.equal(snap.groups[0].stocks.length, 4);
  assert.equal(snap.groups[0].stocks.find((x) => x.symbol === 'sh600000').quoteTime, now);
});

test('后续请求耗尽整轮预算时交付已取得的快照，手动取消不交付旧结果', async (t) => {
  const f = fixtures(t, 500);
  let mode = 'budget';
  const wait = (signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const timer = setTimeout(resolve, 2000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true }
      );
    });
  const provider = new IndexAttributionProvider(
    f.bytes,
    async (raw, signal) => {
      const codes = requested(new URL(raw));
      if (codes.includes('000001')) return payload(codes.map((c) => quote(c)));
      if (mode === 'cancel') cancel.abort();
      return wait(signal);
    },
    () => now,
    savedIndex(),
    100
  );
  const cancel = new AbortController();
  const v = await provider.load(idx, new AbortController().signal);
  assert.equal(v.coverageCount, 249);
  assert.match(v.note, /限时/);
  mode = 'cancel';
  await assert.rejects(provider.load(idx, cancel.signal), { name: 'AbortError' });
});

test('自定义休市日允许展示上日实际收盘，正常交易日拒绝同一陈旧结果', async (t) => {
  const f = fixtures(t, 1);
  const yesterday = Date.parse('2026-11-30T15:00:00+08:00') / 1000;
  const json = async (raw) => {
    const u = new URL(raw);
    if (!u.searchParams.has('secids')) return backupData([]);
    return payload(requested(u).map((c) => quote(c, 101, 100, { f124: yesterday })));
  };
  const provider = new IndexAttributionProvider(f.bytes, json, () => now, savedIndex('20261130150000'));
  const signal = new AbortController().signal;
  const snap = await provider.load(idx, signal, ['2026-12-01']);
  assert.equal(snap.tradeDate, '2026-11-30');
  await assert.rejects(provider.load(idx, signal), /指数行情暂不可用/);
  await assert.rejects(provider.load('sz399001', signal), /前十大权重/);
});

test('权重舍入到零的成分不计入覆盖，明确无成交的行情不触发重复查询', async (t) => {
  const ref = joinCsiReference(
    parse([refRow('600001'), refRow('600002')], 'cons'),
    parse([refRow('600001', 100), refRow('600002', 0)], 'closeweight')
  );
  assert.equal(ref.totalCount, 2);
  assert.deepEqual([...ref.weights.keys()], ['sh600001']);
  const f = fixtures(t, 20),
    calls = [];
  const json = async (raw) => {
    const codes = requested(new URL(raw));
    calls.push(codes);
    if (calls.length === 1)
      return payload(
        codes.filter((c) => c !== '600000').map((c) => quote(c, 101, 100, c === '600001' ? { f5: 0 } : {}))
      );
    return payload(codes.map((c) => quote(c)));
  };
  const provider = new IndexAttributionProvider(f.bytes, json, () => now, savedIndex());
  const snapshot = await provider.load(idx, new AbortController().signal);
  assert.deepEqual(calls[1], ['600000']);
  assert.equal(calls.length, 2);
  assert.equal(snapshot.coverageCount, 19);
});
