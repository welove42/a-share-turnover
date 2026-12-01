import { readFirstSheet } from 'xls-reader';
import { requestBuffer, requestJson } from '../../core/network/http';
import type {
  AttributionIndex,
  AttributionGroup,
  AttributionSnapshot,
  AttributionStock
} from '../../shared/market-attribution';
import { normalizeDate, shanghaiClock, session } from '../turnover/market';
import { StockProvider } from '../watchlist/quotes';

const CSI = 'https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile';
const QUOTE_HOSTS = ['push2.eastmoney.com', '82.push2.eastmoney.com'];
const QUOTE_FIELDS = 'f12,f13,f14,f2,f18,f5,f100,f103,f124';
const BATCH_SIZE = 250;
const MAX_QUOTE_LAG = 2 * 60_000;
const NAMES = { sh000001: '上证指数', sh000300: '沪深300' } as const;
type SupportedIndex = keyof typeof NAMES;
type TableKind = 'cons' | 'closeweight';
interface ReferenceTable {
  date: string;
  members: Set<string>;
  weights: Map<string, number>;
}
interface IndexReference {
  membershipDate: string;
  weightDate: string;
  totalCount: number;
  weights: Map<string, number>;
  excludedBCount: number;
}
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

// 文件日期和指数代码来自工作表内的每一行。HTTP 更新时间不表示成员或权重生效日期。
export function parseCsiTable(
  rows: readonly (readonly unknown[])[],
  index: SupportedIndex,
  kind: TableKind
): ReferenceTable {
  const header = rows[0] || [];
  const position = (field: string) => {
    const col = header.findIndex((x) => typeof x === 'string' && x.replace(/\s+/g, '').toLowerCase() === field);
    if (col < 0) throw new Error('中证指数文件缺少必要列');
    return col;
  };
  const dateCol = position('日期date'),
    indexCol = position('指数代码indexcode'),
    stockCol = position('成份券代码constituentcode'),
    exchangeCol = position('交易所exchange');
  const weightCol = kind === 'closeweight' ? position('权重(%)weight') : -1;
  let date = '';
  const members = new Set<string>(),
    weights = new Map<string, number>();
  for (const row of rows.slice(1)) {
    const rawDate = String(row[dateCol] ?? ''),
      code = row[stockCol],
      market = row[exchangeCol];
    const rowDate = normalizeDate(rawDate);
    const prefix = market === '上海证券交易所' ? 'sh' : market === '深圳证券交易所' ? 'sz' : undefined;
    if (
      row[indexCol] !== index.slice(2) ||
      !prefix ||
      typeof code !== 'string' ||
      !/^\d{6}$/.test(code) ||
      (date && rowDate !== date)
    )
      throw new Error('中证指数文件的日期、市场或证券代码不符');
    date = rowDate;
    const symbol = prefix + code;
    if (members.has(symbol)) throw new Error('中证指数文件存在重复成分');
    members.add(symbol);
    if (weightCol >= 0) {
      const weight = row[weightCol];
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 100)
        throw new Error('中证指数成分权重无效');
      weights.set(symbol, weight);
    }
  }
  if (!members.size || (index === 'sh000300' && members.size !== 300)) throw new Error('中证指数成分记录不完整');
  if (kind === 'closeweight') {
    const sum = Array.from(weights.values()).reduce((a, b) => a + b, 0);
    // 文件以千分之一个百分点公布，可因逐行舍入而略偏离 100%。
    if (Math.abs(sum - 100) > 0.0005 * members.size + 0.01) throw new Error('中证指数权重合计异常');
  }
  return { date, members, weights };
}

export function joinCsiReference(members: ReferenceTable, weightTable: ReferenceTable): IndexReference {
  if (weightTable.date > members.date) throw new Error('成分名单日期早于权重日期');
  const weights = new Map<string, number>();
  let excludedBCount = 0;
  for (const symbol of members.members) {
    if (symbol.startsWith('sh900')) {
      excludedBCount++;
      continue;
    }
    const weight = weightTable.weights.get(symbol);
    if (weight !== undefined && weight > 0) weights.set(symbol, weight);
  }
  return {
    membershipDate: members.date,
    weightDate: weightTable.date,
    totalCount: members.members.size,
    weights,
    excludedBCount
  };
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
  if (reference.membershipDate > tradeDate) throw new Error('指数行情日期早于成分名单，请等待同一交易日行情');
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
    weightSource: '中证指数公开收盘权重',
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
    note: `成分名单截至 ${reference.membershipDate}，覆盖比例按 ${reference.weightDate} 的参考权重计算${excluded}。公开权重舍入为零、无成交、跨日或有效行情与指数相差超过两分钟的成分未计入。调样、权重变动、除权除息及未覆盖成分会影响差额。行业及概念采用东方财富分类，缺少行业的成分归入“未分类”。概念可能重叠，各项不可相加。`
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
  private readonly cached = new Map<SupportedIndex, { at: number; reference: IndexReference }>();
  private preferredHost = QUOTE_HOSTS[0];
  private readonly retryAt = new Map<string, number>();
  private readonly tags = new Map<string, { date: string; concepts: string[] }>();
  constructor(
    private readonly bytes = requestBuffer,
    private readonly json = requestJson,
    private readonly now = Date.now,
    private readonly indexBackup = new StockProvider(),
    private readonly budgetMs = 24_000
  ) {}

  private async reference(index: SupportedIndex, signal: AbortSignal): Promise<IndexReference> {
    const now = this.now(),
      cached = this.cached.get(index);
    if (cached && now >= cached.at && now - cached.at < 60 * 60_000) return cached.reference;
    const code = index.slice(2);
    const read = async (kind: TableKind) => {
      const b = await this.bytes(`${CSI}/${kind}/${code}${kind}.xls`, signal, {
        Referer: 'https://www.csindex.com.cn/'
      });
      signal.throwIfAborted();
      if (b.length < 512 || b.readBigUInt64BE(0) !== 0xd0cf11e0a1b11ae1n)
        throw new Error('中证指数未提供有效的 XLS 文件');
      const sheet = readFirstSheet(b);
      if (!sheet) throw new Error('中证指数文件没有工作表');
      return parseCsiTable(sheet.rows, index, kind);
    };
    const [members, weights] = await Promise.all([read('cons'), read('closeweight')]);
    const reference = joinCsiReference(members, weights);
    this.cached.set(index, { at: now, reference });
    return reference;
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

  async load(index: AttributionIndex, signal: AbortSignal, closedDates: string[] = []): Promise<AttributionSnapshot> {
    if (index !== 'sh000001' && index !== 'sh000300')
      throw new Error('国证公开数据仅提供前十大权重，无法计算全指数行业贡献');
    signal.throwIfAborted();
    const budget = AbortSignal.timeout(this.budgetMs);
    const active = AbortSignal.any([signal, budget]);
    const reference = await this.reference(index, active);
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
    if (budget.aborted) snapshot.note = '本轮限时内仅取得部分批次。' + snapshot.note;
    return snapshot;
  }
}
