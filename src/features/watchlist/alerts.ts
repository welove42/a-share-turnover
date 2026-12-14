import * as vscode from 'vscode';
import type { StockQuote } from '../../shared/types';
import { stockSession, timeToMinute } from '../turnover/market';
import { localClock, parseOverseasQuotes } from './overseas/controller';
import { normalizeOverseas } from './overseas/symbols';
import { isMainlandIndex, normalizeSymbols, percentText } from './quotes';
import { LimitAlertTracker, LIMIT_EVENT_LABELS } from './limit-alerts';
import { RapidAlertTracker, rapidOptions, type RapidMove } from './rapid-alerts';
const KEY = 'stockAlertDays';
const MEMBERSHIP_KEYS = ['stocks.symbols', 'stocks.hkSymbols', 'stocks.usSymbols'];
type AlertMembership = { a: string[]; hk: string[]; us: string[] };
type Market = keyof AlertMembership;

function rapidMessage(q, market: Market, move: RapidMove, events: string[]) {
  const up = move.direction === 'up';
  const currency = { a: '元', hk: '港元', us: '美元' }[market];
  const price = q.priceText || q.price.toFixed(market === 'a' ? 2 : 3);
  return (
    `${up ? '🔴' : '🟢'} ${q.name}（${q.symbol}）${[move.label, ...events].join('、')}，` +
    `${move.seconds} 秒内${up ? '上升' : '下降'} ${move.change.toFixed(2)} 个百分点，` +
    `${percentText(move.from)} → ${percentText(q.percent)}，现价 ${price} ${currency}`
  );
}

class StockAlerts {
  private readonly limits = new LimitAlertTracker();
  private readonly rapid = new RapidAlertTracker();
  private options: ReturnType<typeof rapidOptions>;
  private pauseListener?: vscode.Disposable;
  private membership: AlertMembership;
  declare context: any;
  declare stocks: any;
  declare now: () => Date;
  declare last: number;
  declare sent: any;
  declare write: Promise<void>;
  declare listener: vscode.Disposable;
  declare timer: NodeJS.Timeout | undefined;
  declare abort: AbortController | null | undefined;
  declare inflight: any;
  declare hidden: any;
  declare disposed: boolean | undefined;

  constructor(context, stocks, { now = () => new Date() } = {}) {
    this.context = context;
    this.stocks = stocks;
    this.now = now;
    this.last = -Infinity;
    const saved = context.globalState.get(KEY, {});
    this.sent = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {};
    this.write = Promise.resolve();
    this.membership = this.readMembership();
    this.options = this.readOptions();
    this.pauseListener = stocks.onDidChangePause?.(() => {
      this.abort?.abort();
      this.limits.clear();
      this.rapid.reset(this.now().getTime());
    });
    this.listener = vscode.workspace.onDidChangeConfiguration((e) => {
      const monitoringChanged =
        e.affectsConfiguration('aShareTurnover.stockAlerts.mode') ||
        e.affectsConfiguration('aShareTurnover.additionalClosedDates');
      if (monitoringChanged || e.affectsConfiguration('aShareTurnover.stockAlerts.rapid')) {
        this.options = this.readOptions();
        this.rapid.reset(this.now().getTime());
      }
      if (monitoringChanged || e.affectsConfiguration('aShareTurnover.stockAlerts.limitEvents')) {
        this.abort?.abort();
        this.last = -Infinity;
        this.limits.clear();
      }
      if (MEMBERSHIP_KEYS.some((key) => e.affectsConfiguration(`aShareTurnover.${key}`))) this.reconcileMembership();
    });
  }
  private readOptions() {
    const config = vscode.workspace.getConfiguration('aShareTurnover');
    return rapidOptions((key, fallback) => config.get(key, fallback));
  }
  private clearSamples(symbol?: string) {
    this.limits.clear(symbol);
    this.rapid.clear(symbol);
  }
  private readMembership(): AlertMembership {
    const config = vscode.workspace.getConfiguration('aShareTurnover');
    const read = (key: string, fallback: string[]) =>
      this.stocks.settings ? this.stocks.settings.get(key, fallback) : config.get(key, fallback);
    let a: string[] = [];
    try {
      a = normalizeSymbols(read('stocks.symbols', this.stocks.config.symbols || [])).sort();
    } catch {}
    const overseas = (market: 'hk' | 'us') => {
      try {
        const raw = read(`stocks.${market}Symbols`, this.stocks.overseas.symbols[market] || []);
        if (!Array.isArray(raw) || raw.length > 100) return [];
        return [...new Set<string>(raw.map((value) => normalizeOverseas(value, market)))].sort();
      } catch {
        return [];
      }
    };
    return { a, hk: overseas('hk'), us: overseas('us') };
  }
  private reconcileMembership() {
    const next = this.readMembership();
    if (['a', 'hk', 'us'].every((market) => JSON.stringify(this.membership[market]) === JSON.stringify(next[market])))
      return;
    for (const market of ['a', 'hk', 'us'] as const)
      for (const symbol of this.membership[market]) if (!next[market].includes(symbol)) this.clearSamples(symbol);
    this.membership = next;
    this.abort?.abort();
    this.last = -Infinity;
  }
  mode() {
    return vscode.workspace.getConfiguration('aShareTurnover').get('stockAlerts.mode', 'whenVisible');
  }
  allowed() {
    const mode = this.mode();
    return !this.disposed && !this.stocks.paused && (mode === 'always' || (mode === 'whenVisible' && !this.hidden));
  }
  clock(market, now = this.now()) {
    return market === 'a' ? stockSession(now, this.stocks.config.closedDates) : localClock(now, market);
  }
  fresh(q, market, clock = this.clock(market)) {
    if (
      !clock.polling ||
      q.cached ||
      q.date !== clock.date ||
      !/^\d{14}$/.test(q.timestamp || '') ||
      !Number.isFinite(q.percent)
    )
      return false;
    try {
      const lag = clock.minute - timeToMinute(q.timestamp.slice(8, 12));
      if (
        market === 'a' &&
        isMainlandIndex(q.symbol) &&
        (clock.phase === 'auction' || q.timestamp.slice(8, 12) < '0925')
      )
        return false;
      return lag >= 0 && lag <= 2;
    } catch {
      return false;
    }
  }
  check(quotes, market: Market) {
    this.reconcileMembership();
    if (!this.allowed()) {
      this.clearSamples();
      return;
    }
    if (!quotes.length) return;
    const now = this.now(),
      clock = this.clock(market, now);
    const symbols = market === 'a' ? this.stocks.config.symbols : this.stocks.overseas.symbols[market];
    const alerts: string[] = [];
    const limitEnabled =
      market === 'a' &&
      vscode.workspace.getConfiguration('aShareTurnover').get('stockAlerts.limitEvents', true) &&
      ['trading', 'settling'].includes(clock.phase);
    if (market === 'a' && !limitEnabled) this.limits.clear();
    for (const q of quotes) {
      if (!symbols.includes(q.symbol) || !this.fresh(q, market, clock)) {
        this.clearSamples(q.symbol);
        continue;
      }
      const events = limitEnabled
        ? this.limits.observe(q, now.getTime()).filter((event) => {
            const key = `${q.symbol}:${event}`;
            if (this.sent[key] === q.date) return false;
            this.sent[key] = q.date;
            return true;
          })
        : [];
      const key = `${q.symbol}:${q.percent > 0 ? 'up' : 'down'}`;
      const threshold = Math.abs(q.percent) > 7 && this.sent[key] !== q.date;
      if (threshold) this.sent[key] = q.date;
      let move = this.options.enabled ? this.rapid.observe(q, market, clock, now.getTime(), this.options) : undefined;
      if (move) {
        // 冷却只记上次通知的时间，窗口报价始终只留在内存。
        const rapidKey = `${q.symbol}:rapid-${move.direction}`;
        const previous = this.sent[rapidKey];
        const elapsed = Number.isFinite(previous) ? now.getTime() - previous : Infinity;
        if (elapsed >= 0 && elapsed < this.options.cooldownMs) move = undefined;
        else this.sent[rapidKey] = now.getTime();
      }
      if (!events.length && !threshold && !move) continue;
      const labels = events.map((event) => LIMIT_EVENT_LABELS[event].replace(/（.*）/, ''));
      if (threshold && !events.length) labels.push(q.percent > 0 ? '涨幅超过7%' : '跌幅超过7%');
      if (market === 'a') this.stocks.activity?.record(q, market, (move ? [move.label, ...labels] : labels).join('、'));
      // 同一报价无论命中多少规则，只产生一条通知和一个未读标记。
      if (move) alerts.push(rapidMessage(q, market, move, labels));
      else if (events.length)
        alerts.push(
          `${q.name}（${q.symbol}）${events.map((event) => LIMIT_EVENT_LABELS[event]).join('、')}，现价 ${q.price.toFixed(2)} 元（${q.percent > 0 ? '+' : ''}${q.percent.toFixed(2)}%）`
        );
      else if (threshold)
        alerts.push(`${q.name}（${q.symbol}）${q.percent > 0 ? '上涨' : '下跌'} ${Math.abs(q.percent).toFixed(2)}%`);
    }
    if (!alerts.length) return;
    const active = new Set([
      ...this.stocks.config.symbols,
      ...this.stocks.overseas.symbols.hk,
      ...this.stocks.overseas.symbols.us
    ]);
    this.sent = Object.fromEntries(Object.entries(this.sent).filter(([key]) => active.has(key.split(':')[0])));
    const saved = { ...this.sent };
    this.write = this.write
      .catch(() => {})
      .then(() => this.context.globalState.update(KEY, saved))
      .catch(() => {});
    const text = `自选股波动提醒：${alerts.slice(0, 5).join('；')}${alerts.length > 5 ? `；另有 ${alerts.length - 5} 只自选触发提醒` : ''}。`;
    void Promise.resolve(vscode.window.showWarningMessage(text)).catch(() => {});
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 1000);
  }
  async tick() {
    this.reconcileMembership();
    if (!this.allowed()) {
      this.clearSamples();
      return;
    }
    if (!this.hidden) {
      for (const market of ['a', 'hk', 'us'] as const) {
        const source = market === 'a' ? this.stocks : this.stocks.overseas;
        const symbols = market === 'a' ? source.config.symbols : source.symbols[market];
        const quotes: StockQuote[] = [];
        for (const symbol of symbols) {
          const quote = source.quotes.get(symbol);
          if (!quote || source.stale(symbol)) this.clearSamples(symbol);
          else quotes.push(quote);
        }
        this.check(quotes, market);
      }
      return;
    }
    // "Always" explicitly opts into monitoring even while the rest of the UI is hidden.
    if (this.inflight || this.now().getTime() - this.last < 10000) return;
    this.last = this.now().getTime();
    const abort = (this.abort = new AbortController());
    this.inflight = (async () => {
      for (const market of ['a', 'hk', 'us'] as const) {
        if (abort.signal.aborted || !this.allowed()) return;
        const clock = this.clock(market);
        const symbols =
          market === 'a'
            ? this.stocks.config.symbols.filter((symbol) => clock.phase !== 'auction' || !isMainlandIndex(symbol))
            : this.stocks.overseas.symbols[market];
        if (!symbols.length || !clock.polling) {
          for (const symbol of symbols) this.clearSamples(symbol);
          continue;
        }
        try {
          for (let i = 0; i < symbols.length; i += 50) {
            const batch = symbols.slice(i, i + 50);
            const result =
              market === 'a'
                ? await this.stocks.provider.load(batch, abort.signal)
                : parseOverseasQuotes(
                    await this.stocks.overseas.request(`https://qt.gtimg.cn/q=${batch.join(',')}`, abort.signal),
                    market,
                    batch
                  );
            if (abort.signal.aborted || !this.allowed()) return;
            for (const symbol of batch)
              if (result.errors.has(symbol) || !result.quotes.has(symbol)) this.clearSamples(symbol);
            this.check(
              [...result.quotes.values()].filter((q) => !result.errors.has(q.symbol)),
              market
            );
          }
        } catch {
          for (const symbol of symbols) this.clearSamples(symbol);
          /* A failed request must not generate a price alert. */
        }
      }
    })().finally(() => {
      this.inflight = null;
      this.abort = null;
    });
    return this.inflight;
  }
  setHidden(hidden) {
    this.hidden = hidden;
    if (this.mode() !== 'always') {
      this.limits.clear();
      this.rapid.reset(this.now().getTime());
    }
    this.abort?.abort();
    this.last = -Infinity;
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.abort?.abort();
    this.listener.dispose();
    this.pauseListener?.dispose();
    this.clearSamples();
  }
}
export { StockAlerts };
