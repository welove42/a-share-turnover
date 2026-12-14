'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { IndexAttributionProvider } = require('../dist/features/sectors/index-attribution.js');
const { SseAttributionSource } = require('../dist/features/sectors/sse-attribution.js');

const day = Date.parse('2026-12-14T10:30:00+08:00');
const signal = () => new AbortController().signal;

function source() {
  const calls = { files: 0, shares: 0, members: 0, index: 0 };
  const state = { now: day, date: '20261211', change: 1, amend: (_kind, _n, _data) => {} };
  const codes = Array.from({ length: 2000 }, (_, i) => String(600000 + i));
  const shares = codes.map((code, i) => ({
    A_STOCK_CODE: code,
    B_STOCK_CODE: i === 0 ? '900923' : '-',
    ISSUE_VOL: i === 0 ? '200.00' : '100.00',
    NUM: String(i + 1),
    SEC_NAME: i === 0 ? 'XD百联股' : '样本',
    SECURITY_ABBR_A_FULL: '百联股份',
    SECURITY_ABBR_B_FULL: '百联B股'
  }));
  shares.push({ ...shares[0], NUM: '2001', SEC_NAME: 'XD百联Ｂ', ISSUE_VOL: '90000.00' });
  const members = [...codes, '900923'];
  const bytes = async () => {
    calls.files++;
    throw new Error('下载超时');
  };
  const json = async (url, active) => {
    const { hostname, searchParams: params } = new URL(url);
    if (hostname === 'www.csindex.com.cn') return {};
    if (params.has('secids')) {
      calls.index++;
      return {
        rc: 0,
        data: {
          diff: [{ f12: '000001', f13: 1, f14: '上证指数', f18: 1000, f2: 1010, f5: 10, f124: state.now / 1000 }]
        }
      };
    }
    if (hostname === 'query.sse.com.cn') {
      calls.shares++;
      const n = Number(params.get('pageHelp.pageNo'));
      const data = {
        sqlId: params.get('sqlId'),
        pageHelp: { total: shares.length, pageNo: n, pageCount: 2 },
        result: shares.slice((n - 1) * 1500, n * 1500).map((r) => ({ ...r, TRADE_DATE: state.date }))
      };
      await state.amend('shares', n, data, params, active);
      return data;
    }
    calls.members++;
    const n = Number(params.get('pageNumber'));
    const data = {
      success: true,
      result: {
        count: members.length,
        pages: 5,
        data: members.slice((n - 1) * 500, n * 500).map((c) => ({
          SECURITY_CODE: c,
          INDEX_CODE: '000001',
          f12: c,
          f13: 1,
          f14: c,
          f18: 100,
          f2: 100 + state.change,
          f5: c === '600001' ? 0 : 10,
          f100: '行业',
          f124: state.now / 1000,
          f20: 1e11
        }))
      }
    };
    await state.amend('members', n, data, params, active);
    return data;
  };
  const provider = new IndexAttributionProvider(bytes, json, () => state.now, {
    load: async () => ({ quotes: new Map() })
  });
  return { provider, calls, state, json };
}

test('无缓存且中证全断时独立完成上证归因，A/B股不混用，停牌股留在权重分母，重新获取行情并定时回试主源', async () => {
  const { provider, calls, state } = source();
  const run = () => provider.load('sh000001', signal());
  const snap = await run();
  assert.deepEqual(calls, { files: 4, shares: 2, members: 5, index: 1 });
  assert.equal(snap.weightDate, '2026-12-11');
  assert.equal(snap.coverageCount, 1999);
  assert.equal(snap.totalCount, 2001);
  assert.match(snap.weightSource, /备用估算.*发行股本/);
  assert.match(snap.referenceWarning, /未使用官方收盘权重/);
  assert.match(snap.note, /未提供生效日.*排除 1 只 B 股/);
  assert.doesNotMatch(snap.note, /名单截至|null/);
  assert.ok(Math.abs(snap.groups[0].stocks[0].weightPercent - 200 / 2001) < 1e-9);
  assert.ok(Math.abs(snap.calculatedPoints - (10 * 2000) / 2001) < 1e-8);
  assert.ok(Math.abs(snap.residualPoints - 10 / 2001) < 1e-8);
  state.now += 60_000;
  state.change = -2;
  const second = await run();
  assert.ok(second.calculatedPoints < -19);
  assert.equal(second.asOf, state.now);
  assert.deepEqual(calls, { files: 4, shares: 2, members: 10, index: 2 });
  state.now += 240_000;
  await run();
  assert.equal(calls.files, 8);
  assert.equal(calls.shares, 2);
});

test('错误的股本日期、证券、报价日期和缺页不能冒充完整快照，报价覆盖不足时不出排名', async () => {
  for (const [kind, change] of [
    ['shares', (d) => (d.result[0].TRADE_DATE = '20261210')],
    ['shares', (d) => (d.result[1].A_STOCK_CODE = '600000')],
    ['shares', (d) => (d.result[0].SEC_NAME = '未知')],
    ['shares', (d) => (d.result[3].ISSUE_VOL = '0')],
    ['members', (d) => d.result.data.pop()],
    ['members', (d) => (d.result.data[0].INDEX_CODE = '000300')],
    ['members', (d) => (d.result.data[0].f12 = '600099')],
    ['members', (d) => (d.result.data[0].f124 -= 86400)],
    ['members', (d) => (d.result.data[0].f18 = 0)],
    ['members', (d) => (d.result.data[1].f18 = 50000)],
    ['members', (d) => (d.result.data[1] = d.result.data[0])],
    ['members', (d) => d.result.data.forEach((row) => (row.f124 -= 150))]
  ]) {
    const { provider, state } = source();
    state.amend = (k, n, d) => {
      if (k === kind && n === 1) change(d);
    };
    await assert.rejects(provider.load('sh000001', signal()), /备用估算失败.*(日期不符|代码不符|覆盖不足)/);
  }
});

test('备用行情行业全部缺失时不展示未分类排名，恢复后再次读取中证文件', async () => {
  const { provider, state, calls } = source();
  await provider.load('sh000001', signal());
  state.now += 60_000;
  state.amend = (kind, n, d) => {
    if (kind === 'members') for (const row of d.result.data) row.f100 = null;
  };
  await assert.rejects(provider.load('sh000001', signal()), /备用估算失败.*行业分类/);
  assert.equal(calls.files, 4);
  state.now += 60_000;
  state.amend = () => {};
  await provider.load('sh000001', signal());
  assert.equal(calls.files, 8);
});

test('上交所股本日期按报价交易日回溯周末和自定义休市，不用当前日期覆盖历史交易日', async () => {
  const { state, json, calls } = source();
  const sse = new SseAttributionSource(json);
  state.date = '20261210';
  const dates = [];
  state.amend = (k, n, d, p) => {
    if (k === 'shares') dates.push(p.get('SEARCH_DATE'));
  };
  await sse.load(day, day, ['2026-12-11'], signal());
  assert.deepEqual(dates, ['2026-12-10', '2026-12-10']);
  await assert.rejects(sse.load(day - 3 * 86400_000, day, [], signal()), /最近交易日/);
  assert.equal(calls.shares, 2);
  state.now += 86400_000;
  state.date = '20261214';
  await sse.load(state.now, state.now, [], signal());
  assert.equal(calls.shares, 4);
});

test('退出归因时终止股本与行情请求，沪深300不使用上证股本估算', async () => {
  const { provider, state, calls } = source();
  const cancel = new AbortController(),
    requests = [];
  state.amend = (_kind, _n, _d, _p, s) =>
    new Promise((resolve, reject) => {
      requests.push(s);
      s.addEventListener('abort', () => reject(s.reason), { once: true });
    });
  const task = provider.load('sh000001', cancel.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 3);
  cancel.abort();
  await assert.rejects(task, { name: 'AbortError' });
  assert.ok(requests.every((s) => s.aborted));
  await assert.rejects(provider.load('sh000300', signal()), /收盘权重表下载超时/);
  assert.equal(calls.members, 1);
  assert.equal(calls.shares, 2);
});
