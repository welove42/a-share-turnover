import * as vscode from 'vscode';
import * as privateUI from '../../core/ui/privacy';
import {
  POLL_MS,
  PHASE_LABELS,
  stockSession,
  statusBarRefreshAllowed,
  timeToMinute,
  stockTradingMinute
} from '../turnover/market';
import {
  INDEX_SYMBOL,
  isMainlandIndex,
  normalizeSymbol,
  normalizeSymbols,
  isQuote,
  signed,
  percentText,
  orderedSymbols,
  StockProvider
} from './quotes';
import { quoteClock } from '../turnover/view';
import { latestClosedTradingDate, previousTradingDate } from '../turnover/closed-snapshot';
import { StockSearch } from './search';
import { StockSettings } from './settings';
import { StockGroups, normalizeGroups, UNGROUPED } from './groups';
import { trendIcon } from './trend-icon';
import { COLOR_KEYS, stockColors, stockStatusColor } from './colors';
import { OverseasWatchlist } from './overseas/controller';
import { normalizeOverseas } from './overseas/symbols';
import { StockActivity } from './activity';
import { StockListInsights } from './insights';
import { WatchlistHistoryProvider } from './insights-data';
import { StockHoldings, holdingMetrics, signedMoney, percent as holdingPercent } from './holdings';
interface StockPick extends vscode.QuickPickItem {
  market?: string;
  symbols?: string[];
  empty?: boolean;
}
const WATCHLIST_MIME = 'application/vnd.code.tree.welove42.ashareturnover.watchlist';
const OVERSEAS_STATUS_KEYS = new Set(
  ['hk', 'us'].flatMap((market) =>
    ['Mode', 'LastMode', 'Symbol', 'Group', 'IntervalSeconds'].map((field) => `stocks.${market}StatusBar${field}`)
  )
);
const DEBUG_ITEMS = [
  { kind: 'debugPlaceholder', id: 'intro', label: '运行和调试可帮助你发现和修复问题。' },
  { kind: 'debugPlaceholder', id: 'start', label: '运行和调试', icon: 'debug-start' },
  { kind: 'debugPlaceholder', id: 'configure', label: '创建调试配置', icon: 'gear' }
];

function validQuoteClock(timestamp: string): boolean {
  return /^\d{8}([01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(timestamp);
}

class WatchlistController {
  declare context: any;
  declare provider: StockProvider;
  declare now: () => Date;
  declare log: (message: string) => void;
  declare search: StockSearch;
  declare settings: StockSettings;
  declare disposed: boolean;
  declare inflight: any;
  declare abort: AbortController | null;
  declare lastAttempt: number;
  declare generation: number;
  declare quotes: Map<any, any>;
  declare errors: Map<any, any>;
  declare signatures: Map<any, any>;
  declare group: {
    kind: string;
  };
  declare elements: Map<any, any>;
  declare settingsQueue: Promise<void>;
  declare dragIdentity: {};
  declare cached: Set<string>;
  declare paused: boolean;
  private readonly pauseEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangePause = this.pauseEmitter.event;
  declare emitter: vscode.EventEmitter<any>;
  declare onDidChangeTreeData: vscode.Event<any>;
  declare settingsEmitter: vscode.EventEmitter<void>;
  declare onDidChangeSettings: vscode.Event<void>;
  declare tree: vscode.TreeView<any>;
  declare status: vscode.StatusBarItem;
  declare statusVisible: boolean;
  declare statusRendered: { text?: string; tooltip?: string; color?: string };
  declare config: {
    symbols: any[];
    selected: string;
    statusBarRotation: 'off' | 'all' | 'group';
    statusBarRotationGroup: string;
    statusBarRotationIntervalSeconds: number;
    error: string;
    groups: {
      id: any;
      name: string;
      symbols: any;
    }[];
    sortBy: any;
    trendDisplay: string;
    volumeComparison: boolean;
    colors: {
      mode: any;
      up: any;
      down: any;
    };
    closedDates: string[];
  };
  declare grouping: StockGroups;
  declare overseas: OverseasWatchlist;
  declare phaseKey: string;
  declare listener: vscode.Disposable;
  declare timer: NodeJS.Timeout | undefined;
  declare writingSettings: any;
  declare activePicker: vscode.QuickPick<StockPick> | null | undefined;
  declare hidden: any;
  private auctionOnly = false;
  private rotation = { key: '', interval: 0, symbol: '', nextAt: 0, lastAt: 0, manual: false };
  readonly activity: StockActivity;
  readonly insights: StockListInsights;
  readonly holdings: StockHoldings;

  constructor(
    context,
    {
      provider = new StockProvider(),
      search = new StockSearch(),
      insightsProvider = new WatchlistHistoryProvider(),
      now = () => new Date(),
      log = (_message: string) => {}
    } = {}
  ) {
    this.context = context;
    this.provider = provider;
    this.now = now;
    this.log = log;
    this.search = search;
    this.settings = new StockSettings(context, log);
    this.disposed = false;
    this.inflight = null;
    this.abort = null;
    this.lastAttempt = -Infinity;
    this.generation = 0;
    this.quotes = new Map();
    this.errors = new Map();
    this.signatures = new Map();
    this.group = { kind: 'group' };
    this.elements = new Map();
    this.settingsQueue = Promise.resolve();
    this.dragIdentity = {};
    this.cached = new Set();
    this.paused = Boolean(context.globalState.get('stocksPaused', false));
    const stored = context.globalState.get('stockQuotes', []);
    if (Array.isArray(stored)) {
      for (const q of stored) {
        if (!isQuote(q)) continue;
        this.quotes.set(q.symbol, q);
        this.cached.add(q.symbol);
      }
    }
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.settingsEmitter = new vscode.EventEmitter();
    this.onDidChangeSettings = this.settingsEmitter.event;
    this.tree = vscode.window.createTreeView('welove42.aShareTurnover.marketWatch', {
      treeDataProvider: this,
      showCollapseAll: true,
      canSelectMany: true,
      dragAndDropController: {
        dragMimeTypes: [WATCHLIST_MIME],
        dropMimeTypes: [WATCHLIST_MIME],
        handleDrag: (source, transfer, token) => this.handleDrag(source, transfer, token),
        handleDrop: (target, transfer, token) => this.handleDrop(target, transfer, token)
      }
    });
    this.status = vscode.window.createStatusBarItem(
      'aShareTurnover.selectedStock',
      vscode.StatusBarAlignment.Right,
      99
    );
    this.status.name = '上证指数 / 自选股';
    this.status.command = 'welove42.aShareTurnover.stocks.selectStatus';
    this.statusVisible = false;
    this.statusRendered = {};
    this.config = this.readConfig();
    this.grouping = new StockGroups(this);
    this.overseas = new OverseasWatchlist(this);
    this.activity = new StockActivity(this);
    this.insights = new StockListInsights(this, insightsProvider);
    this.holdings = new StockHoldings(context.globalState);
    this.phaseKey = '';
    this.listener = vscode.workspace.onDidChangeConfiguration((event) => {
      if (this.writingSettings) return;
      if (
        !event.affectsConfiguration('aShareTurnover.stocks') &&
        !event.affectsConfiguration('aShareTurnover.additionalClosedDates')
      )
        return;
      const previous = this.config;
      this.config = this.readConfig();
      const overseasChanged = this.syncOverseas();
      const symbolsChanged = JSON.stringify(previous.symbols) !== JSON.stringify(this.config.symbols);
      const structural =
        overseasChanged ||
        symbolsChanged ||
        previous.sortBy !== this.config.sortBy ||
        previous.trendDisplay !== this.config.trendDisplay ||
        previous.volumeComparison !== this.config.volumeComparison ||
        JSON.stringify(previous.groups) !== JSON.stringify(this.config.groups) ||
        JSON.stringify(previous.colors) !== JSON.stringify(this.config.colors);
      const reload = symbolsChanged || previous.selected !== this.config.selected;
      if (reload) {
        this.generation++;
        this.abort?.abort();
      }
      if (previous.selected !== this.config.selected) this.showRotationSelection(this.config.selected);
      if (
        !overseasChanged &&
        JSON.stringify(previous) === JSON.stringify(this.config) &&
        [...OVERSEAS_STATUS_KEYS].some((key) => event.affectsConfiguration(`aShareTurnover.${key}`))
      ) {
        this.overseas.renderStatusBars();
        return;
      }
      this.publish(structural);
      if (reload && !this.paused) {
        void (this.inflight || Promise.resolve()).then(() => {
          if (!this.disposed && !this.paused) return this.refresh();
        });
      }
    });
  }
  readConfig() {
    const c = vscode.workspace.getConfiguration('aShareTurnover');
    let symbols: string[] = [],
      error = '',
      selected = INDEX_SYMBOL;
    try {
      symbols = normalizeSymbols(this.settings.get('stocks.symbols', []));
    } catch (e) {
      error = e.message;
    }
    try {
      selected = normalizeSymbol(this.settings.get('stocks.statusBarSymbol', INDEX_SYMBOL));
    } catch {
      error ||= '状态栏代码无效，已使用上证指数';
    }
    // A removed watchlist item cannot remain secretly selected in the status bar.
    if (selected !== INDEX_SYMBOL && !symbols.includes(selected)) selected = INDEX_SYMBOL;
    const rotation = this.settings.get('stocks.statusBarRotation', 'off');
    const rotationGroup = this.settings.get('stocks.statusBarRotationGroup', UNGROUPED);
    const rotationInterval = this.settings.get('stocks.statusBarRotationIntervalSeconds', 5);
    return {
      symbols,
      selected,
      statusBarRotation: rotation === 'all' || rotation === 'group' ? rotation : 'off',
      statusBarRotationGroup: typeof rotationGroup === 'string' ? rotationGroup.trim() : UNGROUPED,
      statusBarRotationIntervalSeconds:
        typeof rotationInterval === 'number' && Number.isFinite(rotationInterval)
          ? Math.max(1, Math.min(300, Math.round(rotationInterval)))
          : 5,
      error,
      groups: normalizeGroups(this.settings.get('stocks.groups', []), symbols),
      sortBy: this.settings.get('stocks.sortBy', 'manual'),
      trendDisplay: this.settings.get('stocks.trendDisplay', 'text'),
      volumeComparison: this.settings.get('stocks.volumeComparison', true),
      colors: stockColors((key, fallback) => this.settings.get(key, fallback)),
      closedDates: c.get<string[]>('additionalClosedDates', [])
    };
  }
  start() {
    const c = this.clock();
    this.phaseKey = c.date + c.phase;
    this.publish(true);
    this.timer = setInterval(() => void this.tick(), 1000);
    if (!this.paused) void this.refresh();
    if (!this.paused) void this.overseas.refreshAll();
  }
  syncOverseas() {
    const previous = JSON.stringify([this.overseas.symbols, this.overseas.stockGroups]);
    const membership = () => JSON.stringify(['hk', 'us'].map((m) => [...this.overseas.symbols[m]].sort()));
    const previousMembership = membership();
    this.overseas.read();
    if (previousMembership !== membership()) {
      const running = Object.values(this.overseas.inflight);
      this.overseas.changed();
      void Promise.all(running).then(() => {
        if (!this.disposed && !this.paused) return this.overseas.refreshAll();
      });
    }
    return previous !== JSON.stringify([this.overseas.symbols, this.overseas.stockGroups]);
  }
  groupingFor(market = 'a') {
    return market === 'a' ? this.grouping : this.overseas.grouping[market];
  }
  async groupCommand(operation, element) {
    if (this.hidden || this.disposed) return;
    let market = element ? element.market || 'a' : undefined;
    if (!market)
      market = (
        await privateUI.showQuickPick(
          [
            { label: 'A 股', market: 'a' },
            { label: '港股', market: 'hk' },
            { label: '美股', market: 'us' }
          ],
          { title: '选择自选市场' }
        )
      )?.market;
    const grouping = market && this.groupingFor(market);
    if (!grouping || this.hidden || this.disposed) return;
    if (operation === 'create') return grouping.create();
    if (operation === 'add') return grouping.add(element?.kind === 'stockGroup' ? element.id : UNGROUPED);
    if (['rename', 'remove', 'move'].includes(operation)) return grouping[operation](element);
  }
  clock() {
    return stockSession(this.now(), this.config.closedDates);
  }
  private autoRefreshAllowed(clock: ReturnType<typeof stockSession>) {
    return (
      statusBarRefreshAllowed(clock, this.lastAttempt) ||
      (clock.phase === 'auction' && this.config.symbols.some((symbol) => !isMainlandIndex(symbol)))
    );
  }
  tick() {
    if (this.disposed || this.hidden) return;
    const clock = this.clock(),
      key = clock.date + clock.phase;
    const boundary = key !== this.phaseKey;
    const openingAfterAuction = boundary && clock.phase === 'opening' && this.auctionOnly;
    this.phaseKey = key;
    this.advanceRotation();
    // 港美股 tick 会推进轮播并刷新自己的状态栏，避免先重复渲染一遍。
    this.publish(false, false);
    this.overseas.tick(!this.paused);
    if (
      !this.paused &&
      (!this.inflight || openingAfterAuction) &&
      this.autoRefreshAllowed(clock) &&
      (boundary || this.now().getTime() - this.lastAttempt >= POLL_MS)
    )
      return this.refresh();
  }
  stale(symbol) {
    const q = this.quotes.get(symbol),
      clock = this.clock();
    if (
      !q ||
      this.cached.has(symbol) ||
      this.errors.has(symbol) ||
      q.date !== clock.date ||
      !validQuoteClock(q.timestamp)
    )
      return true;
    if (this.pendingQuote(symbol, clock)) return true;
    return (
      clock.polling && stockTradingMinute(clock.minute) - stockTradingMinute(timeToMinute(q.timestamp.slice(8, 12))) > 2
    );
  }
  /** 只调整展示：收盘缓存仍须被其他功能视为非实时数据。 */
  private isLatestClose(symbol: string) {
    const q = this.quotes.get(symbol),
      now = this.now(),
      clock = stockSession(now, this.config.closedDates);
    if (
      !q ||
      !isQuote(q) ||
      q.price === null ||
      q.priceText === '—' ||
      Number(q.priceText) !== q.price ||
      q.percent === null ||
      !Number.isFinite(q.percent)
    )
      return false;
    if (!validQuoteClock(q.timestamp) || q.timestamp.slice(8, 12) < '1500') return false;
    const currentTimestamp = clock.date.replace(/-/g, '') + clock.time.replace(/:/g, '');
    if (q.timestamp > currentTimestamp) return false;
    return latestClosedTradingDate(now, this.config.closedDates) === q.date;
  }
  private statusStale(symbol: string, latestClose: boolean) {
    if (latestClose) return false;
    const q = this.quotes.get(symbol),
      clock = this.clock();
    // 收盘后盘中旧价不再随着定时刷新停止而被误视为最新行情。
    if (q && (clock.phase === 'after' || clock.phase === 'settling')) return true;
    const currentTimestamp = clock.date.replace(/-/g, '') + clock.time.replace(/:/g, '');
    return this.stale(symbol) || Boolean(q && q.timestamp > currentTimestamp);
  }
  /** 只重置展示。指数从 09:25 接受当日报价，个股和 ETF 从 09:15 接受竞价。 */
  private pendingQuote(symbol: string, clock = this.clock()): 'reset' | 'waiting' | undefined {
    if (clock.phase === 'closed' || clock.minute < 540) return;
    const q = this.quotes.get(symbol);
    if (isMainlandIndex(symbol)) {
      if (clock.phase === 'before' || clock.phase === 'auction') return 'reset';
      // 收盘后沿用收盘校验和过期提示。
      if (clock.phase === 'settling' || clock.phase === 'after') return;
      if (
        !q ||
        q.date !== clock.date ||
        q.timestamp.slice(8, 12) < '0925' ||
        q.timestamp.slice(8) > clock.time.replaceAll(':', '') ||
        !validQuoteClock(q.timestamp) ||
        !(q.price > 0) ||
        Number(q.priceText) !== q.price ||
        !Number.isFinite(q.percent)
      )
        return 'waiting';
    } else if (
      this.config.symbols.includes(symbol) &&
      (clock.phase === 'before' || !q || q.date !== clock.date || q.timestamp.slice(8, 12) < '0915')
    )
      return 'reset';
  }
  private resetPrice(symbol: string) {
    const q = this.quotes.get(symbol),
      clock = this.clock();
    if (!q || !isQuote(q) || !validQuoteClock(q.timestamp)) return '—';
    if (q.date === clock.date && Number.isFinite(q.previousClose) && q.previousClose != null && q.previousClose > 0) {
      const decimals = q.priceText.split('.')[1]?.length ?? 2;
      return q.previousClose.toFixed(Math.min(decimals, 4));
    }
    // 仅使用上一交易日收盘后的报价，避免将断线时的旧盘中价当成昨收。
    return q.date === previousTradingDate(clock.date, this.config.closedDates) &&
      q.timestamp.slice(8, 12) >= '1500' &&
      q.price !== null &&
      Number(q.priceText) === q.price
      ? q.priceText
      : '—';
  }
  displayQuotes() {
    const clock = this.clock();
    return new Map(
      [...this.quotes].map(([symbol, quote]) => {
        const pending = this.pendingQuote(symbol, clock);
        return [symbol, pending ? { ...quote, percent: pending === 'reset' ? 0 : null } : quote];
      })
    );
  }
  private rotationScope(): { key: string; label: string; symbols: string[]; reason?: string } | null {
    const mode = this.config.statusBarRotation;
    if (mode === 'off') return null;
    const quotes = this.displayQuotes();
    const order = (symbols: string[]) => orderedSymbols(symbols, quotes, this.config.sortBy);
    if (mode === 'all') {
      const symbols = this.config.groups.length
        ? this.grouping.buckets().flatMap((group) => order(group.symbols))
        : order(this.config.symbols);
      return {
        key: 'all',
        label: '全部 A 股自选',
        symbols,
        reason: symbols.length ? undefined : '暂无 A 股自选'
      };
    }
    const id = this.config.statusBarRotationGroup;
    const group = this.grouping.bucket(id);
    if (!group)
      return {
        key: `group:${id}`,
        label: '指定分组',
        symbols: [],
        reason: id ? '所选分组已删除或不存在' : '尚未选择分组'
      };
    const symbols = order(group.symbols);
    return {
      key: `group:${id}`,
      label: group.name,
      symbols,
      reason: symbols.length ? undefined : `“${group.name}”中暂无 A 股自选`
    };
  }
  private reconcileRotation() {
    const scope = this.rotationScope();
    if (!scope || !scope.symbols.length) {
      this.rotation = { key: '', interval: 0, symbol: '', nextAt: 0, lastAt: 0, manual: false };
      return scope;
    }
    const interval = this.config.statusBarRotationIntervalSeconds;
    const now = this.now().getTime();
    const manualStillValid =
      this.rotation.manual &&
      (this.rotation.symbol === INDEX_SYMBOL || this.config.symbols.includes(this.rotation.symbol));
    if (this.rotation.key !== scope.key || (!scope.symbols.includes(this.rotation.symbol) && !manualStillValid)) {
      this.rotation = {
        key: scope.key,
        interval,
        symbol: scope.symbols[0],
        nextAt: now + interval * 1000,
        lastAt: now,
        manual: false
      };
    } else if (this.rotation.interval !== interval || now < this.rotation.lastAt) {
      this.rotation.interval = interval;
      this.rotation.nextAt = now + interval * 1000;
    }
    this.rotation.lastAt = now;
    return scope;
  }
  private advanceRotation() {
    const scope = this.reconcileRotation();
    if (!scope?.symbols.length || this.now().getTime() < this.rotation.nextAt) return;
    const current = scope.symbols.indexOf(this.rotation.symbol);
    this.rotation.symbol = scope.symbols[(current + 1) % scope.symbols.length];
    this.rotation.manual = false;
    this.rotation.nextAt = this.now().getTime() + this.config.statusBarRotationIntervalSeconds * 1000;
  }
  private postponeRotation() {
    const scope = this.reconcileRotation();
    if (scope?.symbols.length)
      this.rotation.nextAt = this.now().getTime() + this.config.statusBarRotationIntervalSeconds * 1000;
  }
  private showRotationSelection(symbol: string) {
    const scope = this.reconcileRotation();
    if (!scope?.symbols.length) return false;
    this.rotation.symbol = symbol;
    this.rotation.manual = true;
    this.rotation.nextAt = this.now().getTime() + this.config.statusBarRotationIntervalSeconds * 1000;
    return true;
  }
  /** 轮播只改变内存中的显示项；配置中的固定选择保持不变。 */
  displayedStatusSymbol() {
    const scope = this.reconcileRotation();
    return scope?.symbols.length ? this.rotation.symbol : this.config.selected;
  }
  getChildren(element) {
    if (this.hidden) return element ? [] : DEBUG_ITEMS;
    if (!element) return [this.group, ...this.overseas.getGroups()];
    if (element.kind === 'overseasGroup') return this.overseas.getChildren(element);
    if (element.kind === 'stockGroup') return this.groupingFor(element.market)?.children(element.id) || [];
    if (element.kind !== 'group') return [];
    if (this.config.groups.length) return this.grouping.buckets().map((g) => this.grouping.element(g.id));
    return orderedSymbols(this.config.symbols, this.displayQuotes(), this.config.sortBy).map((symbol) =>
      this.element(symbol)
    );
  }
  element(symbol) {
    if (!this.elements.has(symbol)) this.elements.set(symbol, { kind: 'stock', symbol });
    return this.elements.get(symbol);
  }
  getParent(element) {
    if (element.kind === 'stock')
      return this.config.groups.length ? this.grouping.element(this.grouping.idFor(element.symbol)) : this.group;
    if (element.kind === 'stockGroup')
      return !element.market || element.market === 'a' ? this.group : this.overseas.groups[element.market];
    if (element.kind === 'overseasStock') {
      const grouping = this.groupingFor(element.market);
      return grouping.groups.length
        ? grouping.element(grouping.idFor(element.symbol))
        : this.overseas.groups[element.market];
    }
    return undefined;
  }
  getTreeItem(element) {
    if (element.kind === 'debugPlaceholder') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
      item.id = `debug-placeholder:${element.id}`;
      if (element.icon) item.iconPath = new vscode.ThemeIcon(element.icon);
      return item;
    }
    if (this.hidden) return new vscode.TreeItem('', vscode.TreeItemCollapsibleState.None);
    if (element.kind === 'overseasGroup' || element.kind === 'overseasStock')
      return this.activity.decorate(this.overseas.getTreeItem(element), element);
    if (element.kind === 'stockGroup')
      return this.activity.decorate(this.groupingFor(element.market).treeItem(element), element);
    if (element.kind === 'group') {
      const item = new vscode.TreeItem(
        `A Stock (${this.config.symbols.length})`,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.id = 'a-share-watchlist';
      item.contextValue = 'aShareRoot';
      item.description = '涨跌幅 · 现价 · 名称';
      item.tooltip = '点击新建分组可分类管理 A 股；拖动个股可排序或移动分组。拖到 A 股标题会移至未分组末尾。';
      return this.activity.decorate(item, element);
    }
    const q = this.quotes.get(element.symbol),
      pending = this.pendingDisplay(element.symbol),
      stale = !!pending || this.stale(element.symbol),
      holding = this.holdings.get(element.symbol),
      metrics = holding && q ? holdingMetrics(holding, q) : null;
    const label = pending
      ? `${pending.percent.padStart(7)}   ${pending.price.padStart(8)}   [${pending.name}]`
      : q
        ? `${percentText(q.percent).padStart(7)}   ${q.priceText.padStart(8)}   [${q.name}]`
        : `—   —   [${element.symbol}]`;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.id = `stock:${element.symbol}`;
    item.contextValue = 'aShareStock';
    item.command = {
      command: 'welove42.aShareTurnover.stocks.openChart',
      title: '查看详细行情图表',
      arguments: [element.symbol]
    };
    const holdingDescription = holding
      ? metrics
        ? `持仓 ${signedMoney(metrics.profitLoss)} (${holdingPercent(metrics.returnPct)})`
        : `持仓 ${holding.shares} 股`
      : '';
    const quoteDescription = pending
      ? pending.label
      : this.errors.has(element.symbol)
        ? '获取失败'
        : stale
          ? q && q.date !== this.clock().date
            ? q.date.slice(5)
            : '缓存'
          : '';
    item.description = [quoteDescription, holdingDescription].filter(Boolean).join(' · ');
    item.iconPath = pending
      ? trendIcon(this.context.extensionUri, 0, this.config.colors)
      : this.errors.has(element.symbol)
        ? new vscode.ThemeIcon('warning')
        : trendIcon(this.context.extensionUri, q?.percent, this.config.colors);
    item.tooltip = this.tooltip(element.symbol, pending);
    item.accessibilityInformation = {
      label: pending
        ? `${pending.name} ${element.symbol}，${pending.detail}`
        : `${q?.name || element.symbol} ${element.symbol}，现价 ${q?.priceText || '未知'}，涨跌幅 ${percentText(q?.percent ?? null)}${stale ? '，非实时或缓存' : ''}`
    };
    if (!pending) this.insights.decorate(item, q, 'a', stale);
    return this.activity.decorate(item, element);
  }
  private pendingDisplay(symbol: string) {
    const state = this.pendingQuote(symbol);
    if (!state) return;
    const name = this.quotes.get(symbol)?.name || (symbol === INDEX_SYMBOL ? '上证指数' : symbol);
    if (state === 'waiting') {
      const label = this.errors.has(symbol) ? '获取失败' : '待获取';
      return { state, name, price: '—', percent: '—', label, detail: '等待今日 09:25 起的有效指数行情。' };
    }
    const price = this.resetPrice(symbol);
    return {
      state,
      name,
      price,
      percent: percentText(0),
      label: '待今日行情',
      detail: `上个交易日收盘价：${price}\n涨跌幅已重置为 0.00%，等待今日行情；重置值不是实时涨跌幅。`
    };
  }
  private tooltip(symbol, pending: ReturnType<WatchlistController['pendingDisplay']>) {
    const q = this.quotes.get(symbol),
      holding = this.holdings.get(symbol),
      metrics = holding && q ? holdingMetrics(holding, q) : null,
      tip = new vscode.MarkdownString();
    tip.isTrusted = false;
    tip.supportHtml = false;
    tip.appendText(
      pending
        ? `${pending.name}（${symbol}）\n\n${pending.detail}`
        : q
          ? `${q.name}（${symbol}）\n\n现价：${q.priceText}　涨跌幅：${percentText(q.percent)}\n涨跌额：${signed(q.delta, 3)}　昨收：${q.previousClose}\n最高：${q.high ?? '—'}　最低：${q.low ?? '—'}\n行情时间：${q.date} ${quoteClock(q.timestamp)}（北京）`
          : `${symbol}\n尚未获取行情`
    );
    if (this.paused) tip.appendText('\n自动刷新已暂停。');
    if (!pending && this.isLatestClose(symbol))
      tip.appendText(this.cached.has(symbol) ? '\n最近交易日收盘行情，来自缓存。' : '\n最近交易日收盘行情。');
    else if (!pending && this.statusStale(symbol, false))
      tip.appendText('\n当前为缓存、非当日行情或行情未更新，请核对行情时间。');
    if (holding) {
      tip.appendText(`\n持仓：${holding.shares} 股，单位成本：${holding.cost.toFixed(3)}`);
      if (metrics)
        tip.appendText(
          `\n持仓市值：${metrics.marketValue.toFixed(2)}　浮动盈亏：${signedMoney(metrics.profitLoss)}（${holdingPercent(metrics.returnPct)}）` +
            (metrics.dayProfitLoss === null ? '' : `\n今日参考盈亏：${signedMoney(metrics.dayProfitLoss)}`)
        );
      else tip.appendText('\n持仓盈亏：等待有效报价');
    }
    if (this.errors.has(symbol)) tip.appendText('\n' + this.errors.get(symbol));
    if (this.config.groups.length && this.config.symbols.includes(symbol))
      tip.appendText('\n分组：' + this.grouping.bucket(this.grouping.idFor(symbol))?.name);
    tip.appendText('\n拖动可排序或移动分组；点击查看详细图表，右键可移动分组、删除自选或在底部显示。');
    return tip;
  }
  publish(structural = false, renderOverseas = true) {
    if (this.disposed) return;
    this.activity?.refresh();
    this.insights?.reconcile();
    this.tree.title = this.hidden ? '运行和调试' : '自选股（名称 / 代码）';
    if (this.hidden) {
      this.tree.description = undefined;
      this.tree.message = undefined;
      if (structural) this.emitter.fire(undefined);
      this.renderStatus();
      if (renderOverseas) this.overseas.renderStatusBars();
      return;
    }
    const clock = this.clock();
    const hasOverseas = this.overseas && (this.overseas.symbols.hk.length || this.overseas.symbols.us.length);
    const description = this.paused
      ? '已暂停'
      : `${hasOverseas ? 'A股 ' : ''}${PHASE_LABELS[clock.phase]} · ${this.autoRefreshAllowed(clock) && clock.phase !== 'settling' ? '10秒刷新' : '自动刷新已停止'}${hasOverseas ? '；港美股按各自时段刷新' : ''}`;
    if (this.tree.description !== description) this.tree.description = description;
    const failing = this.config.symbols.filter((s) => this.errors.has(s)).length;
    const message =
      this.config.error || (failing ? `${failing} 个代码获取失败，已保留上次行情，可悬停查看原因。` : undefined);
    if (this.tree.message !== message) this.tree.message = message;
    let reorder = false;
    const changes: string[] = [];
    for (const symbol of this.config.symbols) {
      const signature = JSON.stringify([
        this.quotes.get(symbol),
        this.errors.get(symbol),
        this.stale(symbol),
        this.pendingQuote(symbol, clock),
        this.paused
      ]);
      if (signature !== this.signatures.get(symbol)) {
        changes.push(symbol);
        reorder = true;
        this.signatures.set(symbol, signature);
      }
    }
    if (structural || (reorder && this.config.sortBy !== 'manual')) this.emitter.fire(undefined);
    else for (const symbol of changes) this.emitter.fire(this.element(symbol));
    this.renderStatus();
    if (renderOverseas) this.overseas.renderStatusBars();
  }
  renderStatus() {
    if (this.hidden) {
      if (this.statusVisible) {
        this.status.hide();
        this.statusVisible = false;
      }
      return;
    }
    const symbol = this.displayedStatusSymbol(),
      q = this.quotes.get(symbol);
    const pending = this.pendingDisplay(symbol),
      stale = !!pending || this.statusStale(symbol, this.isLatestClose(symbol));
    const text = pending
      ? pending.state === 'reset'
        ? `[${pending.name}] ${pending.price} (${pending.percent}) · ${pending.label}`
        : `[${pending.name}] ${this.paused ? '暂停' : pending.label}`
      : q
        ? `[${q.name}] ${q.priceText} (${percentText(q.percent)})${this.paused ? ' · 暂停' : stale ? ' · 未更新' : ''}`
        : `[${symbol === INDEX_SYMBOL ? '上证指数' : symbol}] ${this.errors.has(symbol) ? '获取失败' : '待获取'}`;
    const tooltip = this.tooltip(symbol, pending);
    const scope = this.rotationScope();
    if (scope)
      tooltip.appendText(
        scope.reason
          ? `\n底部轮播暂未生效：${scope.reason}，显示固定选择。`
          : `\n底部轮播：${scope.label}，每 ${this.config.statusBarRotationIntervalSeconds} 秒切换。`
      );
    tooltip.appendText('\n点击切换上证指数 / 自选股。');
    const color = !stale && !this.paused ? stockStatusColor(q?.percent, this.config.colors) : undefined;
    if (text !== this.statusRendered.text) this.status.text = text;
    if (tooltip.value !== this.statusRendered.tooltip) this.status.tooltip = tooltip;
    if (color !== this.statusRendered.color)
      this.status.color = color?.startsWith('#') ? color : color ? new vscode.ThemeColor(color) : undefined;
    this.statusRendered = { text, tooltip: tooltip.value, color };
    if (!this.statusVisible) {
      this.status.show();
      this.statusVisible = true;
    }
  }
  refresh(manual = false) {
    if (this.disposed || this.hidden) return Promise.resolve();
    const clock = this.clock();
    if (!manual && (this.paused || !this.autoRefreshAllowed(clock))) return Promise.resolve();
    const auction = !manual && clock.phase === 'auction';
    if (this.inflight) {
      if (this.abort?.signal.aborted || (!auction && this.auctionOnly))
        return this.inflight.then(() => this.refresh(manual));
      return this.inflight;
    }
    const allSymbols = [...new Set([INDEX_SYMBOL, ...this.config.symbols])];
    const symbols = auction ? allSymbols.filter((symbol) => !isMainlandIndex(symbol)) : allSymbols;
    const generation = this.generation;
    const abort = (this.abort = new AbortController());
    this.lastAttempt = this.now().getTime();
    this.auctionOnly = auction;
    this.inflight = (async () => {
      try {
        const result = await this.provider.load(symbols, abort.signal);
        if (this.disposed || abort.signal.aborted || generation !== this.generation) return;
        // 竞价只查询个股和 ETF，保留未参与本批查询的指数状态。
        const errors = new Map(result.errors);
        if (auction)
          for (const [symbol, message] of this.errors)
            if (isMainlandIndex(symbol) && allSymbols.includes(symbol)) errors.set(symbol, message);
        this.errors = errors;
        for (const [symbol, q] of result.quotes) {
          if (isQuote(q) && q.date <= this.clock().date) {
            this.quotes.set(symbol, q);
            this.cached.delete(symbol);
          } else this.errors.set(symbol, '行情字段或日期异常，已保留上次成功行情');
        }
        const failures = symbols.filter((symbol) => this.errors.has(symbol)).length;
        if (failures) this.log(`自选股：${failures} 个代码获取失败`);
        await this.context.globalState
          .update('stockQuotes', allSymbols.map((s) => this.quotes.get(s)).filter(Boolean))
          .catch(() => {});
      } catch (error) {
        if (!this.disposed && !abort.signal.aborted) {
          for (const symbol of symbols) this.errors.set(symbol, error.message);
          this.log('自选股行情请求失败');
        }
      } finally {
        this.inflight = null;
        this.abort = null;
        if (!this.disposed) this.publish(false);
      }
    })();
    return this.inflight;
  }
  async add(input, groupId?: string) {
    // View-title actions can pass the focused tree item instead of stock input.
    if (typeof input !== 'string' && !Array.isArray(input)) return this.searchAndAdd();
    let additions;
    try {
      try {
        additions = normalizeSymbols(input);
      } catch (error) {
        if (typeof input !== 'string' || !input.trim() || /[,，;；]/.test(input)) throw error;
        return this.searchAndAdd(input, groupId ? 'a' : undefined, groupId);
      }
    } catch (e) {
      return privateUI.showErrorMessage(e.message);
    }
    return this.enqueueSettings(async () => {
      if (this.disposed || this.hidden) return;
      if (groupId !== undefined && !this.grouping.bucket(groupId)) throw new Error('目标分组已删除，请重新选择。');
      let symbols;
      try {
        symbols = normalizeSymbols([...this.config.symbols, ...additions]);
      } catch (e) {
        return privateUI.showErrorMessage(e.message);
      }
      if (groupId === undefined) await this.writeSetting('stocks.symbols', symbols);
      else {
        const adding = new Set(additions);
        const groups = this.config.groups.map((g) => ({
          ...g,
          symbols: [...g.symbols.filter((s) => !adding.has(s)), ...(g.id === groupId ? additions : [])]
        }));
        await this.writeSettings(
          [
            ['stocks.symbols', symbols],
            ['stocks.groups', normalizeGroups(groups, symbols)]
          ],
          JSON.stringify(symbols) !== JSON.stringify(this.config.symbols)
        );
      }
    });
  }
  enqueueSettings(operation) {
    const job = this.settingsQueue.then(operation);
    this.settingsQueue = job.catch(() => {});
    return job;
  }
  updateSetting(key, value) {
    return this.enqueueSettings(() => this.writeSetting(key, value));
  }
  async writeSetting(key, value) {
    const entries = [[key, value]];
    if (key === 'stocks.symbols' && this.config.groups.length)
      entries.push(['stocks.groups', normalizeGroups(this.config.groups, value)]);
    return this.writeSettings(
      entries,
      ![
        'stocks.groups',
        'stocks.trendDisplay',
        'stocks.volumeComparison',
        'stocks.statusBarRotation',
        'stocks.statusBarRotationGroup',
        'stocks.statusBarRotationIntervalSeconds'
      ].includes(key) &&
        !COLOR_KEYS.has(key) &&
        !OVERSEAS_STATUS_KEYS.has(key)
    );
  }
  async writeSettings(entries, reload = true) {
    const previous = this.config;
    this.writingSettings = (this.writingSettings || 0) + 1;
    try {
      for (const [key, value] of entries) await this.settings.set(key, value);
    } finally {
      this.writingSettings--;
      if (!this.disposed) {
        if (reload) {
          this.generation++;
          this.abort?.abort();
        }
        this.config = this.readConfig();
        const overseasChanged = this.syncOverseas();
        if (previous.selected !== this.config.selected) this.showRotationSelection(this.config.selected);
        const statusOnly =
          !reload &&
          entries.length > 0 &&
          entries.every(([key]) => OVERSEAS_STATUS_KEYS.has(key)) &&
          !overseasChanged &&
          JSON.stringify(previous) === JSON.stringify(this.config);
        if (statusOnly) {
          this.overseas.renderStatusBars();
          // 设置可能回退到本机存储，单独通知设置页，避免触发自选列表重绘。
          this.settingsEmitter.fire();
        } else this.publish(true);
        if (reload && !this.paused)
          void (this.inflight || Promise.resolve()).then(() => {
            if (!this.disposed && !this.paused) return this.refresh();
          });
      }
    }
  }
  handleDrag(source, transfer, token) {
    if (this.disposed || this.hidden || token.isCancellationRequested || !Array.isArray(source) || !source.length)
      return;
    const market = source[0]?.market || 'a';
    if (
      source.every(
        (item) =>
          item?.kind === 'stockGroup' &&
          (('market' in item ? item.market : undefined) || 'a') === market &&
          this.groupingFor(market)?.groups.some((g) => g.id === item.id)
      )
    ) {
      transfer.set(
        WATCHLIST_MIME,
        new vscode.DataTransferItem({ owner: this.dragIdentity, market, groupIds: source.map((item) => item.id) })
      );
      return;
    }
    if (
      source.every(
        (item) =>
          item?.kind === 'overseasStock' &&
          item.market === source[0].market &&
          this.overseas.symbols[item.market]?.includes(item.symbol)
      )
    ) {
      transfer.set(
        WATCHLIST_MIME,
        new vscode.DataTransferItem({
          owner: this.dragIdentity,
          market: source[0].market,
          symbols: source.map((item) => item.symbol)
        })
      );
      return;
    }
    if (source.some((item) => item?.kind !== 'stock' || !this.config.symbols.includes(item.symbol))) return;
    transfer.set(
      WATCHLIST_MIME,
      new vscode.DataTransferItem({ owner: this.dragIdentity, symbols: source.map((item) => item.symbol) })
    );
  }
  handleDrop(target, transfer, token) {
    const payload = transfer.get(WATCHLIST_MIME)?.value;
    if (this.disposed || this.hidden || token.isCancellationRequested || payload?.owner !== this.dragIdentity) return;
    if (Array.isArray(payload.groupIds)) {
      const market = payload.market || 'a',
        grouping = this.groupingFor(market);
      if (
        !grouping ||
        (target &&
          ((target.market || 'a') !== market || !['group', 'overseasGroup', 'stockGroup'].includes(target.kind)))
      )
        return;
      return grouping.reorder(payload.groupIds, target?.kind === 'stockGroup' ? target.id : undefined, token);
    }
    if (!Array.isArray(payload.symbols)) return;
    if (payload.market) return this.overseas.reorder(payload, target, token);
    return this.enqueueSettings(async () => {
      if (this.disposed || token.isCancellationRequested) return;
      if (this.hidden) return;
      if (this.config.groups.length) {
        if (target && ((target.market || 'a') !== 'a' || !['group', 'stockGroup', 'stock'].includes(target.kind)))
          return;
        const id =
          target?.kind === 'stockGroup'
            ? target.id
            : target?.kind === 'stock'
              ? this.grouping.idFor(target.symbol)
              : UNGROUPED;
        if (!this.grouping.bucket(id) || payload.symbols.some((s) => !this.config.symbols.includes(s))) return;
        return this.grouping.moveNow(payload.symbols, id, target?.kind === 'stock' ? target.symbol : undefined);
      }
      const visible = orderedSymbols(this.config.symbols, this.displayQuotes(), this.config.sortBy);
      const moving = new Set<string>(payload.symbols);
      if (!moving.size || [...moving].some((symbol) => !visible.includes(symbol))) return;
      if (
        target &&
        target.kind !== 'group' &&
        (target.kind !== 'stock' || !visible.includes(target.symbol) || moving.has(target.symbol))
      )
        return;
      const selected = visible.filter((symbol) => moving.has(symbol));
      const rest = visible.filter((symbol) => !moving.has(symbol));
      let at = rest.length;
      if (target?.kind === 'stock') {
        at = rest.indexOf(target.symbol);
        // Dropping lower moves after the target; dropping higher moves before it.
        if (visible.indexOf(selected[0]) < visible.indexOf(target.symbol)) at++;
      }
      const next = [...rest.slice(0, at), ...selected, ...rest.slice(at)];
      if (next.every((symbol, index) => symbol === visible[index])) return;
      this.writingSettings = (this.writingSettings || 0) + 1;
      try {
        await this.settings.set('stocks.symbols', next);
        if (this.config.sortBy !== 'manual') await this.settings.set('stocks.sortBy', 'manual');
      } catch (error) {
        if (!this.disposed) void privateUI.showErrorMessage(`无法保存自选股顺序：${error.message || '请重试'}`);
      } finally {
        this.writingSettings--;
        if (!this.disposed) {
          this.config = this.readConfig();
          this.publish(true);
        }
      }
    });
  }
  searchAndAdd(initial = '', marketFilter?: string, groupId?: string) {
    if (this.disposed || this.hidden) return Promise.resolve();
    if (groupId !== undefined) {
      if (!this.grouping.bucket(groupId)) return Promise.reject(new Error('目标分组已删除，请重新选择。'));
      marketFilter = 'a';
    }
    const picker = vscode.window.createQuickPick<StockPick>();
    picker.title = '搜索并添加自选股';
    picker.placeholder = '搜索A股、港股、美股：例如 贵州茅台 / 腾讯 / 苹果 / 00700 / AAPL';
    if (marketFilter === 'a') {
      picker.title = '添加 A 股自选';
      picker.placeholder = '输入 A 股名称、拼音或代码，例如 贵州茅台 / gzmt / 600519';
    }
    if (groupId !== undefined) picker.title = `添加 A 股到「${this.grouping.bucket(groupId)?.name}」`;
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.ignoreFocusOut = true;
    let timer,
      abort,
      generation = 0,
      closed = false,
      accepting = false;
    const update = async (value) => {
      const current = ++generation;
      abort?.abort();
      clearTimeout(timer);
      picker.busy = false;
      picker.items = [];
      picker.activeItems = [];
      if (!value.trim()) return;
      let direct,
        directMarket = 'a';
      try {
        direct = normalizeSymbols(value);
      } catch {
        /* A name or partial code needs lookup. */
      }
      if (!direct && /^(?:hk\d{1,5}|\d{5}|\d{1,5}\.hk)$/i.test(value.trim())) {
        direct = [normalizeOverseas(value, 'hk')];
        directMarket = 'hk';
      } else if (!direct && /^(?:us[A-Z][A-Z0-9.]{0,13}|[A-Z][A-Z0-9]{0,9}(?:\.[A-Z]{1,3})?)$/.test(value.trim())) {
        direct = [normalizeOverseas(value, 'us')];
        directMarket = 'us';
      }
      if (marketFilter && directMarket !== marketFilter) direct = undefined;
      if (direct?.length) {
        picker.items = [
          {
            label: direct.length === 1 ? `添加 ${direct[0]}` : `批量添加 ${direct.length} 个代码`,
            description: `${directMarket === 'hk' ? '港股' : directMarket === 'us' ? '美股' : 'A股'} · ${direct.join(', ')}`,
            market: directMarket,
            symbols: direct,
            alwaysShow: true
          }
        ];
        picker.activeItems = [picker.items[0]];
      }
      timer = setTimeout(async () => {
        if (closed || this.disposed) return;
        const request = (abort = new AbortController());
        picker.busy = true;
        try {
          if (direct?.length > 1) return;
          const result = await (this.search.searchAll
            ? this.search.searchAll(value.trim(), request.signal)
            : this.search.search(value.trim(), request.signal));
          if (closed || this.disposed || request.signal.aborted || current !== generation) return;
          const entries = result
            .filter(
              (item) =>
                !marketFilter || (('market' in item ? (item.market as string) : undefined) || 'a') === marketFilter
            )
            .map((item) => {
              const market = ('market' in item ? (item.market as string) : undefined) || 'a',
                selected = market === 'a' ? this.config.symbols : this.overseas.symbols[market];
              return {
                label: item.name,
                description: `${market === 'hk' ? '港股' : market === 'us' ? '美股' : 'A股'} · ${item.symbol}`,
                detail: `${item.pinyin || ''}${selected?.includes(item.symbol) ? ' · 已在自选' : ''}`,
                market,
                symbols: [item.symbol],
                alwaysShow: true
              };
            });
          picker.items = entries.length
            ? entries
            : direct?.length
              ? picker.items
              : [{ label: '未找到匹配股票，请换一个名称或完整代码', empty: true, alwaysShow: true }];
          picker.activeItems = picker.items[0]?.symbols ? [picker.items[0]] : [];
        } catch (e) {
          if (!closed && !request.signal.aborted && current === generation && !direct?.length)
            picker.items = [
              {
                label: '搜索失败，重新输入可重试；也可直接输入完整代码',
                detail: e.message,
                empty: true,
                alwaysShow: true
              }
            ];
        } finally {
          if (!closed && current === generation) picker.busy = false;
        }
      }, 300);
    };
    return new Promise<void>((resolve) => {
      const listeners = [
        picker.onDidChangeValue((value) => void update(value)),
        picker.onDidAccept(async () => {
          const item = picker.selectedItems[0] || picker.activeItems?.[0];
          if (!item?.symbols || accepting) return;
          accepting = true;
          try {
            if (item.market === 'hk' || item.market === 'us')
              await this.overseas.mutate(item.market, (list) => [...list, ...item.symbols!]);
            else await this.add(item.symbols, groupId);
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
          for (const listener of listeners) listener.dispose();
          picker.dispose();
          this.activePicker = null;
          resolve();
        })
      ];
      this.activePicker?.hide();
      this.activePicker = picker;
      picker.value = initial;
      picker.show();
      void update(initial);
    });
  }
  async remove(element) {
    let symbol = typeof element === 'string' ? normalizeSymbol(element) : element?.symbol;
    if (!symbol) {
      const selected = await privateUI.showQuickPick(
        this.config.symbols.map((s) => ({ label: this.quotes.get(s)?.name || s, description: s, symbol: s })),
        { title: '删除自选股' }
      );
      symbol = selected?.symbol;
    }
    if (!symbol) return;
    if (symbol === this.config.selected && symbol !== INDEX_SYMBOL) {
      await this.updateSetting('stocks.statusBarSymbol', INDEX_SYMBOL);
    }
    await this.enqueueSettings(() =>
      this.writeSetting(
        'stocks.symbols',
        this.config.symbols.filter((s) => s !== symbol)
      )
    );
  }
  /** 设置当前 A 股的股数和单位成本。持仓不会随移出自选而删除。 */
  async editHolding(element) {
    if (this.disposed || this.hidden) return;
    let symbol = typeof element === 'string' ? normalizeSymbol(element) : element?.symbol;
    if (!symbol) {
      const selected = await privateUI.showQuickPick(
        this.config.symbols.map((s) => ({
          label: this.quotes.get(s)?.name || s,
          description: `${s}${this.holdings.get(s) ? ' · 已设置持仓' : ''}`,
          symbol: s
        })),
        { title: '选择要设置持仓的 A 股' }
      );
      symbol = selected?.symbol;
    }
    if (!symbol || !this.config.symbols.includes(symbol)) return;
    const current = this.holdings.get(symbol),
      name = this.quotes.get(symbol)?.name || symbol,
      sharesText = await privateUI.showInputBox({
        title: `设置 ${name} 持仓股数`,
        value: current ? String(current.shares) : '',
        prompt: '输入实际持有股数，例如 1000。取消不会修改。',
        validateInput: (value) => {
          const number = Number(value.trim());
          return Number.isFinite(number) && number > 0 ? undefined : '请输入大于 0 的数字';
        }
      });
    if (sharesText === undefined || this.disposed || this.hidden) return;
    const costText = await privateUI.showInputBox({
      title: `设置 ${name} 单位成本`,
      value: current ? String(current.cost) : '',
      prompt: '输入每股平均成本，单位与行情一致。取消不会修改。',
      validateInput: (value) => {
        const number = Number(value.trim());
        return Number.isFinite(number) && number > 0 ? undefined : '请输入大于 0 的数字';
      }
    });
    if (costText === undefined || this.disposed || this.hidden) return;
    const shares = Number(sharesText.trim()),
      cost = Number(costText.trim());
    if (!Number.isFinite(shares) || shares <= 0 || !Number.isFinite(cost) || cost <= 0) return;
    try {
      await this.holdings.set(symbol, { shares, cost });
      this.publish(true);
    } catch (error) {
      void privateUI.showErrorMessage(error.message || '持仓保存失败');
    }
  }
  async clearHolding(element) {
    if (this.disposed || this.hidden) return;
    const symbol = typeof element === 'string' ? normalizeSymbol(element) : element?.symbol;
    if (!symbol || !this.holdings.get(symbol)) return;
    await this.holdings.set(symbol, null);
    this.publish(true);
  }
  async showHoldings() {
    if (this.disposed || this.hidden) return;
    const entries = this.config.symbols
      .map((symbol) => {
        const holding = this.holdings.get(symbol),
          quote = this.quotes.get(symbol),
          metrics = holding && quote ? holdingMetrics(holding, quote) : null;
        if (!holding) return null;
        return {
          label: this.quotes.get(symbol)?.name || symbol,
          description: metrics
            ? `${symbol} · 浮盈亏 ${signedMoney(metrics.profitLoss)} (${holdingPercent(metrics.returnPct)})`
            : `${symbol} · ${holding.shares} 股，等待有效报价`,
          symbol
        };
      })
      .filter((entry): entry is { label: string; description: string; symbol: string } => entry !== null);
    if (!entries.length) {
      void vscode.window.showInformationMessage('尚未设置股票持仓。右键 A 股自选可设置股数和单位成本。');
      return;
    }
    const selected = await privateUI.showQuickPick(entries, { title: '我的 A 股持仓' });
    if (selected?.symbol) await this.editHolding(selected.symbol);
  }
  async selectStatus(element) {
    let symbol = typeof element === 'string' ? normalizeSymbol(element) : element?.symbol;
    if (!symbol) {
      const displayed = this.displayedStatusSymbol();
      const entries = [...new Set([INDEX_SYMBOL, ...this.config.symbols])].map((s) => {
        const q = this.quotes.get(s);
        const pending = this.pendingDisplay(s);
        return {
          label: q?.name || (s === INDEX_SYMBOL ? '上证指数' : s),
          description: pending
            ? `${s}  ${pending.price}  ${pending.percent} · ${pending.label}${s === displayed ? '  当前显示' : ''}`
            : `${s}  ${q?.priceText || '—'}  ${percentText(q?.percent ?? null)}${s === displayed ? '  当前显示' : ''}`,
          symbol: s
        };
      });
      const selected = await privateUI.showQuickPick(entries, { title: '选择底部状态栏显示的指数 / 个股' });
      symbol = selected?.symbol;
    }
    if (!symbol) return;
    if (symbol !== INDEX_SYMBOL && !this.config.symbols.includes(symbol))
      return privateUI.showErrorMessage('请先将该代码加入自选股');
    await this.updateSetting('stocks.statusBarSymbol', symbol);
    if (this.config.selected === symbol && this.showRotationSelection(symbol)) this.publish(false);
  }
  /** Search every market locally and jump to the selected item. */
  async locateWatchlist() {
    if (this.disposed || this.hidden) return;
    const entries: Array<vscode.QuickPickItem & { symbol: string; market: 'a' | 'hk' | 'us'; element: any }> = [];
    for (const symbol of this.config.symbols) {
      const quote = this.quotes.get(symbol);
      entries.push({
        label: quote?.name || symbol,
        description: `A股 · ${symbol}`,
        detail: `${quote?.priceText || '—'}  ${percentText(quote?.percent ?? null)}`,
        symbol,
        market: 'a',
        element: this.element(symbol)
      });
    }
    for (const market of ['hk', 'us'] as const) {
      for (const symbol of this.overseas.symbols[market]) {
        const display = this.overseas.displayInfo(symbol),
          quote = display.quote,
          name = quote?.name || this.overseas.quotes.get(symbol)?.name || symbol;
        entries.push({
          label: name,
          description: `${market === 'hk' ? '港股' : '美股'} · ${symbol}`,
          detail: `${quote?.priceText || '—'}  ${percentText(quote?.percent ?? null)}`,
          symbol,
          market,
          element: this.overseas.element(symbol)
        });
      }
    }
    if (!entries.length) {
      void vscode.window.showInformationMessage('还没有自选股，请先添加。');
      return;
    }
    const picker = vscode.window.createQuickPick<(typeof entries)[number]>();
    picker.title = '自选快速定位';
    picker.placeholder = '输入名称、拼音或代码，跨 A 股 / 港股 / 美股搜索';
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.items = entries;
    return new Promise<void>((resolve) => {
      const listeners = [
        picker.onDidAccept(async () => {
          const item = picker.selectedItems[0];
          if (!item) return;
          picker.hide();
          const action = await privateUI.showQuickPick(
            [
              { label: '在侧栏定位', action: 'reveal' },
              { label: '打开行情图表', action: 'chart' }
            ],
            { title: `${item.label}（${item.symbol}）` }
          );
          if (!action) return;
          if (action.action === 'chart') {
            await vscode.commands.executeCommand('welove42.aShareTurnover.stocks.openChart', item.symbol);
            return;
          }
          try {
            await this.tree.reveal(item.element, { select: true, focus: true, expand: true });
          } catch (error) {
            this.log(`自选快速定位失败：${error.message || error}`);
            await this.tree.reveal(item.element, { select: true, focus: true });
          }
        }),
        picker.onDidHide(() => {
          for (const listener of listeners) listener.dispose();
          picker.dispose();
          resolve();
        })
      ];
      picker.show();
    });
  }
  async sort() {
    const chosen = await privateUI.showQuickPick(
      [
        { label: '手动顺序（可拖拽）', mode: 'manual' },
        { label: '涨幅从高到低', mode: 'percentDesc' },
        { label: '跌幅从大到小', mode: 'percentAsc' }
      ],
      { title: '自选股排序' }
    );
    if (chosen) await this.updateSetting('stocks.sortBy', chosen.mode);
  }
  async togglePause() {
    this.paused = !this.paused;
    this.pauseEmitter.fire();
    if (this.paused) {
      this.abort?.abort();
      for (const abort of Object.values(this.overseas.abort)) abort?.abort();
    }
    await this.context.globalState.update('stocksPaused', this.paused);
    this.publish(false);
    this.overseas.publishAll();
    if (!this.paused) {
      if (this.inflight) await this.inflight;
      await Promise.all(Object.values(this.overseas.inflight));
      return Promise.all([this.refresh(), this.overseas.refreshAll(false, true)]);
    }
  }
  setHidden(hidden) {
    this.hidden = hidden;
    if (hidden) {
      this.generation++;
      this.abort?.abort();
      for (const controller of Object.values(this.overseas.abort)) controller?.abort();
      this.activePicker?.hide();
      this.overseas.picker?.hide();
    }
    if (!hidden) this.postponeRotation();
    this.publish(true);
    if (!hidden && !this.paused) {
      const pending = [this.inflight, ...Object.values(this.overseas.inflight)].filter(Boolean);
      void Promise.all(pending).then(() => {
        if (!this.disposed && !this.hidden && !this.paused)
          return Promise.all([this.refresh(), this.overseas.refreshAll(false, true)]);
      });
    }
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.abort?.abort();
    this.activePicker?.hide();
    this.activity.dispose();
    this.insights.dispose();
    this.overseas.dispose();
    this.listener.dispose();
    this.tree.dispose();
    this.status.dispose();
    this.emitter.dispose();
    this.settingsEmitter.dispose();
    this.pauseEmitter.dispose();
  }
}
export { WatchlistController };
