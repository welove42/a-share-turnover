import * as vscode from 'vscode';
import type { StockQuote } from '../../shared/types';
import { stockSession, timeToMinute } from '../turnover/market';
import { localClock, parseOverseasQuotes } from './overseas/controller';
import { normalizeOverseas } from './overseas/symbols';
import { isMainlandIndex, normalizeSymbols, percentText } from './quotes';
import { LimitAlertTracker, LIMIT_EVENT_LABELS } from './limit-alerts';
import { RapidAlertTracker, rapidOptions, type RapidMove } from './rapid-alerts';
const KEY = 'stockAlertDays';
const PRICE_KEY = 'stockPriceAlertsV1';
const MEMBERSHIP_KEYS = ['stocks.symbols', 'stocks.hkSymbols', 'stocks.usSymbols'];
type AlertMembership = { a: string[]; hk: string[]; us: string[] };
type Market = keyof AlertMembership;

/** User-defined per-symbol thresholds. Empty fields are represented by undefined. */
export interface PriceAlertRule {
  upper?: number;
  lower?: number;
  rise?: number;
  fall?: number;
}

type PriceAlertRules = Record<string, PriceAlertRule>;

function validRule(value: unknown): value is PriceAlertRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return ['upper', 'lower', 'rise', 'fall'].every((key) => {
    const item = (value as any)[key];
    return item === undefined || (typeof item === 'number' && Number.isFinite(item) && item > 0);
  });
}

function readRules(context): PriceAlertRules {
  const saved = context.globalState.get(PRICE_KEY, {});
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const result: PriceAlertRules = {};
  for (const [symbol, value] of Object.entries(saved))
    if (/^(sh|sz|bj|hk|us)[\w.:-]+$/i.test(symbol) && validRule(value)) {
      const rule: PriceAlertRule = {};
      for (const key of ['upper', 'lower', 'rise', 'fall'] as const) {
        const number = (value as any)[key];
        if (number !== undefined) rule[key] = number;
      }
      if (Object.keys(rule).length) result[symbol] = rule;
    }
  return result;
}

function priceAlertMessage(q, market: Market, labels: string[]) {
  const currency = { a: '元', hk: '港元', us: '美元' }[market];
  const price = q.priceText || (Number.isFinite(q.price) ? q.price.toFixed(market === 'a' ? 2 : 3) : '—');
  return `${q.name}（${q.symbol}）${labels.join('、')}，现价 ${price} ${currency}（${percentText(q.percent)}）`;
}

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
  private rules: PriceAlertRules;
  private rulesWrite: Promise<void>;

  constructor(context, stocks, { now = () => new Date() } = {}) {
    this.context = context;
    this.stocks = stocks;
    this.now = now;
    this.last = -Infinity;
    const saved = context.globalState.get(KEY, {});
    this.sent = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {};
    this.write = Promise.resolve();
    this.rules = readRules(context);
    this.rulesWrite = Promise.resolve();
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
  private saveRules() {
    const snapshot = Object.fromEntries(
      Object.entries(this.rules).filter(([symbol]) =>
        (['a', 'hk', 'us'] as const).some((market) => this.membership[market].includes(symbol))
      )
    );
    this.rulesWrite = this.rulesWrite
      .catch(() => {})
      .then(() => this.context.globalState.update(PRICE_KEY, snapshot))
      .catch(() => {});
    return this.rulesWrite;
  }
  private ruleFor(symbol: string): PriceAlertRule | undefined {
    return this.rules[symbol];
  }
  private saveSent() {
    const saved = { ...this.sent };
    this.write = this.write
      .catch(() => {})
      .then(() => this.context.globalState.update(KEY, saved))
      .catch(() => {});
    return this.write;
  }
  private resetPriceSent(symbol: string) {
    for (const key of Object.keys(this.sent)) if (key.startsWith(`${symbol}:price-`)) delete this.sent[key];
  }
  /** Configure thresholds for one stock from the tree context menu or command palette. */
  async configure(element?: { symbol?: string; kind?: string; market?: Market } | string) {
    if (this.disposed || this.hidden) return;
    let symbol = typeof element === 'string' ? element : element?.symbol;
    let market: Market | undefined = typeof element === 'object' ? element?.market : undefined;
    if (!market && typeof element === 'object' && element?.kind === 'stock') market = 'a';
    if (!market && symbol) market = symbol.toLowerCase().startsWith('hk') ? 'hk' : symbol.toLowerCase().startsWith('us') ? 'us' : 'a';
    const entries: Array<{ label: string; description: string; symbol: string; market: Market }> = [];
    if (!symbol) {
      for (const current of this.membership.a)
        entries.push({
          label: this.stocks.quotes.get(current)?.name || current,
          description: `A股 · ${current}`,
          symbol: current,
          market: 'a'
        });
      for (const current of this.membership.hk)
        entries.push({
          label: this.stocks.overseas.quotes.get(current)?.name || current,
          description: `港股 · ${current}`,
          symbol: current,
          market: 'hk'
        });
      for (const current of this.membership.us)
        entries.push({
          label: this.stocks.overseas.quotes.get(current)?.name || current,
          description: `美股 · ${current}`,
          symbol: current,
          market: 'us'
        });
      if (!entries.length) {
        void vscode.window.showInformationMessage('还没有自选股，请先添加后再设置价格提醒。');
        return;
      }
      const selected = await vscode.window.showQuickPick(entries, {
        title: '选择要设置提醒的自选股',
        placeHolder: '输入名称或代码搜索'
      });
      if (!selected) return;
      ({ symbol, market } = selected);
    }
    if (!symbol || !market || !this.membership[market].includes(symbol)) return;
    const name = market === 'a' ? this.stocks.quotes.get(symbol)?.name : this.stocks.overseas.quotes.get(symbol)?.name;
    const current = this.rules[symbol] || {};
    const action = await vscode.window.showQuickPick(
      [
        { label: '设置 / 修改提醒', action: 'set' },
        { label: '清除这只股票的提醒', action: 'clear' }
      ],
      { title: `${name || symbol}（${symbol}）的价格提醒` }
    );
    if (!action) return;
    if (action.action === 'clear') {
      if (this.rules[symbol]) {
        delete this.rules[symbol];
        this.resetPriceSent(symbol);
        await Promise.all([this.saveRules(), this.saveSent()]);
        void vscode.window.showInformationMessage(`已清除 ${name || symbol} 的价格提醒。`);
      }
      return;
    }
    const decimals = market === 'a' ? 2 : 3;
    const cancelled = Symbol('cancelled');
    const ask = async (label: string, value: number | undefined, validator: (value: number) => boolean) => {
      const answer = await vscode.window.showInputBox({
        title: `${name || symbol} · ${label}`,
        prompt: '留空表示不设置。仅在有效交易时段、收到新鲜行情时提醒。',
        value: value === undefined ? '' : String(value),
        placeHolder: '留空表示不设置',
        validateInput: (text) => {
          if (!text.trim()) return undefined;
          const number = Number(text.trim());
          return Number.isFinite(number) && validator(number) ? undefined : '请输入大于 0 的有效数值。';
        }
      });
      if (answer === undefined) return cancelled;
      if (!answer.trim()) return undefined;
      return Number(answer.trim());
    };
    const upper = await ask(`到价上限（${decimals} 位小数）`, current.upper, (value) => value > 0);
    if (upper === cancelled) return;
    const lower = await ask(`到价下限（${decimals} 位小数）`, current.lower, (value) => value > 0);
    if (lower === cancelled) return;
    const rise = await ask('日涨幅达到（百分点）', current.rise, (value) => value > 0 && value <= 1000);
    if (rise === cancelled) return;
    const fall = await ask('日跌幅达到（百分点）', current.fall, (value) => value > 0 && value <= 1000);
    if (fall === cancelled) return;
    if (this.disposed || this.hidden) return;
    if (upper !== undefined && lower !== undefined && upper <= lower) {
      void vscode.window.showErrorMessage('到价上限必须高于到价下限。');
      return;
    }
    const next: PriceAlertRule = {};
    if (upper !== undefined) next.upper = upper;
    if (lower !== undefined) next.lower = lower;
    if (rise !== undefined) next.rise = rise;
    if (fall !== undefined) next.fall = fall;
    if (Object.keys(next).length) this.rules[symbol] = next;
    else delete this.rules[symbol];
    this.resetPriceSent(symbol);
    await Promise.all([this.saveRules(), this.saveSent()]);
    void vscode.window.showInformationMessage(
      Object.keys(next).length ? `已保存 ${name || symbol} 的价格提醒。` : `已清除 ${name || symbol} 的价格提醒。`
    );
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
      const rule = this.ruleFor(q.symbol);
      const priceEvents: string[] = [];
      const triggerPrice = (name: 'upper' | 'lower' | 'rise' | 'fall', matched: boolean, label: string) => {
        const key = `${q.symbol}:price-${name}`;
        if (matched && this.sent[key] !== q.date) {
          this.sent[key] = q.date;
          priceEvents.push(label);
        }
      };
      if (rule) {
        const price = Number.isFinite(q.price) ? q.price : undefined;
        if (price !== undefined) {
          triggerPrice('upper', rule.upper !== undefined && price >= rule.upper, `到价达到上限 ${rule.upper}`);
          triggerPrice('lower', rule.lower !== undefined && price <= rule.lower, `到价达到下限 ${rule.lower}`);
        }
        triggerPrice('rise', rule.rise !== undefined && q.percent >= rule.rise, `日涨幅达到 ${rule.rise}%`);
        triggerPrice('fall', rule.fall !== undefined && q.percent <= -rule.fall, `日跌幅达到 ${rule.fall}%`);
      }
      let move = this.options.enabled ? this.rapid.observe(q, market, clock, now.getTime(), this.options) : undefined;
      if (move) {
        // 冷却只记上次通知的时间，窗口报价始终只留在内存。
        const rapidKey = `${q.symbol}:rapid-${move.direction}`;
        const previous = this.sent[rapidKey];
        const elapsed = Number.isFinite(previous) ? now.getTime() - previous : Infinity;
        if (elapsed >= 0 && elapsed < this.options.cooldownMs) move = undefined;
        else this.sent[rapidKey] = now.getTime();
      }
      if (!events.length && !priceEvents.length && !threshold && !move) continue;
      const labels = events.map((event) => LIMIT_EVENT_LABELS[event].replace(/（.*）/, ''));
      labels.push(...priceEvents);
      if (threshold && !events.length) labels.push(q.percent > 0 ? '涨幅超过7%' : '跌幅超过7%');
      if (market === 'a') this.stocks.activity?.record(q, market, (move ? [move.label, ...labels] : labels).join('、'));
      // 同一报价无论命中多少规则，只产生一条通知和一个未读标记。
      if (move) alerts.push(rapidMessage(q, market, move, labels));
      else if (events.length || priceEvents.length) alerts.push(priceAlertMessage(q, market, labels));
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
    this.saveSent();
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
