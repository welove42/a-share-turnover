import type { requestJson } from '../../core/network/http';
import { previousTradingDate } from '../turnover/closed-snapshot';
import { session, shanghaiClock } from '../turnover/market';
import type { IndexReference } from './attribution-reference';

const ISSUE_PAGE = 1500;
const QUOTE_PAGE = 500;
const ISSUE_QUERY = 'COMMON_SSE_SJ_GPSJ_GBJG_L';
const MAX_ROWS = 4000;
const BAD_ISSUE = '上交所发行股本不完整或日期不符';
const BAD_LIST = '东方财富上证成分行情不完整或代码不符';

type IssueRow = {
  A_STOCK_CODE: string;
  B_STOCK_CODE: string;
  SEC_NAME: string;
  SECURITY_ABBR_A_FULL: string;
  SECURITY_ABBR_B_FULL: string;
  NUM: string;
  TRADE_DATE: string;
  ISSUE_VOL: string;
};
type Member = {
  SECURITY_CODE: string;
  INDEX_CODE: string;
  f12: string;
  f13: number;
  f18: number;
  f124: number;
};

function normalized(name: string) {
  return typeof name === 'string' ? name.normalize('NFKC').replace(/\s/g, '').toUpperCase() : '';
}

function issuedShares(rows: IssueRow[], date: string): Map<string, number> {
  const shares = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    if (row?.TRADE_DATE !== date.replaceAll('-', '') || Number(row.NUM) !== i + 1) throw new Error(BAD_ISSUE);
    const code = row.A_STOCK_CODE;
    if (code === '-' && /^900\d{3}$/.test(row.B_STOCK_CODE)) continue;
    if (typeof code !== 'string' || !/^6\d{5}$/.test(code)) throw new Error(BAD_ISSUE);
    if (/^900\d{3}$/.test(row.B_STOCK_CODE)) {
      // 同一公司两行都会带 A、B 代码。XD 等前缀可能截短证券简称，B 股简称含 B 或全角 Ｂ。
      const name = normalized(row.SEC_NAME);
      if (name === normalized(row.SECURITY_ABBR_B_FULL) || /B股?$/.test(name)) continue;
      const full = normalized(row.SECURITY_ABBR_A_FULL);
      const short = name.replace(/^(XD|XR|DR)/, '');
      if (!short || (name !== full && (name === short || !full.startsWith(short)))) throw new Error(BAD_ISSUE);
    }
    if (typeof row.ISSUE_VOL !== 'string' || !/^\d+(?:\.\d+)?$/.test(row.ISSUE_VOL)) throw new Error(BAD_ISSUE);
    const volume = Number(row.ISSUE_VOL);
    if (shares.has(code) || !Number.isFinite(volume) || volume <= 0) throw new Error(BAD_ISSUE);
    shares.set(code, volume); // 统一单位为万股，计算占比时单位相消。
  }
  return shares;
}

/** 独立于中证文件的上证综指备用估算。沪深300按调整股本加权，不能套用。 */
export class SseAttributionSource {
  private cached?: { date: string; shares: Map<string, number> };
  constructor(private readonly json: typeof requestJson) {}

  private async shares(date: string, signal: AbortSignal) {
    if (this.cached?.date === date) return this.cached.shares;
    const page = async (n: number) => {
      signal.throwIfAborted();
      const params = new URLSearchParams({
        sqlId: ISSUE_QUERY,
        ISSUE_VOL: '1',
        isPagination: 'true',
        'pageHelp.pageSize': String(ISSUE_PAGE),
        'pageHelp.pageNo': String(n),
        'pageHelp.beginPage': String(n),
        'pageHelp.cacheSize': '1',
        SEARCH_DATE: date
      });
      const data = await this.json('https://query.sse.com.cn/commonQuery.do?' + params, signal, {
        Referer: 'https://www.sse.com.cn/market/stockdata/structure/overview/'
      });
      const { total, pageCount, pageNo } = data?.pageHelp ?? {};
      if (
        data?.sqlId !== ISSUE_QUERY ||
        !Number.isSafeInteger(total) ||
        total < 2000 ||
        total > MAX_ROWS ||
        pageNo !== n ||
        pageCount !== Math.ceil(total / ISSUE_PAGE) ||
        !Array.isArray(data.result) ||
        data.result.length !== Math.min(ISSUE_PAGE, total - (n - 1) * ISSUE_PAGE)
      )
        throw new Error(BAD_ISSUE);
      return { total, rows: data.result as IssueRow[] };
    };
    // 发行股本按日固定，同一交易日只查一次。当前全市场超过 2,000 行。
    const [first, second] = await Promise.all([page(1), page(2)]);
    if (first.total !== second.total) throw new Error(BAD_ISSUE);
    const rows = first.rows.concat(second.rows);
    if (rows.length < first.total) {
      const third = await page(3);
      if (third.total !== first.total) throw new Error(BAD_ISSUE);
      rows.push(...third.rows);
    }
    if (rows.length !== first.total) throw new Error(BAD_ISSUE);
    signal.throwIfAborted();
    const shares = issuedShares(rows, date);
    this.cached = { date, shares };
    return shares;
  }

  private async constituents(signal: AbortSignal) {
    const page = async (n: number) => {
      signal.throwIfAborted();
      const query = new URLSearchParams({
        reportName: 'RPT_INDEX_COMPONENT',
        columns: 'ALL',
        pageNumber: String(n),
        pageSize: String(QUOTE_PAGE),
        source: 'WEB',
        client: 'WEB',
        filter: '(INDEX_CODE="000001")',
        sortColumns: 'SECURITY_CODE',
        sortTypes: '1',
        quoteColumns: 'f2,f5,f12,f13,f14,f18,f100,f103,f124',
        quoteType: '0'
      });
      const data = await this.json('https://datacenter-web.eastmoney.com/api/data/v1/get?' + query, signal, {
        Referer: 'https://data.eastmoney.com/'
      });
      const { count, pages, data: rows } = data?.result ?? {};
      if (
        data?.success !== true ||
        !Number.isSafeInteger(count) ||
        count < 2000 ||
        count > MAX_ROWS ||
        pages !== Math.ceil(count / QUOTE_PAGE) ||
        !Array.isArray(rows) ||
        rows.length !== Math.min(QUOTE_PAGE, count - (n - 1) * QUOTE_PAGE)
      )
        throw new Error(BAD_LIST);
      return { count, pages, rows: rows as Member[] };
    };
    const { count, pages, rows: first } = await page(1);
    const rows = [...first];
    for (let n = 2; n <= pages; n += 2) {
      for (const next of await Promise.all(n === pages ? [page(n)] : [page(n), page(n + 1)])) {
        if (next.count !== count) throw new Error(BAD_LIST);
        rows.push(...next.rows);
      }
    }
    return rows;
  }

  async load(benchmarkTime: number, now: number, closedDates: string[], signal: AbortSignal) {
    const clock = session(new Date(now), closedDates);
    const tradeDate = shanghaiClock(new Date(benchmarkTime)).date;
    const expected =
      clock.phase === 'closed' || clock.phase === 'before' ? previousTradingDate(clock.date, closedDates) : clock.date;
    const weightDate = previousTradingDate(tradeDate, closedDates);
    if (tradeDate !== expected || !weightDate) throw new Error('指数报价与最近交易日不符');
    // 一方失败后终止尚未返回的分页，避免退出或错误后继续请求。
    const cancel = new AbortController();
    const active = AbortSignal.any([signal, cancel.signal]);
    const [shares, rows] = await Promise.all([this.shares(weightDate, active), this.constituents(active)]).finally(() =>
      cancel.abort()
    );
    signal.throwIfAborted();
    const weights = new Map<string, number>();
    let previous = '',
      total = 0,
      excludedBCount = 0;
    for (const row of rows) {
      const code = row?.SECURITY_CODE;
      if (
        row?.INDEX_CODE !== '000001' ||
        typeof code !== 'string' ||
        !/^(6\d{5}|900\d{3})$/.test(code) ||
        code <= previous
      )
        throw new Error(BAD_LIST);
      previous = code;
      if (code.startsWith('900')) {
        excludedBCount++;
        continue;
      }
      if (
        row.f12 !== code ||
        row.f13 !== 1 ||
        !Number.isFinite(row.f18) ||
        row.f18 <= 0 ||
        !Number.isSafeInteger(row.f124) ||
        row.f124 < 1_000_000_000 ||
        row.f124 * 1000 > now + 60_000 ||
        shanghaiClock(new Date(row.f124 * 1000)).date !== tradeDate
      )
        throw new Error(BAD_LIST);
      // 全部成分的昨收参与分母，缺成交或行情过期的权重绝不分摊给其他成分。
      const cap = (shares.get(code) ?? 0) * row.f18;
      if (!Number.isFinite(cap) || cap <= 0) throw new Error(BAD_ISSUE);
      weights.set('sh' + code, cap);
      total += cap;
    }
    if (weights.size < 2000 || !Number.isFinite(total)) throw new Error(BAD_LIST);
    for (const [symbol, cap] of weights) weights.set(symbol, (cap / total) * 100);
    const reference: IndexReference = {
      basis: 'sseShares',
      membershipDate: null,
      weightDate,
      weights,
      totalCount: rows.length,
      excludedBCount
    };
    return { reference, rows };
  }
}
