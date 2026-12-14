import * as vscode from 'vscode';
import * as privateUI from '../../../core/ui/privacy';
import { requestQuoteText } from '../../../core/network/http';
import { percentText, signed, orderedSymbols } from '../quotes';
import { trendIcon } from '../trend-icon';
import { normalizeDate, timeToMinute } from '../../turnover/market';
import { normalizeOverseas } from './symbols';
import { parseMarketSuggestions } from '../search';
import { StockGroups, normalizeGroups, UNGROUPED } from '../groups';
import { stockStatusColor } from '../colors';
import {
  US_NIGHT_CALENDAR_START,
  US_NIGHT_START_MINUTE,
  UsExtendedProvider,
  usClock,
  validExtended
} from './extended-session';
import { shiftUsDate, usMarketDay } from './us-calendar';
import { quoteVolume } from '../insights-data';

interface OverseasPick extends vscode.QuickPickItem {
  symbol?: string;
  empty?: boolean;
}
type UsDisplayMode = 'auto' | 'overnight' | 'pre' | 'regular' | 'post';
type OverseasMarket = 'hk' | 'us';
type OverseasStatusDisplayMode = 'fixed' | 'all' | 'group';
type OverseasStatusMode = 'off' | OverseasStatusDisplayMode;
function isStatusDisplayMode(value: unknown): value is OverseasStatusDisplayMode {
  return value === 'fixed' || value === 'all' || value === 'group';
}
interface OverseasRotation {
  key: string;
  interval: number;
  symbol: string;
  nextAt: number;
  lastAt: number;
}
const US_DISPLAY_KEY = 'usDisplayMode';
const US_DISPLAY_MODES: ReadonlyArray<{ mode: UsDisplayMode; label: string; detail: string }> = [
  { mode: 'auto', label: '自动', detail: '跟随美东交易时段，默认使用此模式。' },
  { mode: 'pre', label: '盘前', detail: '固定查看盘前报价；历史报价标明日期，没有数据时显示暂无。' },
  { mode: 'regular', label: '盘中', detail: '查看常规交易时段行情；尚未开盘时显示最近一次常规行情及日期。' },
  { mode: 'post', label: '盘后', detail: '固定查看盘后报价；历史报价标明日期，没有数据时显示暂无。' },
  { mode: 'overnight', label: '夜盘', detail: '固定查看夜盘报价；历史报价标明日期，没有数据时显示暂无。' }
];
const US_PHASE_LABELS = { overnight: '夜盘', pre: '盘前', regular: '盘中', post: '盘后', closed: '休市' };
function unconfirmedUsNight(clock: ReturnType<typeof usClock>): boolean {
  if (clock.phase !== 'closed' || (clock.minute >= 240 && clock.minute < US_NIGHT_START_MINUTE)) return false;
  const tradingDate = clock.minute >= US_NIGHT_START_MINUTE ? shiftUsDate(clock.date, 1) : clock.date;
  const day = usMarketDay(tradingDate);
  return tradingDate >= US_NIGHT_CALENDAR_START && !day.covered && !day.closed;
}
function usPhaseKey(clock: Pick<ReturnType<typeof usClock>, 'date' | 'tradingDate' | 'phase' | 'minute'>): string {
  const tradingDate = clock.tradingDate || clock.date;
  // 20:00 的场外夜盘与 21:00 的交易所夜盘属于同一交易日；
  // 交易所开盘时应重新检查一次，但跨午夜不应形成额外边界。
  const beforeExchangeNight =
    clock.phase === 'overnight' &&
    tradingDate >= '2026-12-07' &&
    clock.minute >= US_NIGHT_START_MINUTE &&
    clock.minute < 1260;
  return `${tradingDate}:${clock.phase}${beforeExchangeNight ? ':early' : ''}`;
}
function usClosingConfirmation(
  clock: Pick<ReturnType<typeof usClock>, 'date' | 'phase' | 'minute' | 'earlyClose'>
): boolean {
  const closeMinute = clock.earlyClose ? 1020 : 1200;
  return (
    clock.phase === 'closed' &&
    !usMarketDay(clock.date).closed &&
    clock.minute >= closeMinute &&
    clock.minute < closeMinute + 2
  );
}
function shortQuoteTime(quote): string {
  return `${quote.date.slice(5)} ${quote.timestamp.slice(8, 10)}:${quote.timestamp.slice(10, 12)}`;
}
function isUsDisplayMode(value: unknown): value is UsDisplayMode {
  return US_DISPLAY_MODES.some((item) => item.mode === value);
}
function parseOverseasSearch(text, market) {
  return parseMarketSuggestions(text)
    .filter((item) => item.market === market)
    .map(({ symbol, name, pinyin }) => ({ symbol, name, pinyin }));
}
function parseOverseasQuotes(text, market, symbols) {
  const wanted = new Set<string>(symbols),
    quotes = new Map(),
    errors = new Map();
  for (const match of text.matchAll(/v_(hk\d{5}|us[A-Z][A-Z0-9.]{0,14})="([^"\r\n]*)"\s*;?/g)) {
    const symbol = match[1];
    if (!wanted.has(symbol)) continue;
    try {
      const q = match[2].split('~'),
        expected = market === 'hk' ? symbol.slice(2) : symbol.slice(2);
      if (!q[1] || (market === 'hk' ? q[2] !== expected : normalizeOverseas(q[2], 'us') !== symbol))
        throw new Error('行情代码不匹配');
      const t = (q[30] || '').match(/^(\d{4})[-/](\d{2})[-/](\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
      if (!t) throw new Error('行情时间缺失');
      const date = normalizeDate(t[1] + t[2] + t[3]),
        timestamp = t.slice(1).join('');
      timeToMinute(t[4] + t[5]);
      if (Number(t[6]) > 59) throw new Error('行情时间无效');
      const n = (x) => (/^[-+]?\d+(?:\.\d+)?$/.test(x || '') && Number.isFinite(Number(x)) ? Number(x) : null);
      const price = n(q[3]),
        previousClose = n(q[4]),
        percent = n(q[32]),
        delta = n(q[31]);
      if (
        price === null ||
        price <= 0 ||
        previousClose === null ||
        previousClose <= 0 ||
        percent === null ||
        delta === null
      )
        throw new Error('行情字段无效');
      quotes.set(symbol, {
        symbol,
        name: q[1].slice(0, 100),
        price,
        priceText: q[3],
        // 港美行情的证券类型位置不同，同一份报价即可识别 GP、GP-FUND 和 GP-ETF。
        securityType: q[market === 'hk' ? 63 : 56] || '',
        previousClose,
        percent,
        delta,
        high: n(q[33]),
        volume: quoteVolume(symbol, q[6]),
        low: n(q[34]),
        timestamp,
        date
      });
    } catch (error) {
      errors.set(symbol, error.message);
    }
  }
  for (const symbol of symbols)
    if (!quotes.has(symbol) && !errors.has(symbol)) errors.set(symbol, '未查询到行情，请检查代码');
  return { quotes, errors };
}
function localClock(now, market) {
  if (market === 'us') return usClock(now);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: market === 'hk' ? 'Asia/Hong_Kong' : 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short'
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const minute = Number(parts.hour) * 60 + Number(parts.minute),
    weekday = parts.weekday !== 'Sat' && parts.weekday !== 'Sun';
  const polling =
    weekday &&
    (market === 'hk'
      ? (minute >= 570 && minute < 720) || (minute >= 780 && minute < 960)
      : minute >= 570 && minute < 960);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    tradingDate: `${parts.year}-${parts.month}-${parts.day}`,
    calendarCovered: true,
    earlyClose: false,
    minute,
    polling,
    quotePolling: polling,
    phase: polling ? 'regular' : 'closed'
  };
}
class OverseasWatchlist {
  declare parent: any;
  declare request: typeof requestQuoteText;
  declare groups: {
    hk: {
      kind: string;
      market: string;
    };
    us: {
      kind: string;
      market: string;
    };
  };
  declare elements: Map<any, any>;
  declare quotes: Map<any, any>;
  declare errors: Map<any, any>;
  declare last: {
    hk: number;
    us: number;
  };
  declare inflight: Record<string, Promise<void> | undefined>;
  declare abort: Record<string, AbortController | undefined>;
  declare generation: number;
  declare cached: Set<any>;
  declare signatures: Map<any, any>;
  declare cacheWrite: Promise<void>;
  declare extendedProvider: UsExtendedProvider;
  declare extended: Map<any, any>;
  declare extendedCached: Set<any>;
  declare extendedErrors: Map<any, any>;
  declare lastExtendedAttempt: number;
  declare lastUsRegularAttempt: number;
  declare overnightSchedule: Map<string, { failures: number; next: number }>;
  declare pendingBoundary: Record<string, Promise<void> | undefined>;
  declare regularCacheFingerprint: string;
  declare extendedCacheFingerprint: string;
  declare usPhaseKey: string;
  declare usDisplayMode: UsDisplayMode;
  declare usHeaderSignature: string;
  declare displayModeWrite: Promise<void>;
  declare grouping: {
    hk: StockGroups;
    us: StockGroups;
  };
  declare symbols: Record<string, string[]>;
  declare stockGroups: Record<string, import('../../../shared/types').StockGroup[]>;
  declare picker: vscode.QuickPick<OverseasPick> | null | undefined;
  declare statusItems: Record<OverseasMarket, vscode.StatusBarItem>;
  private statusVisible: Record<OverseasMarket, boolean> = { hk: false, us: false };
  private statusRendered: Record<OverseasMarket, { text?: string; tooltip?: string; color?: string }> = {
    hk: {},
    us: {}
  };
  private statusRotation: Record<OverseasMarket, OverseasRotation> = {
    hk: { key: '', interval: 0, symbol: '', nextAt: 0, lastAt: 0 },
    us: { key: '', interval: 0, symbol: '', nextAt: 0, lastAt: 0 }
  };

  constructor(parent, request = requestQuoteText, extendedProvider = new UsExtendedProvider()) {
    this.parent = parent;
    this.request = request;
    this.groups = { hk: { kind: 'overseasGroup', market: 'hk' }, us: { kind: 'overseasGroup', market: 'us' } };
    this.elements = new Map();
    this.quotes = new Map();
    this.errors = new Map();
    this.last = { hk: -Infinity, us: -Infinity };
    this.inflight = {};
    this.abort = {};
    this.generation = 0;
    const stored = parent.context.globalState.get('overseasQuotes', []);
    if (Array.isArray(stored)) for (const q of stored) if (this.validQuote(q)) this.quotes.set(q.symbol, q);
    this.regularCacheFingerprint = JSON.stringify(Array.isArray(stored) ? stored : []);
    this.cached = new Set(this.quotes.keys());
    this.signatures = new Map();
    this.cacheWrite = Promise.resolve();
    const mode = parent.context.globalState.get(US_DISPLAY_KEY, 'auto');
    this.usDisplayMode = isUsDisplayMode(mode) ? mode : 'auto';
    this.displayModeWrite = Promise.resolve();
    this.read();
    this.extendedProvider = extendedProvider;
    this.extended = new Map();
    this.extendedCached = new Set();
    this.extendedErrors = new Map();
    this.lastExtendedAttempt = -Infinity;
    this.lastUsRegularAttempt = -Infinity;
    this.overnightSchedule = new Map();
    this.pendingBoundary = {};
    const extended = parent.context.globalState.get('usExtendedQuotes', []);
    this.extendedCacheFingerprint = JSON.stringify(Array.isArray(extended) ? extended : []);
    if (Array.isArray(extended))
      for (const q of extended.slice(0, 300))
        if (validExtended(q, parent.now()) && this.symbols.us.includes(q.symbol)) {
          const slots = this.extended.get(q.symbol) || {};
          slots[q.phase] = q;
          this.extended.set(q.symbol, slots);
          this.extendedCached.add(q.symbol + ':' + q.phase);
        }
    const clock = localClock(parent.now(), 'us');
    this.usPhaseKey = usPhaseKey(clock);
    this.grouping = { hk: new StockGroups(parent, 'hk'), us: new StockGroups(parent, 'us') };
    this.usHeaderSignature = this.usModeDescription();
    this.statusItems = {
      hk: vscode.window.createStatusBarItem('aShareTurnover.selectedHkStock', vscode.StatusBarAlignment.Right, 98.9),
      us: vscode.window.createStatusBarItem('aShareTurnover.selectedUsStock', vscode.StatusBarAlignment.Right, 98.8)
    };
    for (const market of ['hk', 'us'] as const) {
      const item = this.statusItems[market];
      item.name = `${market === 'hk' ? '港股' : '美股'}自选股`;
      item.command = {
        command: 'welove42.aShareTurnover.overseas.selectStatus',
        title: `选择${market === 'hk' ? '港股' : '美股'}底部显示个股`,
        arguments: [market]
      };
    }
  }
  validQuote(q) {
    try {
      const market = q.symbol?.slice(0, 2);
      return (
        ['hk', 'us'].includes(market) &&
        normalizeOverseas(q.symbol, market) === q.symbol &&
        typeof q.name === 'string' &&
        /^\d{14}$/.test(q.timestamp) &&
        normalizeDate(q.timestamp.slice(0, 8)) === q.date &&
        timeToMinute(q.timestamp.slice(8, 12)) >= 0 &&
        Number(q.timestamp.slice(12, 14)) < 60 &&
        typeof q.priceText === 'string' &&
        /^\d+(?:\.\d+)?$/.test(q.priceText) &&
        Number.isFinite(q.price) &&
        q.price > 0 &&
        Number.isFinite(q.previousClose) &&
        q.previousClose > 0 &&
        [q.percent, q.delta].every(Number.isFinite) &&
        [q.high, q.low].every((v) => v === null || Number.isFinite(v))
      );
    } catch {
      return false;
    }
  }
  read() {
    this.symbols = {};
    this.stockGroups = {};
    for (const market of ['hk', 'us']) {
      const raw = this.parent.settings.get(`stocks.${market}Symbols`, []);
      try {
        if (!Array.isArray(raw) || raw.length > 100) throw new Error();
        this.symbols[market] = [...new Set(raw.map((s) => normalizeOverseas(s, market)))];
      } catch {
        this.symbols[market] = [];
      }
      this.stockGroups[market] = normalizeGroups(
        this.parent.settings.get(`stocks.${market}Groups`, []),
        this.symbols[market],
        (s) => normalizeOverseas(s, market)
      );
    }
  }
  changed() {
    this.generation++;
    for (const c of Object.values(this.abort)) c?.abort();
    this.read();
    this.lastExtendedAttempt = -Infinity;
    this.lastUsRegularAttempt = -Infinity;
    this.overnightSchedule.clear();
    for (const symbol of this.extended.keys())
      if (!this.symbols.us.includes(symbol)) {
        this.extended.delete(symbol);
        this.extendedErrors.delete(symbol);
        this.extendedCached.delete(symbol + ':overnight');
        this.extendedCached.delete(symbol + ':pre');
        this.extendedCached.delete(symbol + ':post');
      }
  }
  getGroups() {
    return [this.groups.hk, this.groups.us];
  }
  usModeDescription() {
    if (this.usDisplayMode !== 'auto') return US_PHASE_LABELS[this.usDisplayMode];
    const now = this.parent.now(),
      clock = usClock(now);
    if (unconfirmedUsNight(clock)) return '自动：夜盘待确认';
    const earlyClose =
      clock.phase === 'regular' &&
      !clock.calendarCovered &&
      [...this.extended.values()].some(
        (slots) => slots.post?.earlyClose && slots.post.date === clock.date && validExtended(slots.post, now)
      );
    return `自动：${US_PHASE_LABELS[earlyClose ? 'post' : clock.phase]}`;
  }
  async chooseUsSession() {
    if (this.parent.hidden || this.parent.disposed) return;
    const selected = await privateUI.showQuickPick(
      US_DISPLAY_MODES.map((item) => ({
        ...item,
        label: `${item.mode === this.usDisplayMode ? '$(check) ' : ''}${item.label}`,
        description: item.mode === this.usDisplayMode ? '当前模式' : undefined
      })),
      { title: '美股 · 切换时段', placeHolder: '统一切换所有美股及自定义分组，选择会自动保存' }
    );
    if (!selected || this.parent.hidden || this.parent.disposed) return;
    try {
      await this.setUsDisplayMode(selected.mode);
    } catch {
      void privateUI.showErrorMessage('美股时段保存失败，已保留原模式，请重试。');
    }
  }
  setUsDisplayMode(mode: UsDisplayMode): Promise<void> {
    if (!isUsDisplayMode(mode)) return Promise.reject(new Error('未知美股显示时段'));
    // 与行情请求独立：串行保存选择，切换时不取消请求、不重复拉取，也不改提醒使用的常规报价。
    this.displayModeWrite = this.displayModeWrite
      .catch(() => {})
      .then(async () => {
        if (this.parent.hidden || this.parent.disposed || mode === this.usDisplayMode) return;
        await this.parent.context.globalState.update(US_DISPLAY_KEY, mode);
        this.usDisplayMode = mode;
        if (!this.parent.hidden && !this.parent.disposed) this.publish('us');
      });
    return this.displayModeWrite;
  }
  restoreSyncedPreferences(): void {
    const saved = this.parent.context.globalState.get(US_DISPLAY_KEY, 'auto');
    const mode = isUsDisplayMode(saved) ? saved : 'auto';
    if (this.parent.disposed || mode === this.usDisplayMode) return;
    this.usDisplayMode = mode;
    if (!this.parent.hidden) this.publish('us');
  }
  element(symbol) {
    if (!this.elements.has(symbol))
      this.elements.set(symbol, { kind: 'overseasStock', market: symbol.slice(0, 2), symbol });
    return this.elements.get(symbol);
  }
  getChildren(group) {
    const grouping = this.grouping[group.market];
    return grouping.groups.length
      ? grouping.buckets().map((g) => grouping.element(g.id))
      : orderedSymbols(
          this.symbols[group.market] || [],
          this.displayQuotes(group.market),
          this.parent.config.sortBy
        ).map((s) => this.element(s));
  }
  displayInfo(symbol) {
    const regular = this.quotes.get(symbol);
    if (!symbol.startsWith('us'))
      return {
        quote: regular,
        stale: this.stale(symbol),
        error: this.errors.get(symbol),
        description: this.errors.has(symbol) ? '获取失败' : this.stale(symbol) ? '未更新' : ''
      };
    const now = this.parent.now(),
      clock = usClock(now),
      slots = this.extended.get(symbol) || {};
    const earlyClose =
      !clock.calendarCovered &&
      clock.phase === 'regular' &&
      slots.post?.earlyClose &&
      slots.post.date === clock.date &&
      clock.minute >= 780 &&
      clock.minute < 1200;
    const phase = earlyClose ? 'post' : clock.phase,
      active = ['overnight', 'pre', 'post'].includes(phase),
      unknownNight = unconfirmedUsNight(clock);
    const automatic = this.usDisplayMode === 'auto';
    const requested = automatic ? phase : this.usDisplayMode;
    let extended = !automatic
      ? requested === 'regular'
        ? null
        : slots[requested]
      : active
        ? slots[phase]
        : clock.phase === 'closed' && slots.post?.timestamp > (regular?.timestamp || '')
          ? slots.post
          : null;
    if (extended) {
      // 夜盘跨越纽约午夜，但属于同一个交易日；旧盘前、盘后缓存没有 tradingDate 字段。
      const tradingDate = extended.tradingDate || usClock(new Date(extended.epoch)).tradingDate || extended.date;
      if (
        !validExtended(extended, now) ||
        (!automatic && extended.phase !== requested) ||
        (automatic && active && tradingDate !== (clock.tradingDate || clock.date))
      )
        extended = null;
    }
    if (extended) {
      const tradingDate = extended.tradingDate || usClock(new Date(extended.epoch)).tradingDate || extended.date;
      const historical = !automatic && (extended.phase !== phase || tradingDate !== (clock.tradingDate || clock.date));
      const cached = this.extendedCached.has(symbol + ':' + extended.phase) || this.extendedErrors.has(symbol),
        earlier = !historical && active && extended.phase === phase && now.getTime() - extended.epoch > 5 * 60000;
      const stale =
        historical ||
        cached ||
        earlier ||
        tradingDate !== (clock.tradingDate || clock.date) ||
        (automatic && phase === 'closed');
      const label = US_PHASE_LABELS[extended.phase];
      return {
        quote: extended,
        phase: extended.phase,
        stale,
        cached,
        historical,
        error: this.extendedErrors.get(symbol),
        description:
          label +
          (historical
            ? ' ' + shortQuoteTime(extended)
            : extended.date !== clock.date
              ? ' ' + extended.date.slice(5)
              : '') +
          (historical ? ' · 历史' : '') +
          (cached
            ? ' · 缓存'
            : earlier
              ? ' · 较早报价'
              : automatic && phase === 'closed' && !unknownNight
                ? ' · 休市'
                : '') +
          (unknownNight ? ' · 夜盘待确认' : '')
      };
    }
    // 手动模式不回退到别的时段，避免列表数字和用户选择的口径不一致。
    if (!automatic && requested !== 'regular')
      return {
        quote: undefined,
        phase: requested,
        stale: true,
        error: this.extendedErrors.get(symbol),
        description: `暂无${US_PHASE_LABELS[requested]}行情`
      };
    const regularLabel = automatic ? '常规' : '盘中';
    const regularHistorical = !automatic && regular && (phase !== 'regular' || regular.date !== clock.date);
    const regularDate = regularHistorical
      ? ' ' + shortQuoteTime(regular)
      : typeof regular?.date === 'string' && (regular.date !== clock.date || phase === 'overnight' || unknownNight)
        ? ' ' + regular.date.slice(5)
        : '';
    return {
      quote: regular,
      phase: 'regular',
      stale: this.stale(symbol) || phase === 'overnight' || unknownNight || !!regularHistorical,
      historical: !!regularHistorical,
      error: this.errors.get(symbol),
      description: !regular
        ? `暂无${regularLabel}行情` +
          (automatic && phase === 'overnight' ? ' · 夜盘暂无' : automatic && unknownNight ? ' · 夜盘待确认' : '')
        : `${regularLabel}${regularDate}` +
          (automatic && active
            ? ` · ${US_PHASE_LABELS[phase]}暂无`
            : automatic && unknownNight
              ? ' · 夜盘待确认'
              : (regularHistorical ? ' · 历史' : '') +
                (this.errors.has(symbol) ? ' · 获取失败' : this.cached.has(symbol) ? ' · 缓存' : ''))
    };
  }
  displayQuotes(market) {
    return market === 'us' ? new Map(this.symbols.us.map((s) => [s, this.displayInfo(s).quote])) : this.quotes;
  }
  getTreeItem(element, forStatus = false) {
    if (element.kind === 'overseasGroup') {
      const label = element.market === 'hk' ? '港股' : '美股';
      const item = new vscode.TreeItem(
        `${label} (${this.symbols[element.market].length})`,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `overseas:${element.market}`;
      item.contextValue = element.market === 'us' ? 'aShareUsGroup' : 'aShareOverseasGroup';
      item.description = element.market === 'us' ? this.usModeDescription() : '涨跌幅 · 现价 · 名称';
      item.tooltip =
        `点击行尾＋添加${label}；文件夹图标新建分组。拖动个股可排序或移动分组，拖回此标题进入未分组。` +
        (element.market === 'us'
          ? `\n当前模式：${this.usModeDescription()}。点击行尾“切换时段”按钮选择自动、夜盘、盘前、盘中或盘后，所有美股分组统一切换并记住选择。悬停个股可同时查看各时段。夜盘、盘前和盘后涨跌以对应常规收盘价为基准。`
          : '');
      return item;
    }
    const display = this.displayInfo(element.symbol),
      q = display.quote,
      stale = display.stale;
    const name =
      q?.name ||
      this.quotes.get(element.symbol)?.name ||
      this.extended.get(element.symbol)?.overnight?.name ||
      this.extended.get(element.symbol)?.pre?.name ||
      this.extended.get(element.symbol)?.post?.name ||
      element.symbol;
    const item = new vscode.TreeItem(
      q ? `${percentText(q.percent).padStart(7)}   ${q.priceText.padStart(8)}   [${q.name}]` : `—   —   [${name}]`,
      vscode.TreeItemCollapsibleState.None
    );
    item.id = `stock:${element.symbol}`;
    item.contextValue = 'aShareOverseasStock';
    item.iconPath = display.error
      ? new vscode.ThemeIcon('warning')
      : trendIcon(this.parent.context.extensionUri, q?.percent, this.parent.config.colors);
    item.description = display.description;
    item.command = {
      command: 'welove42.aShareTurnover.overseas.open',
      title: '在浏览器查看行情',
      arguments: [element]
    };
    const tip = new vscode.MarkdownString();
    tip.isTrusted = false;
    if (element.market === 'us') {
      const regular = this.quotes.get(element.symbol),
        time = (q) => {
          const minute = q.timePrecision === 'minute' || (q.source === '新浪财经' && !q.timePrecision);
          return `${q.date} ${q.timestamp.slice(8, 10)}:${q.timestamp.slice(10, 12)}${minute ? '' : ':' + q.timestamp.slice(12, 14)}（美东时间${minute ? '，分钟精度' : ''}）`;
        };
      tip.appendText(`${q?.name || regular?.name || element.symbol}（${element.symbol}）\n价格单位：美元\n`);
      tip.appendText(`显示模式：${this.usModeDescription()}\n`);
      if (!q) tip.appendText(`当前行：${display.description}。不会用其他时段的价格代替。\n`);
      tip.appendText(
        regular
          ? `\n常规：${regular.priceText}　${percentText(regular.percent)}\n涨跌额：${signed(regular.delta, 3)}　昨收：${regular.previousClose}\n行情时间：${time(regular)}\n来源：腾讯行情${this.stale(element.symbol) || (display.phase === 'regular' && display.stale) ? '（历史/缓存，请核对时间）' : ''}\n`
          : '\n常规：暂无报价\n'
      );
      for (const phase of ['overnight', 'pre', 'post']) {
        const quote = this.extended.get(element.symbol)?.[phase],
          label = US_PHASE_LABELS[phase];
        if (quote && validExtended(quote, this.parent.now()))
          tip.appendText(
            `\n${label}：${quote.priceText}　${percentText(quote.percent)}\n涨跌额：${signed(quote.delta, 3)}　常规收盘基准：${quote.basePrice}\n行情时间：${time(quote)}${phase === 'overnight' ? `\n所属交易日：${quote.tradingDate || usClock(new Date(quote.epoch)).tradingDate}` : ''}\n基准日期：${quote.regularTimestamp.slice(0, 4)}-${quote.regularTimestamp.slice(4, 6)}-${quote.regularTimestamp.slice(6, 8)}\n来源：${quote.source}${this.extendedCached.has(element.symbol + ':' + phase) || this.extendedErrors.has(element.symbol) ? '（缓存）' : ''}\n`
          );
        else tip.appendText(`\n${label}：暂无有效报价\n`);
      }
      if (q && display.phase !== 'regular' && stale)
        tip.appendText(
          display.historical ||
            (q.tradingDate || usClock(new Date(q.epoch)).tradingDate || q.date) !==
              (usClock(this.parent.now()).tradingDate || usClock(this.parent.now()).date)
            ? display.phase === 'overnight'
              ? '\n当前行是历史夜盘报价，请核对行情日期。'
              : '\n当前行是历史盘前/盘后报价，请核对行情日期。'
            : display.cached
              ? '\n当前行使用缓存，请核对行情时间。'
              : '\n当前行报价时间较早，可能尚无新成交，请核对行情时间。'
        );
      if (this.errors.has(element.symbol)) tip.appendText(`\n常规行情：${this.errors.get(element.symbol)}`);
      if (this.extendedErrors.has(element.symbol))
        tip.appendText(`\n夜盘/盘前/盘后行情：${this.extendedErrors.get(element.symbol)}`);
      if (unconfirmedUsNight(usClock(this.parent.now())))
        tip.appendText('\n美国交易日历未覆盖当前日期，夜盘交易状态待确认。');
      tip.appendText(
        '\n公开行情可能延迟；夜盘、盘前/盘后按源提供的收盘基准计算，可能含收盘修正，不等于常规时段涨跌幅。'
      );
    } else {
      tip.appendText(
        q
          ? `${q.name}（${element.symbol}）\n现价：${q.priceText}　涨跌幅：${percentText(q.percent)}\n涨跌额：${signed(q.delta, 3)}　昨收：${q.previousClose}\n行情时间：${q.date} ${q.timestamp.slice(8, 10)}:${q.timestamp.slice(10, 12)}:${q.timestamp.slice(12, 14)}（香港时间）\n腾讯行情，可能延迟。`
          : `${element.symbol}\n尚未获取行情`
      );
      if (stale) tip.appendText('\n当前为缓存或未更新行情，请核对时间。');
      if (this.errors.has(element.symbol)) tip.appendText(`\n${this.errors.get(element.symbol)}`);
    }
    const grouping = this.grouping[element.market];
    if (grouping.groups.length) tip.appendText(`\n分组：${grouping.bucket(grouping.idFor(element.symbol)).name}`);
    if (!forStatus) tip.appendText('\n点击在浏览器查看行情，行尾可删除。');
    item.tooltip = tip;
    // 状态栏只复用现有行情与提示，不触发列表指标所需的额外历史请求。
    if (!forStatus)
      this.parent.insights?.decorate(
        item,
        q,
        element.market,
        stale,
        element.market !== 'us' || display.phase === 'regular'
      );
    return item;
  }
  private statusConfig(market: OverseasMarket) {
    const settings = this.parent.settings;
    const rawMode = settings.get(`stocks.${market}StatusBarMode`, 'off');
    const mode: OverseasStatusMode = isStatusDisplayMode(rawMode) ? rawMode : 'off';
    const rawSymbol = settings.get(`stocks.${market}StatusBarSymbol`, '');
    let symbol = '';
    try {
      if (typeof rawSymbol === 'string' && rawSymbol.trim()) symbol = normalizeOverseas(rawSymbol, market);
    } catch {}
    const rawGroup = settings.get(`stocks.${market}StatusBarGroup`, UNGROUPED);
    const rawInterval = settings.get(`stocks.${market}StatusBarIntervalSeconds`, 5);
    return {
      mode,
      symbol: this.symbols[market].includes(symbol) ? symbol : this.symbols[market][0] || '',
      group: typeof rawGroup === 'string' ? rawGroup.trim() : UNGROUPED,
      interval:
        typeof rawInterval === 'number' && Number.isFinite(rawInterval)
          ? Math.max(1, Math.min(300, Math.round(rawInterval)))
          : 5
    };
  }
  /** 隐藏时仍保留用户选择的固定或轮播方式，旧配置没有记录时默认固定。 */
  statusDisplayMode(market: OverseasMarket): OverseasStatusDisplayMode {
    const current = this.statusConfig(market).mode;
    if (current !== 'off') return current;
    const last = this.parent.settings.get(`stocks.${market}StatusBarLastMode`, 'fixed');
    return isStatusDisplayMode(last) ? last : 'fixed';
  }
  async setStatusVisibility(market: OverseasMarket, visible: boolean): Promise<void> {
    if ((market !== 'hk' && market !== 'us') || typeof visible !== 'boolean')
      throw new Error('无效的港美股状态栏设置');
    return this.parent.enqueueSettings(async () => {
      if (this.parent.hidden || this.parent.disposed) return;
      const mode = this.statusConfig(market).mode;
      if ((mode !== 'off') === visible) return;
      const entries = visible
        ? [[`stocks.${market}StatusBarMode`, this.statusDisplayMode(market)]]
        : [
            [`stocks.${market}StatusBarLastMode`, mode],
            [`stocks.${market}StatusBarMode`, 'off']
          ];
      await this.parent.writeSettings(entries, false);
    });
  }
  async setStatusDisplayMode(market: OverseasMarket, mode: OverseasStatusDisplayMode): Promise<void> {
    if ((market !== 'hk' && market !== 'us') || !isStatusDisplayMode(mode))
      throw new Error('无效的港美股状态栏轮播方式');
    return this.parent.enqueueSettings(async () => {
      if (this.parent.hidden || this.parent.disposed) return;
      const entries: [string, string][] = [[`stocks.${market}StatusBarLastMode`, mode]];
      if (this.statusConfig(market).mode !== 'off') entries.push([`stocks.${market}StatusBarMode`, mode]);
      await this.parent.writeSettings(entries, false);
    });
  }
  private statusScope(market: OverseasMarket, config: ReturnType<OverseasWatchlist['statusConfig']>) {
    if (config.mode !== 'all' && config.mode !== 'group') return null;
    const grouping = this.grouping[market];
    // 手动排序无需生成报价表；其他排序方式只需为整个市场生成一次。
    const quotes = this.parent.config.sortBy === 'manual' ? null : this.displayQuotes(market);
    const order = (symbols: string[]) =>
      quotes ? orderedSymbols(symbols, quotes, this.parent.config.sortBy) : [...symbols];
    const marketLabel = market === 'hk' ? '港股' : '美股';
    if (config.mode === 'all') {
      const symbols = grouping.groups.length
        ? grouping.buckets().flatMap((group) => order(group.symbols))
        : order(this.symbols[market]);
      return {
        key: 'all',
        label: `全部${marketLabel}自选`,
        symbols,
        reason: symbols.length ? undefined : `暂无${marketLabel}自选`
      };
    }
    const group = grouping.bucket(config.group);
    if (!group)
      return {
        key: `group:${config.group}`,
        label: '指定分组',
        symbols: [] as string[],
        reason: config.group ? '所选分组已删除或不存在' : '尚未选择分组'
      };
    const symbols = order(group.symbols);
    return {
      key: `group:${config.group}`,
      label: group.name,
      symbols,
      reason: symbols.length ? undefined : `“${group.name}”中暂无${marketLabel}自选`
    };
  }
  private reconcileStatusRotation(market: OverseasMarket, config: ReturnType<OverseasWatchlist['statusConfig']>) {
    const scope = this.statusScope(market, config);
    const state = this.statusRotation[market];
    if (!scope?.symbols.length) {
      this.statusRotation[market] = { key: '', interval: 0, symbol: '', nextAt: 0, lastAt: 0 };
      return scope;
    }
    const now = this.parent.now().getTime();
    if (state.key !== scope.key || !scope.symbols.includes(state.symbol)) {
      this.statusRotation[market] = {
        key: scope.key,
        interval: config.interval,
        symbol: scope.symbols[0],
        nextAt: now + config.interval * 1000,
        lastAt: now
      };
    } else {
      if (!state.nextAt || state.interval !== config.interval || now < state.lastAt) {
        state.interval = config.interval;
        state.nextAt = now + config.interval * 1000;
      }
      state.lastAt = now;
    }
    return scope;
  }
  /** 仅渲染已有报价；自动轮播不修改设置，也不发起行情或指标请求。 */
  renderStatusBars(onlyMarket?: OverseasMarket, advance = false) {
    for (const market of onlyMarket ? [onlyMarket] : (['hk', 'us'] as const)) {
      const status = this.statusItems[market];
      const config = this.statusConfig(market);
      if (this.parent.disposed || this.parent.hidden || config.mode === 'off') {
        if (this.statusVisible[market]) {
          status.hide();
          this.statusVisible[market] = false;
        }
        // 恢复显示后给予完整的间隔，避免老板键解除时立即跳转。
        this.statusRotation[market].nextAt = 0;
        continue;
      }
      const scope = this.reconcileStatusRotation(market, config);
      if (advance && scope?.symbols.length) {
        const state = this.statusRotation[market];
        const now = this.parent.now().getTime();
        if (now >= state.nextAt) {
          state.symbol = scope.symbols[(scope.symbols.indexOf(state.symbol) + 1) % scope.symbols.length];
          state.nextAt = now + config.interval * 1000;
        }
      }
      const symbol = scope?.symbols.length ? this.statusRotation[market].symbol : config.symbol;
      const label = market === 'hk' ? '港股' : '美股';
      const display = symbol ? this.displayInfo(symbol) : null;
      const q = display?.quote;
      const name =
        q?.name ||
        this.quotes.get(symbol)?.name ||
        this.extended.get(symbol)?.overnight?.name ||
        this.extended.get(symbol)?.pre?.name ||
        this.extended.get(symbol)?.post?.name ||
        symbol;
      const description = display?.description || '';
      const staleLabel =
        q && display?.stale && !/未更新|缓存|历史|休市|较早|获取失败|暂无|待确认/.test(description) ? ' · 未更新' : '';
      const usStatusClock = market === 'us' && this.usDisplayMode === 'auto' ? usClock(this.parent.now()) : null;
      const closedLabel =
        usStatusClock?.phase === 'closed' && !unconfirmedUsNight(usStatusClock) && !description.includes('休市')
          ? ' · 休市'
          : '';
      const text = !symbol
        ? `[${label}] 暂无自选`
        : q
          ? `[${label} ${name}] ${q.priceText} (${percentText(q.percent)})${description ? ` · ${description}` : ''}${staleLabel}${closedLabel}${this.parent.paused ? ' · 暂停' : ''}`
          : `[${label} ${name}] ${description || (display?.error ? '获取失败' : '待获取')}${closedLabel}${this.parent.paused ? ' · 暂停' : ''}`;
      const tooltip = symbol
        ? (this.getTreeItem(this.element(symbol), true).tooltip as vscode.MarkdownString)
        : new vscode.MarkdownString(`${label}暂无自选股，请先在自选列表中添加。`);
      if (this.parent.paused) tooltip.appendText('\n自动刷新已暂停，显示现有报价。');
      if (scope)
        tooltip.appendText(
          scope.reason
            ? `\n底部轮播暂未生效：${scope.reason}，显示固定选择。`
            : `\n底部轮播：${scope.label}，每 ${config.interval} 秒切换。`
        );
      tooltip.appendText(`\n点击选择固定显示的${label}自选股。`);
      const color = q && !display?.stale && !this.parent.paused
        ? stockStatusColor(q.percent, this.parent.config.colors)
        : undefined;
      const previous = this.statusRendered[market];
      if (previous.text !== text) status.text = text;
      if (previous.tooltip !== tooltip.value) status.tooltip = tooltip;
      if (previous.color !== color)
        status.color = color?.startsWith('#') ? color : color ? new vscode.ThemeColor(color) : undefined;
      this.statusRendered[market] = { text, tooltip: tooltip.value, color };
      if (!this.statusVisible[market]) {
        status.show();
        this.statusVisible[market] = true;
      }
    }
  }
  async selectStatus(input: OverseasMarket | { market: OverseasMarket; symbol: string }) {
    const market = typeof input === 'string' ? input : input?.market;
    if (!['hk', 'us'].includes(market) || this.parent.hidden || this.parent.disposed) return;
    const label = market === 'hk' ? '港股' : '美股';
    let selectedSymbol = '';
    if (typeof input === 'object') {
      try {
        selectedSymbol = normalizeOverseas(input.symbol, market);
      } catch {}
      if (!this.symbols[market].includes(selectedSymbol)) {
        void privateUI.showErrorMessage(`请先添加${label}自选股。`);
        return;
      }
    } else {
      const config = this.statusConfig(market);
      const scope = this.reconcileStatusRotation(market, config);
      const current = scope?.symbols.length ? this.statusRotation[market].symbol : config.symbol;
      const grouping = this.grouping[market];
      const quotes = this.parent.config.sortBy === 'manual' ? null : this.displayQuotes(market);
      const order = (symbols: string[]) =>
        quotes ? orderedSymbols(symbols, quotes, this.parent.config.sortBy) : [...symbols];
      const ordered = grouping.groups.length
        ? grouping.buckets().flatMap((group) => order(group.symbols))
        : order(this.symbols[market]);
      if (!ordered.length) {
        void privateUI.showErrorMessage(`请先添加${label}自选股。`);
        return;
      }
      const entries = ordered.map((symbol) => {
        const display = this.displayInfo(symbol);
        const quote = display.quote;
        return {
          label: quote?.name || this.quotes.get(symbol)?.name || symbol,
          description: `${symbol}  ${quote?.priceText || '—'}  ${percentText(quote?.percent ?? null)}${symbol === current ? '  当前显示' : ''}`,
          detail: display.description || undefined,
          symbol
        };
      });
      const selected = await privateUI.showQuickPick(entries, { title: `选择底部固定显示的${label}自选股` });
      if (!selected || this.parent.hidden || this.parent.disposed) return;
      selectedSymbol = selected.symbol;
    }
    try {
      await this.parent.enqueueSettings(async () => {
        if (this.parent.hidden || this.parent.disposed || !this.symbols[market].includes(selectedSymbol))
          return;
        await this.parent.writeSettings(
          [
            [`stocks.${market}StatusBarSymbol`, selectedSymbol],
            [`stocks.${market}StatusBarLastMode`, 'fixed'],
            [`stocks.${market}StatusBarMode`, 'fixed']
          ],
          false
        );
      });
    } catch {
      if (!this.parent.hidden && !this.parent.disposed) void privateUI.showErrorMessage('保存底部显示个股失败，请重试。');
    }
  }
  stale(symbol) {
    const q = this.quotes.get(symbol),
      clock = localClock(this.parent.now(), symbol.slice(0, 2));
    if (!q || this.cached.has(symbol) || this.errors.has(symbol) || q.date !== clock.date) return true;
    return clock.polling && clock.minute - timeToMinute(q.timestamp.slice(8, 12)) > 2;
  }
  publish(m, advance = false) {
    if (this.parent.hidden || this.parent.disposed) return;
    this.renderStatusBars(m, advance);
    const header = m === 'us' ? this.usModeDescription() : '';
    const headerChanged = m === 'us' && header !== this.usHeaderSignature;
    if (m === 'us') this.usHeaderSignature = header;
    const changed: string[] = [];
    for (const symbol of this.symbols[m]) {
      const signature = JSON.stringify([
        this.quotes.get(symbol),
        this.errors.get(symbol),
        this.stale(symbol),
        this.parent.paused,
        this.extended.get(symbol),
        this.extendedErrors.get(symbol),
        m === 'us' ? this.displayInfo(symbol) : null
      ]);
      if (this.signatures.get(symbol) !== signature) {
        this.signatures.set(symbol, signature);
        changed.push(symbol);
      }
    }
    if (headerChanged || (changed.length && this.parent.config.sortBy !== 'manual'))
      this.parent.emitter.fire(this.groups[m]);
    else for (const symbol of changed) this.parent.emitter.fire(this.element(symbol));
  }
  publishAll() {
    for (const m of ['hk', 'us']) this.publish(m);
  }
  tick(active = true) {
    for (const m of ['hk', 'us']) {
      this.publish(m, true);
      const clock = localClock(this.parent.now(), m),
        key = m === 'us' ? usPhaseKey(clock) : (clock.tradingDate || clock.date) + ':' + clock.phase,
        boundary = m === 'us' && key !== this.usPhaseKey;
      if (m === 'us') {
        this.usPhaseKey = key;
        if (boundary) this.overnightSchedule.clear();
      }
      // 休市跨日期只更新显示，普通或提前收盘后各最多确认一次。
      const closingConfirmation = m === 'us' && usClosingConfirmation(clock);
      const boundaryFetch = boundary && (clock.phase !== 'closed' || closingConfirmation);
      const pollingDue =
        (m !== 'us' || clock.phase !== 'closed') &&
        (clock.quotePolling ?? clock.polling) &&
        (m === 'us' && clock.phase === 'overnight'
          ? this.symbols.us.some(
              (symbol) => this.parent.now().getTime() >= (this.overnightSchedule.get(symbol)?.next ?? -Infinity)
            )
          : this.parent.now().getTime() - this.last[m] >= 10000);
      if (active && this.symbols[m].length && (pollingDue || boundaryFetch))
        void this.refresh(m, false, boundaryFetch, { fromTick: true });
    }
  }
  async refresh(m, force = false, boundary = false, options: { fromTick?: boolean; resume?: boolean } = {}) {
    if (
      this.parent.disposed ||
      this.parent.hidden ||
      (this.parent.paused && !force) ||
      !this.symbols[m].length
    )
      return;
    if (m === 'us' && boundary && this.inflight[m]) {
      // 阶段切换不能被上一阶段尚未结束的请求吞掉；结束后再按当前阶段补查一次。
      if (!this.pendingBoundary[m]) {
        const followup = this.inflight[m]!.then(async () => {
          // 若有其他刷新先一步开始，允许重新排队，避免等待当前 Promise 自身。
          if (this.pendingBoundary[m] === followup) delete this.pendingBoundary[m];
          if (this.parent.disposed || this.parent.hidden || this.parent.paused) return;
          const clock = usClock(this.parent.now());
          if ((clock.phase !== 'closed' && clock.quotePolling) || usClosingConfirmation(clock))
            await this.refresh(m, false, true, { fromTick: true });
        }).finally(() => {
          if (this.pendingBoundary[m] === followup) delete this.pendingBoundary[m];
        });
        this.pendingBoundary[m] = followup;
      }
      return this.pendingBoundary[m];
    }
    if (this.inflight[m] && this.abort[m]?.signal.aborted)
      return this.inflight[m].then(() => this.refresh(m, force, boundary, options));
    if (this.inflight[m]) return this.inflight[m];
    const symbols = [...this.symbols[m]],
      generation = this.generation,
      clock = localClock(this.parent.now(), m);
    if (m === 'us') {
      const key = usPhaseKey(clock);
      if (key !== this.usPhaseKey) {
        this.usPhaseKey = key;
        this.overnightSchedule.clear();
        boundary = true;
      }
    }
    // 重启或恢复显示时优先使用休市缓存；显式刷新和交易结束确认仍可请求。
    if (
      m === 'us' &&
      !force &&
      !options.fromTick &&
      clock.phase === 'closed' &&
      symbols.every(
        (s) =>
          this.quotes.has(s) ||
          (this.extended.get(s)?.post && validExtended(this.extended.get(s).post, this.parent.now()))
      )
    )
      return;
    const abort = (this.abort[m] = new AbortController());
    this.last[m] = this.parent.now().getTime();
    this.inflight[m] = (async () => {
      try {
        const attemptedAt = this.parent.now().getTime(),
          early = this.symbols.us.some(
            (s) => this.extended.get(s)?.post?.earlyClose && this.extended.get(s).post.date === clock.date
          );
        const dueSymbols =
          m === 'us' && clock.phase === 'overnight'
            ? symbols.filter(
                (s) =>
                  force ||
                  boundary ||
                  options.resume ||
                  attemptedAt >= (this.overnightSchedule.get(s)?.next ?? -Infinity)
              )
            : symbols;
        const loadExtended =
          m === 'us' &&
          (clock.phase === 'overnight'
            ? dueSymbols.length > 0
            : force ||
              boundary ||
              !Number.isFinite(this.lastExtendedAttempt) ||
              ['pre', 'post'].includes(clock.phase) ||
              early ||
              attemptedAt - this.lastExtendedAttempt >= 60000);
        // 夜盘只需在启动、切换、显式刷新或常规价缺失/失败时拉取腾讯常规价。
        // 常规价失败后最多每 5 分钟自动重试；其他时段沿用原有请求节奏。
        const loadRegular =
          m !== 'us' ||
          clock.phase !== 'overnight' ||
          force ||
          boundary ||
          !Number.isFinite(this.lastUsRegularAttempt) ||
          (attemptedAt - this.lastUsRegularAttempt >= 300000 &&
            symbols.some((s) => !this.quotes.has(s) || this.errors.has(s)));
        let extendedTask: Promise<{ quotes: Map<string, any>; errors: Map<string, string> } | null> =
          Promise.resolve(null);
        if (loadExtended) {
          this.lastExtendedAttempt = attemptedAt;
          extendedTask = this.extendedProvider.load(dueSymbols, abort.signal, this.parent.now()).catch((error) => ({
            quotes: new Map(),
            errors: new Map(dueSymbols.map((s) => [s, error.message || '扩展行情获取失败']))
          }));
        }
        const batches: string[][] = [];
        if (loadRegular) {
          if (m === 'us') this.lastUsRegularAttempt = attemptedAt;
          for (let i = 0; i < symbols.length; i += 50) batches.push(symbols.slice(i, i + 50));
        }
        const [results, extendedResult] = await Promise.all([
          Promise.all(
            batches.map(async (batch) => {
              try {
                return parseOverseasQuotes(
                  await this.request(`https://qt.gtimg.cn/q=${batch.join(',')}`, abort.signal),
                  m,
                  batch
                );
              } catch (e) {
                return { quotes: new Map(), errors: new Map(batch.map((s) => [s, e.message || '行情请求失败'])) };
              }
            })
          ),
          extendedTask
        ]);
        if (abort.signal.aborted || generation !== this.generation || this.parent.disposed || this.parent.hidden)
          return;
        for (const result of results) {
          for (const [s, e] of result.errors) this.errors.set(s, e);
          for (const [s, q] of result.quotes) {
            if (q.date > localClock(this.parent.now(), m).date) {
              this.errors.set(s, '行情日期异常');
              continue;
            }
            const old = this.quotes.get(s);
            if (old && q.timestamp < old.timestamp) {
              this.errors.set(s, '行情时间早于上次结果');
              continue;
            }
            this.quotes.set(s, q);
            this.errors.delete(s);
            this.cached.delete(s);
          }
        }
        if (extendedResult)
          for (const symbol of dueSymbols) {
            const q = extendedResult.quotes.get(symbol),
              error = extendedResult.errors.get(symbol),
              currentTime = this.parent.now(),
              currentClock = usClock(currentTime),
              valid = q && validExtended(q, currentTime);
            if (error) this.extendedErrors.set(symbol, error);
            else this.extendedErrors.delete(symbol);
            if (!valid) {
              for (const phase of ['overnight', 'pre', 'post'])
                if (this.extended.get(symbol)?.[phase]) this.extendedCached.add(symbol + ':' + phase);
              if (q && !error) this.extendedErrors.set(symbol, '扩展行情校验失败');
            }
            if (
              ['overnight', 'pre', 'post'].includes(currentClock.phase) &&
              q?.phase !== currentClock.phase &&
              this.extended.get(symbol)?.[currentClock.phase]
            )
              this.extendedCached.add(symbol + ':' + currentClock.phase);
            let receivedCurrentNight = false;
            if (valid) {
              const slots = this.extended.get(symbol) || {};
              if (slots[q.phase] && q.epoch < slots[q.phase].epoch) {
                this.extendedErrors.set(symbol, '扩展报价早于上次结果，保留原数据');
                this.extendedCached.add(symbol + ':' + q.phase);
              } else {
                slots[q.phase] = q;
                this.extended.set(symbol, slots);
                this.extendedCached.delete(symbol + ':' + q.phase);
                receivedCurrentNight =
                  q.phase === 'overnight' &&
                  (q.tradingDate || usClock(new Date(q.epoch)).tradingDate) === currentClock.tradingDate;
              }
            }
            if (
              clock.phase === 'overnight' &&
              currentClock.phase === 'overnight' &&
              currentClock.tradingDate === clock.tradingDate
            ) {
              const previous = this.overnightSchedule.get(symbol),
                failures = receivedCurrentNight ? 0 : (previous?.failures || 0) + 1,
                age = receivedCurrentNight ? currentTime.getTime() - q.epoch : 0,
                retry = receivedCurrentNight
                  ? age <= 5 * 60000
                    ? 10000
                    : 60000
                  : Math.min(300000, 60000 * 2 ** (failures - 1));
              // 无新成交的较早报价并不证明接口故障；适度降低频率继续检查。
              this.overnightSchedule.set(symbol, { failures, next: currentTime.getTime() + retry });
            }
          }
        const saved = this.symbols.us
          .flatMap((s) => Object.values(this.extended.get(s) || {}))
          .filter((q) => validExtended(q, this.parent.now()));
        const regularFingerprint = JSON.stringify([...this.quotes.values()]);
        const extendedFingerprint = JSON.stringify(saved);
        const saveRegular = loadRegular && regularFingerprint !== this.regularCacheFingerprint;
        const saveExtended = m === 'us' && extendedResult && extendedFingerprint !== this.extendedCacheFingerprint;
        if (saveRegular || saveExtended) {
          if (saveRegular) this.regularCacheFingerprint = regularFingerprint;
          if (saveExtended) this.extendedCacheFingerprint = extendedFingerprint;
          this.cacheWrite = this.cacheWrite
            .then(async () => {
              if (saveRegular)
                try {
                  await this.parent.context.globalState.update('overseasQuotes', JSON.parse(regularFingerprint));
                } catch {
                  if (this.regularCacheFingerprint === regularFingerprint) this.regularCacheFingerprint = '';
                }
              if (saveExtended)
                try {
                  await this.parent.context.globalState.update('usExtendedQuotes', JSON.parse(extendedFingerprint));
                } catch {
                  if (this.extendedCacheFingerprint === extendedFingerprint) this.extendedCacheFingerprint = '';
                }
            })
            .catch(() => {});
          await this.cacheWrite;
        }
      } finally {
        delete this.inflight[m];
        delete this.abort[m];
        if (!this.parent.disposed) this.publish(m);
      }
    })();
    return this.inflight[m];
  }
  refreshAll(force = false, resume = false) {
    return Promise.all(['hk', 'us'].map((m) => this.refresh(m, force, false, { resume })));
  }
  async add(element, groupId?: string) {
    const market = element?.market;
    if (!['hk', 'us'].includes(market) || this.parent.hidden || this.parent.disposed) return;
    if (groupId !== undefined && !this.grouping[market].bucket(groupId))
      throw new Error('目标分组已删除，请重新选择。');
    const picker = vscode.window.createQuickPick<OverseasPick>();
    picker.title = `添加${market === 'hk' ? '港股' : '美股'}`;
    picker.placeholder = market === 'hk' ? '输入名称或代码，例如 腾讯 / 00700' : '输入名称或代码，例如 苹果 / AAPL';
    picker.matchOnDescription = true;
    picker.ignoreFocusOut = true;
    if (groupId !== undefined) picker.title += `到「${this.grouping[market].bucket(groupId).name}」`;
    let timer,
      abort,
      generation = 0,
      closed = false,
      accepting = false;
    const update = (value) => {
      generation++;
      const current = generation;
      abort?.abort();
      clearTimeout(timer);
      picker.items = [];
      picker.activeItems = [];
      picker.busy = false;
      if (!value.trim()) return;
      let direct;
      try {
        direct = normalizeOverseas(value, market);
      } catch {}
      if (direct) {
        picker.items = [{ label: `添加 ${direct}`, symbol: direct, alwaysShow: true }];
        picker.activeItems = [picker.items[0]];
      }
      timer = setTimeout(async () => {
        if (closed || this.parent.disposed) return;
        const controller = (abort = new AbortController());
        picker.busy = true;
        try {
          const text = await this.request(
            `https://smartbox.gtimg.cn/s3/?q=${encodeURIComponent(value.trim())}&t=all`,
            controller.signal
          );
          const rows = parseOverseasSearch(text, market);
          if (closed || controller.signal.aborted || current !== generation) return;
          if (rows.length) {
            picker.items = rows.map((r) => ({
              label: r.name,
              description: r.symbol,
              detail: r.pinyin,
              symbol: r.symbol,
              alwaysShow: true
            }));
            picker.activeItems = [picker.items[0]];
          } else if (!direct) picker.items = [{ label: '未找到匹配股票，请尝试完整代码', alwaysShow: true }];
        } catch (e) {
          if (!closed && !controller.signal.aborted && current === generation && !direct)
            picker.items = [{ label: '搜索失败，请输入完整代码', detail: e.message, alwaysShow: true }];
        } finally {
          if (!closed && current === generation) picker.busy = false;
        }
      }, 300);
    };
    return new Promise<void>((resolve) => {
      const listeners = [
        picker.onDidChangeValue(update),
        picker.onDidAccept(async () => {
          const item = picker.selectedItems[0] || picker.activeItems?.[0];
          if (!item?.symbol || accepting) return;
          accepting = true;
          try {
            await this.mutate(market, (list) => [...list, item.symbol!], groupId, [item.symbol]);
            picker.hide();
          } catch (e) {
            accepting = false;
            void privateUI.showErrorMessage(e.message);
          }
        }),
        picker.onDidHide(() => {
          closed = true;
          abort?.abort();
          clearTimeout(timer);
          for (const l of listeners) l.dispose();
          picker.dispose();
          if (this.picker === picker) this.picker = null;
          resolve();
        })
      ];
      this.picker?.hide();
      this.picker = picker;
      picker.show();
    });
  }
  async mutate(market: string, change: (symbols: string[]) => string[], groupId?: string, additions: string[] = []) {
    if (!['hk', 'us'].includes(market)) return;
    await this.parent.enqueueSettings(async () => {
      if (this.parent.hidden || this.parent.disposed) return;
      const grouping = this.grouping[market];
      if (groupId !== undefined && !grouping.bucket(groupId)) throw new Error('目标分组已删除，请重新选择。');
      const unique = [...new Set(change([...this.symbols[market]]).map((s) => normalizeOverseas(s, market)))];
      if (unique.length > 100) throw new Error('每个市场最多100只股票');
      const members = new Set(additions.map((s) => normalizeOverseas(s, market)));
      let groups = normalizeGroups(grouping.groups, unique, (s) => normalizeOverseas(s, market));
      if (groupId !== undefined)
        groups = groups.map((g) => ({
          ...g,
          symbols: [
            ...g.symbols.filter((s) => !members.has(s)),
            ...(g.id === groupId ? unique.filter((s) => members.has(s)) : [])
          ]
        }));
      await this.parent.writeSettings(
        [
          [grouping.symbolsKey, unique],
          [grouping.groupsKey, groups]
        ],
        false
      );
    });
  }
  async remove(element) {
    if (!element || element.kind !== 'overseasStock') return;
    await this.mutate(element.market, (list) => list.filter((s) => s !== element.symbol));
  }
  reorder(payload, target, token) {
    const market = payload.market;
    if (
      !['hk', 'us'].includes(market) ||
      (target && (target.market !== market || !['overseasGroup', 'overseasStock', 'stockGroup'].includes(target.kind)))
    )
      return;
    return this.parent.enqueueSettings(async () => {
      if (this.parent.disposed || this.parent.hidden || token?.isCancellationRequested)
        return;
      const grouping = this.grouping[market];
      const id =
        target?.kind === 'stockGroup'
          ? target.id
          : target?.kind === 'overseasStock'
            ? grouping.idFor(target.symbol)
            : UNGROUPED;
      if (!grouping.bucket(id) || payload.symbols.some((s) => !this.symbols[market].includes(s))) return;
      return grouping.moveNow(payload.symbols, id, target?.kind === 'overseasStock' ? target.symbol : undefined);
    });
  }
  async open(element) {
    try {
      const m = element?.market,
        symbol = normalizeOverseas(element?.symbol, m);
      await vscode.env.openExternal(vscode.Uri.parse(`https://gu.qq.com/${symbol}`));
    } catch (e) {
      void privateUI.showErrorMessage(e.message);
    }
  }
  dispose() {
    this.generation++;
    for (const c of Object.values(this.abort)) c?.abort();
    this.picker?.hide();
    this.statusItems.hk.dispose();
    this.statusItems.us.dispose();
  }
}
export { OverseasWatchlist, normalizeOverseas, parseOverseasSearch, parseOverseasQuotes, localClock };
