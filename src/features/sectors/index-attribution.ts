import { requestBuffer, requestJson } from '../../core/network/http';
import type {
  AttributionIndex,
  AttributionGroup,
  AttributionSnapshot,
  AttributionStock
} from '../../shared/market-attribution';
import { shanghaiClock, session } from '../turnover/market';
import { StockProvider } from '../watchlist/quotes';
import { CsiReferenceProvider, NAMES, type IndexReference, type SupportedIndex } from './attribution-reference';
import { SseAttributionSource } from './sse-attribution';
import { withSectorDeadline } from './request';
export { parseCsiTable, joinCsiReference } from './attribution-reference';

const QUOTE_HOSTS = ['push2.eastmoney.com', '82.push2.eastmoney.com'];
const QUOTE_FIELDS = 'f12,f13,f14,f2,f18,f5,f100,f103,f124';
const BATCH_SIZE = 250;
const MAX_QUOTE_LAG = 2 * 60_000;
interface Quote {
  symbol: string;
  name: string;
  price: number;
  previousClose: number;
  timestamp: number;
  industry: string;
  concepts?: string[];
  tencent?: boolean;
}

function label(x: unknown): string {
  return typeof x === 'string' && x.trim() && !/^[-—]+$/.test(x.trim()) ? x.trim() : '';
}
export function parseAttributionQuotes(data: any, wanted: ReadonlySet<string>, now: number): Quote[] {
  if (data?.rc !== 0 || !Array.isArray(data.data?.diff)) throw new Error('东财批量行情暂不可用');
  const result: Quote[] = [];
  for (const x of data.data.diff) {
    const market = x?.f13 === 1 ? 'sh' : x?.f13 === 0 ? 'sz' : '';
    const symbol = market + x?.f12;
    if (
      !market ||
      !wanted.has(symbol) ||
      !Number.isFinite(x.f2) ||
      x.f2 <= 0 ||
      !Number.isFinite(x.f18) ||
      x.f18 <= 0 ||
      !Number.isFinite(x.f5) ||
      x.f5 <= 0 ||
      !Number.isSafeInteger(x.f124) ||
      x.f124 < 1_000_000_000 ||
      x.f124 * 1000 > now + 60_000
    )
      continue;
    const concepts = label(x.f103).split(/[,，]/).map(label).filter(Boolean);
    result.push({
      symbol,
      name: label(x.f14) || symbol,
      price: x.f2,
      previousClose: x.f18,
      timestamp: x.f124 * 1000,
      industry: label(x.f100) || '未分类',
      concepts: typeof x.f103 === 'string' && x.f103 !== '-' ? [...new Set(concepts)] : undefined
    });
  }
  return result;
}

function addGroup(groups: Map<string, AttributionGroup>, name: string, stock: AttributionStock) {
  let group = groups.get(name);
  if (!group) {
    group = { name, points: 0, weightPercent: 0, count: 0, stocks: [] };
    groups.set(name, group);
  }
  group.points += stock.points;
  group.weightPercent += stock.weightPercent;
  group.count++;
  group.stocks.push(stock);
}

export function calculateIndexAttribution(
  index: SupportedIndex,
  reference: IndexReference,
  quotes: ReadonlyMap<string, Quote>
): AttributionSnapshot {
  const benchmark = quotes.get(index);
  if (!benchmark) throw new Error('未取得指数现价、昨收与行情时间');
  const tradeDate = shanghaiClock(new Date(benchmark.timestamp)).date;
  if (reference.membershipDate && reference.membershipDate > tradeDate)
    throw new Error('指数行情日期早于成分名单，请等待同一交易日行情');
  const sectors = new Map<string, AttributionGroup>(),
    themes = new Map<string, AttributionGroup>();
  const missingConceptSymbols: string[] = [];
  let coverageCount = 0,
    coverageWeightPercent = 0,
    calculatedPoints = 0;
  for (const [symbol, weightPercent] of reference.weights) {
    const q = quotes.get(symbol);
    if (!q || !sameQuoteWindow(q.timestamp, benchmark.timestamp)) continue;
    const rate = (q.price - q.previousClose) / q.previousClose;
    const points = ((benchmark.previousClose * weightPercent) / 100) * rate;
    const stock = { symbol, name: q.name, weightPercent, changePercent: 100 * rate, points, quoteTime: q.timestamp };
    coverageCount++;
    coverageWeightPercent += weightPercent;
    calculatedPoints += points;
    addGroup(sectors, q.industry, stock);
    if (!q.concepts) missingConceptSymbols.push(symbol);
    for (const concept of q.concepts || []) addGroup(themes, concept, stock);
  }
  if (!coverageCount) throw new Error('没有与指数同交易日且具备参考权重的成分行情');
  const indexPoints = benchmark.price - benchmark.previousClose;
  const sort = (groups: Map<string, AttributionGroup>) => [...groups.values()].sort((a, b) => b.points - a.points);
  const excluded = reference.excludedBCount ? `；${reference.excludedBCount}只B股缺少指数换汇基准，已排除` : '';
  const byShares = reference.basis === 'sseShares';
  const basis = byShares
    ? `采用东方财富当前上证成分名单（未提供生效日），按 ${reference.weightDate} 上交所 A 股发行股本与行情昨收计算相对权重。覆盖率仅指 A 股样本，排除 ${reference.excludedBCount} 只 B 股。`
    : `成分名单截至 ${reference.membershipDate}，覆盖比例按 ${reference.weightDate} 的参考权重计算${excluded}。公开权重舍入为零的成分未计入。`;
  return {
    index,
    indexName: NAMES[index],
    period: 'day',
    tradeDate,
    asOf: benchmark.timestamp,
    fromTime: null,
    indexPrice: benchmark.price,
    indexPoints,
    indexPercent: (100 * indexPoints) / benchmark.previousClose,
    weightDate: reference.weightDate,
    weightSource: byShares ? '备用估算 · 上交所 A 股发行股本 × 昨收' : '中证指数公开收盘权重',
    ...(byShares
      ? { referenceWarning: '中证参考表暂不可用，当前按沪市 A 股发行股本和昨收估算板块贡献，未使用官方收盘权重。' }
      : {}),
    quoteSource: benchmark.tencent ? '东方财富成分行情、腾讯指数行情' : '东方财富',
    estimated: true,
    coverageWeightPercent,
    coverageCount,
    missingConceptSymbols,
    missingConceptCount: missingConceptSymbols.length,
    totalCount: reference.totalCount,
    calculatedPoints,
    residualPoints: indexPoints - calculatedPoints,
    groups: sort(sectors),
    concepts: sort(themes),
    availablePeriods: { day: true, '5m': false, '30m': false },
    note: `${basis}无成交、跨日或有效行情与指数相差超过两分钟的成分未计入。调样、权重变动、除权除息及未覆盖成分会影响差额。行业及概念采用东方财富分类，缺少行业的成分归入“未分类”。概念可能重叠，各项不可相加。`
  };
}

// 午间及收盘后，来源可能再次发布同一收盘价，比较行情时间时限定在同一交易时段。
function tradingTimestamp(time: number): number {
  const clock = shanghaiClock(new Date(time));
  const openDate = Date.parse(clock.date + 'T00:00:00+08:00');
  if (clock.minute >= 900) return openDate + 900 * 60_000;
  if (clock.minute >= 690 && clock.minute < 780) return openDate + 690 * 60_000;
  return time;
}

function sameQuoteWindow(time: number, benchmarkTime: number): boolean {
  return (
    shanghaiClock(new Date(time)).date === shanghaiClock(new Date(benchmarkTime)).date &&
    Math.abs(tradingTimestamp(time) - tradingTimestamp(benchmarkTime)) <= MAX_QUOTE_LAG
  );
}

function timelyBenchmark(timestamp: number, now: number, closedDates: string[]): boolean {
  const clock = session(new Date(now), closedDates);
  return (
    timestamp <= now + 60_000 &&
    (clock.phase === 'closed' || clock.phase === 'before' || sameQuoteWindow(timestamp, now))
  );
}

export class IndexAttributionProvider {
  private readonly references: CsiReferenceProvider;
  private readonly sse: SseAttributionSource;
  private sseFallbackAt = -Infinity;
  private preferredHost = QUOTE_HOSTS[0];
  private readonly retryAt = new Map<string, number>();
  private readonly tags = new Map<string, { date: string; concepts: string[] }>();
  constructor(
    bytes = requestBuffer,
    private readonly json = requestJson,
    private readonly now = Date.now,
    private readonly indexBackup = new StockProvider(),
    private readonly budgetMs = 24_000
  ) {
    this.references = new CsiReferenceProvider(bytes, json, now);
    this.sse = new SseAttributionSource(json);
  }

  attach(storage: Parameters<CsiReferenceProvider['attach']>[0]) {
    this.references.attach(storage);
  }

  private async backupStocks(symbols: string[], signal: AbortSignal): Promise<Quote[]> {
    if (!symbols.length) return [];
    const now = this.now(),
      [year, month] = shanghaiClock(new Date(now)).date.split('-').map(Number);
    // 财报只用作批量证券代码索引；f* 列独立取实时行情，并逐条核对证券和报价时间。
    const reportingDate =
      month >= 11 ? `${year}-09-30` : month >= 9 ? `${year}-06-30` : month >= 5 ? `${year}-03-31` : `${year - 1}-09-30`;
    const securities = symbols.map((s) => '"' + s.slice(2) + '.' + s.slice(0, 2).toUpperCase() + '"').join(',');
    const params = new URLSearchParams({
      reportName: 'RPT_LICO_FN_CPD',
      columns: 'SECUCODE,SECURITY_CODE,SECURITY_NAME_ABBR',
      filter: `(REPORTDATE='${reportingDate}')(SECUCODE in (${securities}))`,
      pageSize: String(symbols.length),
      pageNumber: '1',
      quoteColumns: 'f2,f18,f5,f100,f124',
      quoteType: '0',
      source: 'WEB',
      client: 'WEB'
    });
    const data = await this.json('https://datacenter-web.eastmoney.com/api/data/v1/get?' + params, signal, {
      Referer: 'https://data.eastmoney.com/'
    });
    if (data?.success !== true || !Array.isArray(data.result?.data)) throw new Error('东财数据中心行情暂不可用');
    const wanted = new Set(symbols);
    const diff = data.result.data.flatMap((row) => {
      const match = /^(\d{6})\.(SH|SZ)$/.exec(row?.SECUCODE);
      if (!match || row.SECURITY_CODE !== match[1] || !wanted.has(match[2].toLowerCase() + match[1])) return [];
      return [{ ...row, f13: match[2] === 'SH' ? 1 : 0, f12: match[1], f14: row.SECURITY_NAME_ABBR }];
    });
    const quotes = parseAttributionQuotes({ rc: 0, data: { diff } }, wanted, now);
    for (const quote of quotes) {
      const known = this.tags.get(quote.symbol);
      if (known && known.date === shanghaiClock(new Date(quote.timestamp)).date) quote.concepts = known.concepts;
    }
    return quotes;
  }

  private async backupIndex(index: SupportedIndex, signal: AbortSignal, closedDates: string[]): Promise<Quote[]> {
    const { quotes } = await this.indexBackup.load([index], signal);
    const q = quotes.get(index);
    if (!q || !q.price || !q.previousClose || !/^\d{14}$/.test(q.timestamp)) return [];
    const t = q.timestamp;
    const timestamp = Date.parse(q.date + 'T' + t.slice(8, 10) + ':' + t.slice(10, 12) + ':' + t.slice(12) + '+08:00');
    const now = this.now();
    if (!Number.isFinite(timestamp) || !timelyBenchmark(timestamp, now, closedDates)) return [];
    return [
      {
        symbol: index,
        name: q.name,
        price: q.price,
        previousClose: q.previousClose,
        timestamp,
        industry: '',
        tencent: true
      }
    ];
  }

  private async batch(
    symbols: string[],
    signal: AbortSignal,
    anchor: { index?: SupportedIndex; time?: number; closedDates: string[] }
  ): Promise<Quote[]> {
    const found = new Map<string, Quote>();
    const inactiveDate = new Map<string, string>();
    const index = anchor?.index;
    let missing = symbols;
    const needed = (date: string) =>
      symbols.filter((s) => !found.has(s) && (s === index || inactiveDate.get(s) !== date));
    const hosts = [this.preferredHost, ...QUOTE_HOSTS.filter((host) => host !== this.preferredHost)];
    for (const host of hosts) {
      signal.throwIfAborted();
      if ((this.retryAt.get(host) ?? 0) > this.now()) continue;
      const secids = missing.map((s) => (s.startsWith('sh') ? '1.' : '0.') + s.slice(2));
      const query = '/api/qt/ulist.np/get?secids=' + secids.join(',') + '&fields=' + QUOTE_FIELDS + '&fltt=2';
      try {
        const data = await this.json('https://' + host + query, AbortSignal.any([signal, AbortSignal.timeout(1500)]), {
          Referer: 'https://quote.eastmoney.com/'
        });
        const now = this.now();
        const wanted = new Set(missing);
        const batch = parseAttributionQuotes(data, wanted, now);
        for (const row of data.data.diff) {
          const symbol = (row?.f13 === 1 ? 'sh' : row?.f13 === 0 ? 'sz' : '') + row?.f12;
          if (
            wanted.has(symbol) &&
            row.f5 === 0 &&
            Number.isSafeInteger(row.f124) &&
            row.f124 >= 1_000_000_000 &&
            row.f124 * 1000 <= now + 60_000
          )
            inactiveDate.set(symbol, shanghaiClock(new Date(row.f124 * 1000)).date);
        }
        const benchmarkTime =
          anchor.time ??
          (index &&
            (
              batch.find((q) => q.symbol === index && timelyBenchmark(q.timestamp, now, anchor.closedDates)) ??
              found.get(index)
            )?.timestamp);
        if (benchmarkTime)
          for (const [symbol, q] of found) if (!sameQuoteWindow(q.timestamp, benchmarkTime)) found.delete(symbol);
        for (const q of batch) {
          if (q.symbol === index && !timelyBenchmark(q.timestamp, now, anchor.closedDates)) continue;
          if (benchmarkTime && !sameQuoteWindow(q.timestamp, benchmarkTime)) continue;
          found.set(q.symbol, q);
          if (q.concepts)
            this.tags.set(q.symbol, { date: shanghaiClock(new Date(q.timestamp)).date, concepts: q.concepts });
        }
        this.retryAt.delete(host);
        missing = needed(shanghaiClock(new Date(benchmarkTime ?? now)).date);
        if (!missing.length) {
          this.preferredHost = host;
          return [...found.values()];
        }
      } catch {
        signal.throwIfAborted();
        this.retryAt.set(host, this.now() + 30_000);
      }
    }
    signal.throwIfAborted();
    if (index && !found.has(index)) {
      const [benchmark] = await this.backupIndex(
        index,
        AbortSignal.any([signal, AbortSignal.timeout(2500)]),
        anchor.closedDates
      ).catch(() => []);
      signal.throwIfAborted();
      if (!benchmark) return [...found.values()];
      found.set(index, benchmark);
      for (const [symbol, q] of found) if (!sameQuoteWindow(q.timestamp, benchmark.timestamp)) found.delete(symbol);
      missing = needed(shanghaiClock(new Date(benchmark.timestamp)).date);
    }
    const stocks = await this.backupStocks(missing, AbortSignal.any([signal, AbortSignal.timeout(3000)])).catch(
      () => []
    );
    signal.throwIfAborted();
    return [...found.values(), ...stocks];
  }

  private async estimateShanghai(benchmark: Quote, signal: AbortSignal, closedDates: string[]) {
    const { reference, rows } = await this.sse.load(benchmark.timestamp, this.now(), closedDates, signal);
    const parsed = parseAttributionQuotes(
      { rc: 0, data: { diff: rows } },
      new Set(reference.weights.keys()),
      this.now()
    );
    const quotes = new Map([[benchmark.symbol, benchmark]]);
    for (const q of parsed) {
      const tags = this.tags.get(q.symbol);
      if (!q.concepts && tags?.date === shanghaiClock(new Date(q.timestamp)).date) q.concepts = tags.concepts;
      quotes.set(q.symbol, q);
    }
    const snapshot = calculateIndexAttribution('sh000001', reference, quotes);
    if ((snapshot.coverageWeightPercent ?? 0) < 95 || snapshot.coverageCount < reference.weights.size * 0.95)
      throw new Error('同一时段有效报价覆盖不足 95%');
    if (snapshot.groups.every((g) => g.name === '未分类')) throw new Error('东方财富未提供行业分类');
    return snapshot;
  }

  async load(index: AttributionIndex, signal: AbortSignal, closedDates: string[] = []): Promise<AttributionSnapshot> {
    if (index !== 'sh000001' && index !== 'sh000300')
      throw new Error('国证公开数据仅提供前十大权重，无法计算全指数行业贡献');
    signal.throwIfAborted();
    const budget = AbortSignal.timeout(this.budgetMs);
    const active = AbortSignal.any([signal, budget]);
    const sinceFallback = this.now() - this.sseFallbackAt;
    const cooling = index === 'sh000001' && sinceFallback >= 0 && sinceFallback < 5 * 60_000;
    const reference = cooling
      ? new Error('中证参考表暂不可用。')
      : await this.references
          .load(index, active)
          .catch((error) => (error instanceof Error ? error : new Error('中证参考表暂不可用。')));
    if (reference instanceof Error) {
      active.throwIfAborted();
      const [quote] = await this.batch([index], active, { index, closedDates }).catch(() => []);
      active.throwIfAborted();
      if (!quote) throw reference;
      let message = reference.message;
      if (index === 'sh000001') {
        try {
          const snapshot = await withSectorDeadline(
            active,
            8000,
            (s) => this.estimateShanghai(quote, s, closedDates),
            '备用数据请求超时'
          );
          active.throwIfAborted();
          if (!cooling) this.sseFallbackAt = this.now();
          return snapshot;
        } catch (fallbackError) {
          active.throwIfAborted();
          this.sseFallbackAt = -Infinity;
          const reason = fallbackError?.message || '';
          message +=
            ' 备用估算失败，' +
            (/^(上交所|东方财富|指数报价|同一时段|备用数据|没有与指数)/.test(reason)
              ? reason
              : '上交所股本或东方财富行情暂不可用。');
        }
      }
      const { date, time } = shanghaiClock(new Date(quote.timestamp));
      const percent = 100 * (quote.price / quote.previousClose - 1);
      const move = (percent > 0 ? '+' : '') + percent.toFixed(2) + '%';
      throw new Error(`${NAMES[index]} ${quote.price.toFixed(2)}（${move}，${date} ${time} 北京时间）。${message}`);
    }
    active.throwIfAborted();
    if (index === 'sh000001') this.sseFallbackAt = -Infinity;
    const symbols = [index, ...reference.weights.keys()];
    // 首批同时校验指数和行情源；行情源均失败时，无需继续请求全市场。
    const first = await this.batch(symbols.slice(0, BATCH_SIZE), active, { index, closedDates });
    const benchmark = first.find((q) => q.symbol === index);
    if (!benchmark) throw new Error('指数行情暂不可用，请稍后刷新');
    const quotes = new Map(first.map((q) => [q.symbol, q]));
    let offset = BATCH_SIZE;
    const worker = async () => {
      while (offset < symbols.length) {
        active.throwIfAborted();
        const batch = symbols.slice(offset, offset + BATCH_SIZE);
        offset += BATCH_SIZE;
        for (const q of await this.batch(batch, active, { time: benchmark.timestamp, closedDates }))
          quotes.set(q.symbol, q);
      }
    };
    try {
      await Promise.all([worker(), worker()]);
    } catch (error) {
      if (!budget.aborted || signal.aborted) throw error;
    }
    signal.throwIfAborted();
    const snapshot = calculateIndexAttribution(index, reference, quotes);
    if (reference.cacheNote) snapshot.note = reference.cacheNote + snapshot.note;
    if (budget.aborted) snapshot.note = '本轮限时内仅取得部分批次。' + snapshot.note;
    return snapshot;
  }
}
