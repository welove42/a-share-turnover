import * as vscode from 'vscode';
import type {
  AttributionGroup,
  AttributionIndex,
  AttributionPeriod,
  AttributionSnapshot,
  AttributionStock
} from '../../shared/market-attribution';
import { session, shanghaiClock, statusBarRefreshAllowed, turnoverSession } from '../turnover/market';
import { IndexAttributionProvider } from './index-attribution';
import { withSectorDeadline } from './request';

type Selection = { index: AttributionIndex; period: AttributionPeriod; requestId: number; force?: boolean };
type Provider = {
  load(index: AttributionIndex, signal: AbortSignal, closedDates?: string[]): Promise<AttributionSnapshot>;
};
type Send = (message: unknown) => void;

const INDICES = ['sh000001', 'sh000300', 'sz' + '399001', 'sz' + '399006'];
const PERIODS = ['day', '5m', '30m'];
const REFRESH_MS = 60_000;
const MIN_MANUAL_MS = 10_000;
const SAMPLE_TOLERANCE_MS = 70_000;
const INTERVAL_QUOTE_SKEW_MS = 60_000;
const KEEP_MS = 33 * 60_000;

function tradingSegment(at: number): string | undefined {
  const time = shanghaiClock(new Date(at));
  if (time.minute >= 570 && time.minute <= 690) return `${time.date}:morning`;
  if (time.minute >= 780 && time.minute <= 900) return `${time.date}:afternoon`;
}

function groupWithStocks(group: AttributionGroup, stocks: AttributionStock[]): AttributionGroup {
  return {
    name: group.name,
    count: stocks.length,
    points: stocks.reduce((sum, stock) => sum + stock.points, 0),
    weightPercent: stocks.reduce((sum, stock) => sum + stock.weightPercent, 0),
    stocks
  };
}

/** 用同一参考权重下的个股当日贡献作差；不跨交易日或午休拼接。 */
export function intervalAttribution(
  latest: AttributionSnapshot,
  previous: AttributionSnapshot,
  period: Exclude<AttributionPeriod, 'day'>
): AttributionSnapshot | undefined {
  const target = period === '5m' ? 5 * 60_000 : 30 * 60_000;
  const segment = tradingSegment(latest.asOf);
  if (
    !segment ||
    segment !== tradingSegment(previous.asOf) ||
    latest.index !== previous.index ||
    latest.tradeDate !== previous.tradeDate ||
    !latest.weightDate ||
    latest.weightDate !== previous.weightDate ||
    latest.weightSource !== previous.weightSource ||
    Math.abs(latest.asOf - previous.asOf - target) > SAMPLE_TOLERANCE_MS ||
    Math.abs(latest.indexPrice - latest.indexPoints - (previous.indexPrice - previous.indexPoints)) > 0.001 ||
    previous.indexPrice <= 0
  )
    return;
  const before = new Map(previous.groups.flatMap((group) => group.stocks).map((stock) => [stock.symbol, stock]));
  const matched = new Map<string, AttributionStock>();
  for (const group of latest.groups)
    for (const stock of group.stocks) {
      const old = before.get(stock.symbol);
      if (
        !old ||
        Math.abs(old.weightPercent - stock.weightPercent) > 0.000001 ||
        !Number.isFinite(old.quoteTime) ||
        !Number.isFinite(stock.quoteTime) ||
        stock.quoteTime! <= old.quoteTime! ||
        Math.abs(stock.quoteTime! - latest.asOf) > INTERVAL_QUOTE_SKEW_MS ||
        Math.abs(old.quoteTime! - previous.asOf) > INTERVAL_QUOTE_SKEW_MS ||
        old.changePercent <= -100
      )
        continue;
      const changePercent = 100 * ((100 + stock.changePercent) / (100 + old.changePercent) - 1);
      const points = stock.points - old.points;
      if (!Number.isFinite(changePercent) || !Number.isFinite(points)) continue;
      matched.set(stock.symbol, { ...stock, changePercent, points });
    }
  if (!matched.size) return;
  const groups = latest.groups
    .map((group) =>
      groupWithStocks(
        group,
        group.stocks.map((stock) => matched.get(stock.symbol)).filter((x): x is AttributionStock => !!x)
      )
    )
    .filter((group) => group.count);
  const concepts = latest.concepts
    .map((group) =>
      groupWithStocks(
        group,
        group.stocks.map((stock) => matched.get(stock.symbol)).filter((x): x is AttributionStock => !!x)
      )
    )
    .filter((group) => group.count);
  const calculatedPoints = groups.reduce((sum, group) => sum + group.points, 0);
  const indexPoints = latest.indexPrice - previous.indexPrice;
  return {
    ...latest,
    period,
    fromTime: previous.asOf,
    indexPoints,
    indexPercent: (100 * indexPoints) / previous.indexPrice,
    coverageCount: matched.size,
    coverageWeightPercent: [...matched.values()].reduce((sum, stock) => sum + stock.weightPercent, 0),
    missingConceptSymbols: latest.missingConceptSymbols?.filter((symbol) => matched.has(symbol)),
    missingConceptCount: undefined,
    calculatedPoints,
    residualPoints: indexPoints - calculatedPoints,
    groups,
    concepts,
    note: `${latest.note} 区间只计入两端均有有效且已更新报价的成分；个股报价与指数两端时间最多相差一分钟，实际时间可能略有差异。`
  };
}

function snapshotFreshness(snapshot: AttributionSnapshot, now: Date, closedDates: string[]) {
  const clock = session(now, closedDates);
  let expected = clock.date;
  if (clock.phase === 'closed' || clock.phase === 'before') {
    const day = new Date(clock.date + 'T12:00:00+08:00');
    let previous: ReturnType<typeof session>;
    do {
      day.setUTCDate(day.getUTCDate() - 1);
      previous = session(day, closedDates);
    } while (previous.phase === 'closed');
    expected = previous.date;
  }
  const warnings: string[] = [];
  if (snapshot.tradeDate < expected)
    warnings.push(`行情已过期：当前为 ${snapshot.tradeDate} 历史快照，最近交易日为 ${expected}。`);
  else if (session(new Date(snapshot.asOf), closedDates).phase === 'closed')
    warnings.push(`行情日期 ${snapshot.tradeDate} 在交易日历中为休市日，最近交易日为 ${expected}，请核实来源时间。`);
  const closingTime = Date.parse(snapshot.tradeDate + 'T15:00:00+08:00');
  const intraday = snapshot.asOf < closingTime;
  if (intraday && now.getTime() >= closingTime) {
    const { time } = shanghaiClock(new Date(snapshot.asOf));
    warnings.push(`仅取得 ${snapshot.tradeDate} ${time} 的盘中快照，尚未确认当天收盘行情。`);
  } else if (!intraday && now.getTime() < closingTime) {
    warnings.push('来源的指数行情时间已到 15:00，当前交易时段尚未结束，收盘行情仍待确认。');
  } else if (!intraday) {
    // 核对全部已覆盖成分。指数先取得收盘价时，部分个股行情仍可能停在收盘集合竞价前。
    const pending = snapshot.groups.reduce(
      (count, group) =>
        count +
        group.stocks.filter((stock) => !Number.isFinite(stock.quoteTime) || stock.quoteTime! < closingTime).length,
      0
    );
    if (pending)
      warnings.push(
        `指数行情已到达收盘时点，已覆盖成分中有 ${pending} 只尚无 15:00 或之后的报价，行业收盘贡献仍待确认。`
      );
  }
  const warning = [snapshot.referenceWarning, ...warnings].filter(Boolean).join(' ');
  return { warning: warning || undefined, note: warnings.join(' ') || (intraday ? '盘中快照，待当日收盘确认。' : '') };
}

function displaySnapshot(snapshot: AttributionSnapshot, now: Date, closedDates: string[]): AttributionSnapshot {
  const limit = (groups: AttributionGroup[]) => {
    const byMagnitude = (a: AttributionGroup, b: AttributionGroup) => Math.abs(b.points) - Math.abs(a.points);
    return [
      ...groups
        .filter((group) => group.points > 0)
        .sort(byMagnitude)
        .slice(0, 20),
      ...groups
        .filter((group) => group.points < 0)
        .sort(byMagnitude)
        .slice(0, 20)
    ].map((group) => ({
      ...group,
      stocks: [...group.stocks].sort((a, b) => Math.abs(b.points) - Math.abs(a.points)).slice(0, 10)
    }));
  };
  const { missingConceptSymbols, ...visible } = snapshot;
  const missingConceptCount = missingConceptSymbols?.length ?? snapshot.missingConceptCount;
  const lowCoverage =
    snapshot.coverageWeightPercent !== null && snapshot.coverageWeightPercent < 80
      ? `当前仅覆盖参考权重的 ${snapshot.coverageWeightPercent.toFixed(2)}%，排名只代表已覆盖成分。`
      : '';
  const missingConceptNote = missingConceptCount
    ? `有 ${missingConceptCount} 只有效行情缺少概念标签，概念排名仅含已知归属。`
    : '';
  const freshness = snapshotFreshness(snapshot, now, closedDates);
  return {
    ...visible,
    freshnessWarning: freshness.warning,
    missingConceptCount,
    groups: limit(snapshot.groups),
    concepts: limit(snapshot.concepts),
    note: `${freshness.note}${lowCoverage}${snapshot.note} ${missingConceptNote}各方向展示贡献前20个板块，每个板块展示贡献绝对值前10只个股。`
  };
}

export class AttributionController {
  active = false;
  inflight?: Promise<void>;
  private abort?: AbortController;
  private generation = 0;
  private selection?: Selection;
  private history = new Map<AttributionIndex, AttributionSnapshot[]>();
  private lastAttempt = new Map<AttributionIndex, number>();
  private lastSuccess = new Map<AttributionIndex, number>();
  private lastFailure = new Map<AttributionIndex, string>();
  private displayed?: AttributionSnapshot;

  constructor(
    private readonly now: () => Date,
    private readonly send: Send,
    private readonly provider: Provider = new IndexAttributionProvider(),
    private readonly closedDates: () => string[] = () => []
  ) {}

  request(value: any) {
    if (
      !value ||
      !INDICES.includes(value.index) ||
      !PERIODS.includes(value.period) ||
      !Number.isSafeInteger(value.requestId) ||
      value.requestId < 1 ||
      (value.force !== undefined && typeof value.force !== 'boolean')
    )
      return;
    const next: Selection = {
      index: value.index,
      period: value.period,
      requestId: value.requestId,
      force: value.force
    };
    if (this.selection && this.selection.index !== next.index) this.cancelPending();
    this.active = true;
    this.selection = next;
    this.displayed = undefined;
    const now = this.now().getTime();
    const last = this.lastSuccess.get(next.index) ?? -Infinity;
    const attempt = this.lastAttempt.get(next.index) ?? -Infinity;
    const failure = this.lastFailure.get(next.index);
    if (
      !this.inflight &&
      !failure &&
      now >= last &&
      now - last < REFRESH_MS &&
      (!next.force || now - attempt < MIN_MANUAL_MS)
    ) {
      this.publish();
      return;
    }
    if (!this.inflight && now >= attempt && now - attempt < MIN_MANUAL_MS) {
      this.reportFailure(failure ? `${failure} 请稍后再刷新。` : '请求过于频繁，请稍后再刷新。');
      return;
    }
    this.load();
  }

  private message(status: 'loading' | 'ready' | 'error', extra: object = {}) {
    if (this.active && this.selection) this.send({ type: 'attribution', ...this.selection, status, ...extra });
  }

  private reportFailure(message: string) {
    const previous = this.selection && this.history.get(this.selection.index)?.at(-1);
    const warning = previous && snapshotFreshness(previous, this.now(), this.closedDates()).warning;
    this.message('error', { message: warning ? `${message} 上次快照：${warning}` : message });
  }

  private baseline(latest: AttributionSnapshot, period: '5m' | '30m'): AttributionSnapshot | undefined {
    const target = period === '5m' ? 5 * 60_000 : 30 * 60_000;
    return (this.history.get(latest.index) || [])
      .filter(
        (candidate) =>
          candidate.asOf < latest.asOf && Math.abs(latest.asOf - candidate.asOf - target) <= SAMPLE_TOLERANCE_MS
      )
      .sort((a, b) => Math.abs(latest.asOf - a.asOf - target) - Math.abs(latest.asOf - b.asOf - target))
      .find((candidate) => !!intervalAttribution(latest, candidate, period));
  }

  private publish() {
    if (!this.active || !this.selection) return;
    const history = this.history.get(this.selection.index);
    const latest = history?.at(-1);
    if (!latest) {
      this.message('error', { message: '尚无可用的归因数据，请稍后刷新。' });
      return;
    }
    const five = this.baseline(latest, '5m'),
      thirty = this.baseline(latest, '30m');
    const availablePeriods = { day: true, '5m': !!five, '30m': !!thirty };
    let data: AttributionSnapshot | undefined = latest;
    if (this.selection.period !== 'day') {
      const prior = this.selection.period === '5m' ? five : thirty;
      data = prior && intervalAttribution(latest, prior, this.selection.period);
    }
    if (!data) {
      this.displayed = undefined;
      this.message('error', {
        message: '该时段暂缺同一交易日、同一交易时段的有效行情样本。',
        availablePeriods,
        resetPeriod: true
      });
      return;
    }
    this.displayed = displaySnapshot({ ...data, availablePeriods }, this.now(), this.closedDates());
    this.message('ready', { data: this.displayed });
  }

  private load() {
    if (!this.active || !this.selection) return;
    if (this.inflight) {
      this.message('loading', { message: '正在获取指数行情和成分数据…' });
      return;
    }
    const index = this.selection.index,
      generation = ++this.generation;
    const abort = (this.abort = new AbortController());
    this.lastAttempt.set(index, this.now().getTime());
    this.displayed = undefined;
    this.message('loading', { message: '正在获取指数行情和成分数据…' });
    const pending = (async () => {
      try {
        const data = await withSectorDeadline(
          abort.signal,
          30_000,
          (signal) => this.provider.load(index, signal, this.closedDates()),
          '归因数据请求超时'
        );
        if (abort.signal.aborted || generation !== this.generation || !this.active || this.selection?.index !== index)
          return;
        if (data.index !== index || data.period !== 'day' || !Number.isFinite(data.asOf))
          throw new Error('归因数据与所选指数不符');
        const history = this.history.get(index) || [];
        const previous = history.at(-1);
        if (previous && data.asOf < previous.asOf) throw new Error('新返回的指数行情早于当前快照，请稍后重试');
        // 每个自然分钟仅留最新快照，避免频繁手动刷新挤掉30分钟的历史样本。
        const retained = history.filter(
          (old) =>
            old.tradeDate === data.tradeDate &&
            old.asOf >= data.asOf - KEEP_MS &&
            old.asOf < data.asOf &&
            Math.floor(old.asOf / 60_000) !== Math.floor(data.asOf / 60_000)
        );
        retained.push(data);
        this.history.set(index, retained.slice(-40));
        this.lastSuccess.set(index, this.now().getTime());
        this.lastFailure.delete(index);
        this.publish();
      } catch (error) {
        if (!abort.signal.aborted && generation === this.generation && this.active && this.selection?.index === index) {
          const message = error instanceof Error ? error.message : '归因数据暂不可用，请稍后刷新。';
          this.lastFailure.set(index, message);
          this.reportFailure(message);
        }
      } finally {
        if (generation === this.generation) {
          this.abort = undefined;
          this.inflight = undefined;
        }
      }
    })();
    this.inflight = pending;
  }

  tick(closedDates: string[] = []) {
    if (!this.active || !this.selection || this.inflight) return;
    const now = this.now();
    const attempt = this.lastAttempt.get(this.selection.index) ?? -Infinity;
    const clock = turnoverSession(now, closedDates);
    if (
      (clock.phase === 'trading' || (clock.phase === 'settling' && statusBarRefreshAllowed(clock, attempt))) &&
      now.getTime() - attempt >= REFRESH_MS
    )
      this.load();
  }

  pause() {
    this.cancelPending();
  }
  resume() {
    if (this.active && this.selection) this.request({ ...this.selection, force: false });
  }
  leave() {
    this.active = false;
    this.displayed = undefined;
    this.cancelPending();
  }
  dispose() {
    this.leave();
    this.history.clear();
    this.lastAttempt.clear();
    this.lastSuccess.clear();
    this.lastFailure.clear();
  }

  private cancelPending() {
    if (this.inflight && this.selection) this.lastAttempt.delete(this.selection.index);
    this.generation++;
    this.abort?.abort();
    this.abort = undefined;
    this.inflight = undefined;
  }

  openStock(symbol: unknown) {
    if (!this.active || typeof symbol !== 'string' || !this.displayed) return;
    if (
      !this.displayed.groups.some((group) => group.stocks.some((stock) => stock.symbol === symbol)) &&
      !this.displayed.concepts.some((group) => group.stocks.some((stock) => stock.symbol === symbol))
    )
      return;
    void vscode.commands.executeCommand(['welove42', 'aShareTurnover', 'stocks', 'openChart'].join('.'), symbol);
  }

  analyze() {
    if (this.active && this.displayed && this.displayed.coverageCount > 0)
      void vscode.commands.executeCommand('welove42.aShareTurnover.ai.attribution', this.displayed);
  }
}
