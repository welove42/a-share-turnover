import * as vscode from 'vscode';
import * as privateUI from '../../core/ui/privacy';
import { PriceAlertEditor } from './price-alert-editor';
import {
  alertMatches,
  describeCondition,
  conditions,
  sameRule,
  type AlertContext,
  type PriceAlertRule
} from '../../shared/price-alerts';
export type { PriceAlertRule } from '../../shared/price-alerts';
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

type PriceAlertRules = Record<string, PriceAlertRule>;

function validRule(value: unknown): value is PriceAlertRule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return conditions.every((key) => {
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
      for (const key of conditions) {
        const number = (value as any)[key];
        if (number !== undefined) rule[key] = number;
      }
      if (Object.keys(rule).length) result[symbol] = rule;
    }
  return result;
}

function priceUnit(market: Market, symbol: string) {
  return market === 'a' ? (isMainlandIndex(symbol) ? '点' : '元') : market === 'hk' ? '港元' : '美元';
}
function priceAlertMessage(q, market: Market, labels: string[]) {
  const currency = priceUnit(market, q.symbol);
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
  private readonly editors = new Map<string, PriceAlertEditor>();
  private readonly openSettings: () => void;

  constructor(context, stocks, { now = () => new Date(), openSettings = () => {} } = {}) {
    this.openSettings = openSettings;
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
      this.refreshEditors();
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
      this.refreshEditors();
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
  private async saveRule(symbol: string, market: Market, next: PriceAlertRule, previous: PriceAlertRule) {
    const write = this.rulesWrite
      .catch(() => {})
      .then(async () => {
        this.reconcileMembership();
        if (this.disposed || this.hidden || !this.membership[market].includes(symbol))
          throw new Error('自选已变更，请重新打开提醒设置。');
        const snapshot = readRules(this.context);
        if (!sameRule(snapshot[symbol] || {}, previous)) {
          this.rules = snapshot;
          throw new Error('这只股票的提醒已在其他窗口修改，请关闭页面后重新打开。');
        }
        if (Object.keys(next).length) snapshot[symbol] = next;
        else delete snapshot[symbol];
        try {
          await this.context.globalState.update(PRICE_KEY, snapshot);
        } catch {
          throw new Error('保存失败，原规则已保留。请重试。');
        }
        this.rules = snapshot;
      });
    this.rulesWrite = write;
    return write;
  }
  private editorContext(symbol: string, market: Market): AlertContext {
    const source = market === 'a' ? this.stocks : this.stocks.overseas;
    // Match check() exactly: extended US quotes are not used for alerts.
    const q: StockQuote | undefined = source.quotes.get(symbol);
    const clock = this.clock(market);
    const available = this.membership[market].includes(symbol);
    const time = q?.timestamp;
    const validTime =
      !!time &&
      /^\d{8}(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(time) &&
      time.slice(0, 8) === q?.date?.replaceAll('-', '');
    const cached = !!q && (!!q.cached || !!source.cached?.has(symbol) || !!source.errors?.has(symbol));
    const previous = market === 'a' ? this.stocks.alertReference?.(symbol) : undefined;
    const quote =
      available && previous
        ? {
            price: Number(previous),
            priceText: previous,
            previousClose: Number(previous),
            percent: null,
            time: '昨收参考 · 等待今日行情',
            fresh: false,
            cached: false,
            referenceOnly: true
          }
        : available &&
            previous === undefined &&
            q &&
            validTime &&
            typeof q.price === 'number' &&
            q.price > 0 &&
            Number.isFinite(q.price)
          ? {
              price: q.price,
              priceText: Number(q.priceText) === q.price ? q.priceText : String(q.price),
              previousClose: typeof q.previousClose === 'number' && q.previousClose > 0 ? q.previousClose : null,
              percent: Number.isFinite(q.percent) ? q.percent : null,
              time: q.date + ' ' + time.slice(8, 10) + ':' + time.slice(10, 12) + ':' + time.slice(12, 14),
              fresh: !this.stocks.paused && !cached && !source.stale(symbol) && this.fresh(q, market, clock),
              referenceOnly: false,
              cached: cached || clock.date !== q.date
            }
          : null;
    return {
      symbol,
      market,
      name: q?.name || symbol,
      available,
      quote,
      colors: this.stocks.config.colors,
      unit: priceUnit(market, symbol),
      sent: conditions.filter((key) => this.sent[symbol + ':price-' + key] === clock.date),
      paused: !!this.stocks.paused,
      mode: this.mode(),
      polling: clock.polling
    };
  }
  private refreshEditors() {
    for (const editor of this.editors.values()) editor.refresh();
  }
  private closeEditors() {
    for (const editor of this.editors.values()) editor.dispose();
    this.editors.clear();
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
  /** Configure thresholds for one stock from the tree context menu or command palette. */
  async configure(element?: { symbol?: string; kind?: string; market?: Market } | string) {
    if (this.disposed || this.hidden) return;
    this.reconcileMembership();
    let symbol = typeof element === 'string' ? element : element?.symbol;
    let market: Market | undefined = typeof element === 'object' ? element?.market : undefined;
    if (!market && typeof element === 'object' && element?.kind === 'stock') market = 'a';
    if (symbol && typeof symbol !== 'string') return;
    if (!market && symbol)
      market = symbol.toLowerCase().startsWith('hk') ? 'hk' : symbol.toLowerCase().startsWith('us') ? 'us' : 'a';
    this.rules = readRules(this.context);
    const entries: Array<{ label: string; description: string; symbol: string; market: Market; detail?: string }> = [];
    if (!symbol) {
      for (const group of ['a', 'hk', 'us'] as const) {
        const source = group === 'a' ? this.stocks : this.stocks.overseas;
        for (const current of this.membership[group]) {
          const rule = this.rules[current];
          const detail =
            rule &&
            conditions
              .filter((k) => rule[k] !== undefined)
              .map((k) => describeCondition(k, rule[k]!, priceUnit(group, current)))
              .join(' · ');
          entries.push({
            label: source.quotes.get(current)?.name || current,
            description: { a: 'A 股', hk: '港股', us: '美股' }[group] + ' · ' + current,
            symbol: current,
            market: group,
            detail
          });
        }
      }
      if (!entries.length) {
        void vscode.window.showInformationMessage('还没有自选股，请先添加后再设置价格提醒。');
        return;
      }
      const selected = await privateUI.showQuickPick(entries, {
        title: '选择要设置提醒的自选股',
        placeHolder: '输入名称或代码搜索',
        matchOnDescription: true
      });
      if (!selected) return;
      ({ symbol, market } = selected);
    }
    if (
      this.disposed ||
      this.hidden ||
      !symbol ||
      !market ||
      !['a', 'hk', 'us'].includes(market) ||
      !this.membership[market].includes(symbol)
    )
      return;
    const id = symbol,
      target = market;
    const opened = this.editors.get(id);
    if (opened) {
      opened.reveal();
      return;
    }
    const editor = new PriceAlertEditor(
      this.context.extensionUri,
      {
        context: () => this.editorContext(id, target),
        current: () => this.rules[id] || {},
        save: (value, previous) => this.saveRule(id, target, value, previous),
        settings: this.openSettings,
        resume: () => this.stocks.togglePause()
      },
      () => this.editors.delete(id)
    );
    this.editors.set(id, editor);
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
      if (rule) {
        for (const name of conditions) {
          const target = rule[name],
            sentKey = q.symbol + ':price-' + name;
          if (target === undefined || this.sent[sentKey] === q.date || !alertMatches(name, target, q.price, q.percent))
            continue;
          this.sent[sentKey] = q.date;
          priceEvents.push(describeCondition(name, target, priceUnit(market, q.symbol)));
        }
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
      this.refreshEditors();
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
      this.refreshEditors();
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
    if (hidden) this.closeEditors();
    if (this.mode() !== 'always') {
      this.limits.clear();
      this.rapid.reset(this.now().getTime());
    }
    this.abort?.abort();
    this.last = -Infinity;
  }
  dispose() {
    this.disposed = true;
    this.closeEditors();
    clearInterval(this.timer);
    this.abort?.abort();
    this.listener.dispose();
    this.pauseListener?.dispose();
    this.clearSamples();
  }
}
export { StockAlerts };
