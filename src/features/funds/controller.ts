import * as vscode from 'vscode';
import * as privateUI from '../../core/ui/privacy';
import { shanghaiClock, session } from '../turnover/market';
import { signed, percentText } from '../watchlist/quotes';
import { StockSettings } from '../watchlist/settings';
import { trendIcon } from '../watchlist/trend-icon';
import {
  FUND_POLL_MS,
  fundCode,
  fundCodes,
  isFundQuote,
  holdingPosition,
  holdingReturn,
  FundProvider,
  fundUrl
} from './data';
import { isFundEstimate, estimateReason } from './estimates';
import { HoldingsSync, readPositions } from './sync';

interface FundPick extends vscode.QuickPickItem {
  codes?: string[];
  empty?: boolean;
}
class FundsController {
  private positionSync: HoldingsSync;
  declare context: any;
  declare provider: FundProvider;
  declare now: () => Date;
  declare log: (message: string) => void;
  declare settings: StockSettings;
  declare quotes: Map<any, any>;
  declare errors: Map<any, any>;
  declare elements: Map<any, any>;
  declare signatures: Map<any, any>;
  declare disposed: boolean;
  declare cached: boolean;
  declare inflight: any;
  declare abort: AbortController | null;
  declare lastAttempt: number;
  declare generation: number;
  declare paused: boolean;
  declare estimates: Map<any, any>;
  declare estimateNotes: Map<any, any>;
  declare estimateCached: Set<any>;
  declare holdings: Record<string, { shares: number; cost: number }>;
  declare holdingWrite: Promise<void>;
  declare emitter: vscode.EventEmitter<any>;
  declare onDidChangeTreeData: vscode.Event<any>;
  declare tree: vscode.TreeView<any>;
  declare listeners: vscode.Disposable[];
  declare enabled: boolean;
  declare configError: any;
  declare estimateEnabled: boolean;
  declare closedDates: any[];
  declare symbols: string[];
  declare timer: NodeJS.Timeout | undefined;
  declare writingSettings: any;
  declare activePicker: vscode.QuickPick<FundPick> | null | undefined;
  declare hidden: any;

  constructor(context, { provider = new FundProvider(), now = () => new Date(), log = (_message: string) => {} } = {}) {
    this.context = context;
    this.provider = provider;
    this.now = now;
    this.log = log;
    this.settings = new StockSettings(context, (message) => log(message.replace('自选股设置', '基金列表设置')));
    this.quotes = new Map();
    this.errors = new Map();
    this.elements = new Map();
    this.signatures = new Map();
    this.disposed = false;
    this.cached = true;
    this.inflight = null;
    this.abort = null;
    this.lastAttempt = -Infinity;
    this.generation = 0;
    this.paused = Boolean(context.globalState.get('fundsPaused', false));
    const cache = context.globalState.get('fundQuotes', []);
    if (Array.isArray(cache)) for (const q of cache) if (isFundQuote(q)) this.quotes.set(q.code, q);
    this.estimates = new Map();
    this.estimateNotes = new Map();
    this.estimateCached = new Set();
    const estimates = context.globalState.get('fundEstimates', []);
    if (Array.isArray(estimates))
      for (const e of estimates)
        if (isFundEstimate(e) && Date.parse(e.time.replace(' ', 'T') + ':00+08:00') <= this.now().getTime() + 120000) {
          this.estimates.set(e.code, e);
          this.estimateCached.add(e.code);
        }
    this.holdings = this.readHoldings();
    this.positionSync = new HoldingsSync(
      context.globalState,
      () => vscode.workspace.getConfiguration('aShareTurnover').get<boolean>('sync.fundHoldings', true) === true
    );
    this.holdingWrite = Promise.resolve();
    this.readConfig();
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.tree = vscode.window.createTreeView('welove42.aShareTurnover.funds', { treeDataProvider: this });
    this.listeners = [
      this.tree.onDidChangeVisibility((event) => {
        this.publish();
        if (!event.visible) this.abort?.abort();
        else if (!this.paused) void this.refresh(true);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          this.writingSettings ||
          (!event.affectsConfiguration('aShareTurnover.funds') &&
            !event.affectsConfiguration('aShareTurnover.additionalClosedDates'))
        )
          return;
        this.generation++;
        this.abort?.abort();
        this.readConfig();
        this.publish(true);
        if (!this.paused) void this.refresh(true);
      })
    ];
  }
  readConfig() {
    this.enabled = vscode.workspace.getConfiguration('aShareTurnover').get('funds.enabled', true);
    this.configError = '';
    this.estimateEnabled = vscode.workspace.getConfiguration('aShareTurnover').get('funds.estimateEnabled', true);
    this.closedDates = vscode.workspace.getConfiguration('aShareTurnover').get('additionalClosedDates', []);
    try {
      this.symbols = fundCodes(this.settings.get('funds.symbols', []));
    } catch (error) {
      this.configError = error.message;
      this.symbols ||= [];
    }
  }
  start() {
    this.publish(true);
    this.timer = setInterval(() => void this.tick(), 1000);
    if (!this.paused) void this.refresh();
  }
  tick() {
    if (!this.disposed && !this.hidden && this.tree.visible) this.publish();
    if (
      !this.disposed &&
      this.enabled &&
      this.symbols.length &&
      !this.paused &&
      this.tree.visible &&
      !this.inflight &&
      this.now().getTime() - this.lastAttempt >= FUND_POLL_MS
    )
      return this.refresh(true);
  }
  getChildren(element) {
    return !element && this.enabled && !this.hidden ? this.symbols.map((code) => this.element(code)) : [];
  }
  getParent() {
    return undefined;
  }
  element(code) {
    if (!this.elements.has(code)) this.elements.set(code, { kind: 'fund', code });
    return this.elements.get(code);
  }
  displayEstimate(code) {
    const e = this.estimates.get(code);
    return this.estimateEnabled && !estimateReason(e, this.quotes.get(code), this.now()) ? e : undefined;
  }
  getTreeItem(element) {
    const code = element.code,
      q = this.quotes.get(code),
      position = this.holdings[code],
      income = holdingReturn(q, position),
      failed = this.errors.has(code);
    const e = this.displayEstimate(code),
      estimatedIncome = e ? holdingReturn({ ...q, nav: e.nav, date: e.time.slice(0, 10) }, position) : null;
    const estimateCache = e && (this.estimateCached.has(code) || this.paused);
    const label = !q
      ? `—   —   [${code}]`
      : q.kind === 'money'
        ? `${q.incomeUnit === 10000 ? '万份' : '百份'}收益 ${q.incomePerUnit.toFixed(4)}   [${q.name}]`
        : `${e ? '估算' : '净值'} ${percentText(e?.percent ?? q.percent).padStart(7)}   ${(e?.nav ?? q.nav).toFixed(4)}   [${q.name}]`;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.id = `fund:${code}`;
    item.contextValue = 'aShareFund';
    const detail = estimatedIncome
      ? `估算持仓 ${signed(estimatedIncome.profit)} (${percentText(estimatedIncome.rate)})`
      : income
        ? `持仓 ${signed(income.profit)} (${percentText(income.rate)})`
        : q?.kind === 'money'
          ? `七日年化 ${percentText(q.sevenDayYield)}`
          : position
            ? '持仓待计算'
            : '可设置持仓';
    item.description = `${failed ? '净值获取失败 · ' : (e ? estimateCache : this.cached && q) ? '缓存 · ' : ''}${e ? e.time.slice(5) : q?.date || '待公布'} · ${detail}`;
    item.command = { command: 'welove42.aShareTurnover.funds.open', title: '查看基金详情', arguments: [code] };
    item.iconPath = failed
      ? new vscode.ThemeIcon('warning')
      : q?.kind === 'money'
        ? new vscode.ThemeIcon('pie-chart')
        : trendIcon(this.context.extensionUri, e?.percent ?? q?.percent);
    const tip = new vscode.MarkdownString();
    tip.isTrusted = false;
    tip.supportHtml = false;
    tip.appendText(`${q?.name || code}（${code}）\n类型：${q?.type || '待查询'}\n\n`);
    if (!q) tip.appendText('尚未获取已公布数据。');
    else if (q.kind === 'money')
      tip.appendText(
        `${q.incomeUnit === 10000 ? '每万份' : '每百份'}收益：${q.incomePerUnit.toFixed(4)}\n七日年化：${percentText(q.sevenDayYield)}\n收益日期：${q.date}\n货币基金不按单位净值计算持仓盈亏；当前只展示基金已公布的收益指标。`
      );
    else {
      const lastEstimate = this.estimates.get(code);
      if (this.estimateEnabled) {
        if (lastEstimate) {
          const reason = estimateReason(lastEstimate, q, this.now());
          tip.appendText(
            `${e ? '盘中估算' : '上次估算（仅供回看）'}${estimateCache ? ' · 缓存' : ''}：${lastEstimate.nav.toFixed(4)}\n估算涨跌：${percentText(lastEstimate.percent)}\n估算时间：${lastEstimate.time}（北京，分钟精度）\n基准净值：${lastEstimate.baseNav.toFixed(4)}（${lastEstimate.baseDate}）\n估值来源：天天基金 / 东方财富（${lastEstimate.sourceHost}）\n`
          );
          if (reason) tip.appendText(`${reason}，列表显示已公布净值。\n`);
          if (estimatedIncome)
            tip.appendText(
              `\n预估持仓市值：${estimatedIncome.value.toFixed(2)}\n预估持仓收益：${signed(estimatedIncome.profit)}（${percentText(estimatedIncome.rate)}）\n今日预估收益：${signed((e.nav - e.baseNav) * estimatedIncome.shares)}\n今日预估收益 = 份额 ×（估算净值 − 基准净值）。\n`
            );
        } else tip.appendText('暂无盘中估算，列表显示已公布净值。\n');
        if (this.estimateNotes.has(code)) tip.appendText('估值状态：' + this.estimateNotes.get(code) + '\n');
        tip.appendText('估算仅供参考，不代表基金正式净值或实际收益；ETF 的估算净值也不是场内成交价。\n\n');
      }
      tip.appendText(
        `单位净值：${q.nav.toFixed(4)}\n净值日涨跌：${percentText(q.percent)}\n累计净值：${q.cumulativeNav === null ? '—' : q.cumulativeNav.toFixed(4)}\n净值日期：${q.date}`
      );
      if (income)
        tip.appendText(
          `\n\n持仓份额：${income.shares}\n持仓总成本：${income.cost.toFixed(2)}\n按净值计算的市值：${income.value.toFixed(2)}\n持仓收益：${signed(income.profit)}\n持仓收益率：${percentText(income.rate)}\n计算依据：${income.date}已公布净值。\n持仓收益 = 份额 × 单位净值 − 持仓总成本。金额与净值同币种，未换汇。分红、份额变动及费用需自行更新份额和成本；不包含已赎回部分收益。`
        );
      else tip.appendText('\n\n点击行末铅笔设置持仓份额、持仓总成本，可查看个人持仓收益。');
    }
    tip.appendText('\n\n净值来源：天天基金 / 东方财富。正式净值公布日期不一定是今天，QDII 等可能延后公布。');
    if (this.cached && q) tip.appendText('\n当前为重启前保存的缓存。');
    if (this.paused) tip.appendText('\n自动检查已暂停。');
    if (failed) tip.appendText('\n' + this.errors.get(code));
    tip.appendText('\n点击打开基金详情；右键可编辑或清除持仓，移出列表。');
    item.tooltip = tip;
    item.accessibilityInformation = { label: `${label}，${item.description}` };
    return item;
  }
  publish(structural = false) {
    if (this.disposed) return;
    this.tree.title = this.hidden ? '调用堆栈' : '基金';
    if (this.hidden) {
      this.tree.description = undefined;
      this.tree.message = undefined;
      if (structural) this.emitter.fire(undefined);
      return;
    }
    const description = !this.enabled
      ? '已禁用'
      : this.paused
        ? '已暂停'
        : !this.symbols.length
          ? '点击＋添加基金'
          : this.tree.visible
            ? `${this.estimateEnabled ? '盘中估算 / 净值' : '已公布净值'} · 60秒检查`
            : '展开后检查更新';
    if (this.tree.description !== description) this.tree.description = description;
    const failed = this.symbols.filter((code) => this.errors.has(code)).length;
    const message =
      this.configError || (failed ? `${failed}只基金未更新，保留上次数据；悬停查看原因及净值日期。` : undefined);
    if (this.tree.message !== message) this.tree.message = message;
    const changed: string[] = [];
    for (const code of this.symbols) {
      const signature = JSON.stringify([
        this.quotes.get(code),
        this.errors.get(code),
        this.holdings[code],
        this.paused,
        this.cached,
        this.estimateEnabled,
        this.estimates.get(code),
        this.estimateNotes.get(code),
        this.estimateCached.has(code),
        this.estimateEnabled ? estimateReason(this.estimates.get(code), this.quotes.get(code), this.now()) : ''
      ]);
      if (this.signatures.get(code) !== signature) {
        this.signatures.set(code, signature);
        changed.push(code);
      }
    }
    if (structural) this.emitter.fire(undefined);
    else for (const code of changed) this.emitter.fire(this.element(code));
  }
  refresh(automatic = false) {
    if (
      this.disposed ||
      this.hidden ||
      !this.enabled ||
      !this.symbols.length ||
      (automatic && (this.paused || !this.tree.visible))
    )
      return Promise.resolve();
    if (this.inflight && this.abort?.signal.aborted) return this.inflight.then(() => this.refresh(automatic));
    if (this.inflight) return this.inflight;
    const codes = [...this.symbols],
      generation = this.generation,
      abort = (this.abort = new AbortController());
    this.lastAttempt = this.now().getTime();
    this.inflight = (async () => {
      try {
        const clock = session(this.now(), this.closedDates);
        const estimateCodes = codes.filter((code) => this.quotes.get(code)?.kind !== 'money');
        const fetchEstimates =
          this.estimateEnabled &&
          typeof this.provider.loadEstimates === 'function' &&
          estimateCodes.length &&
          clock.phase !== 'closed' &&
          clock.minute >= 570 &&
          clock.minute <= 930;
        const [navResult, estimateResult] = await Promise.allSettled([
          this.provider.load(codes, abort.signal),
          fetchEstimates ? this.provider.loadEstimates(estimateCodes, abort.signal) : undefined
        ]);
        if (this.disposed || abort.signal.aborted || this.generation !== generation) return;
        if (navResult.status === 'fulfilled') {
          const result = navResult.value;
          this.errors = new Map(result.errors);
          for (const code of codes) {
            const q = result.quotes.get(code);
            if (!q) {
              this.errors.set(code, this.errors.get(code) || '本次未返回该基金净值');
              continue;
            }
            if (
              isFundQuote(q) &&
              q.code === code &&
              q.date <= shanghaiClock(this.now()).date &&
              (!this.quotes.has(code) || q.date >= this.quotes.get(code).date)
            )
              this.quotes.set(code, q);
            else this.errors.set(code, '基金数据或净值日期异常，保留上次成功数据');
          }
          this.cached = false;
        } else {
          for (const code of codes) this.errors.set(code, navResult.reason?.message || '基金净值请求失败');
          this.log('基金净值请求失败');
        }
        if (fetchEstimates)
          for (const code of estimateCodes) {
            const result = estimateResult.status === 'fulfilled' ? estimateResult.value : undefined,
              e = result?.estimates.get(code),
              previous = this.estimates.get(code);
            if (result?.unavailable.has(code)) {
              this.estimates.delete(code);
              this.estimateCached.delete(code);
              this.estimateNotes.set(code, '数据源未提供盘中估算');
            } else if (
              isFundEstimate(e) &&
              e.code === code &&
              (!previous || e.time >= previous.time) &&
              Date.parse(e.time.replace(' ', 'T') + ':00+08:00') <= this.now().getTime() + 120000
            ) {
              this.estimates.set(code, e);
              this.estimateCached.delete(code);
              this.estimateNotes.delete(code);
            } else {
              this.estimateCached.add(code);
              this.estimateNotes.set(
                code,
                result?.errors.get(code) ||
                  (estimateResult.status === 'rejected'
                    ? estimateResult.reason?.message
                    : '估值数据或时间异常，保留上次估算') ||
                  '估值获取失败'
              );
            }
          }
        await this.context.globalState
          .update('fundQuotes', codes.map((code) => this.quotes.get(code)).filter(Boolean))
          .catch(() => {});
        await this.context.globalState
          .update('fundEstimates', codes.map((code) => this.estimates.get(code)).filter(Boolean))
          .catch(() => {});
      } catch (error) {
        if (!this.disposed && !abort.signal.aborted) {
          for (const code of codes) this.errors.set(code, error.message || '基金请求失败');
          this.log('基金净值请求失败');
        }
      } finally {
        this.inflight = null;
        this.abort = null;
        if (!this.disposed) this.publish();
      }
    })();
    return this.inflight;
  }
  async saveSymbols(values) {
    const codes = fundCodes(values);
    this.writingSettings = (this.writingSettings || 0) + 1;
    try {
      await this.settings.set('funds.symbols', codes);
    } finally {
      this.writingSettings--;
    }
    if (this.disposed) return;
    this.generation++;
    this.abort?.abort();
    this.readConfig();
    this.publish(true);
    if (!this.paused) void this.refresh(true);
  }
  async add(input?: unknown) {
    if (this.disposed || !this.enabled) return;
    if (typeof input !== 'string' && !Array.isArray(input)) return this.searchAndAdd();
    try {
      let codes;
      try {
        codes = fundCodes(input);
      } catch (error) {
        if (typeof input === 'string' && input.trim() && !/[,，;；]/.test(input)) return this.searchAndAdd(input);
        throw error;
      }
      await this.saveSymbols([...this.symbols, ...codes]);
    } catch (error) {
      return privateUI.showErrorMessage(error.message);
    }
  }
  searchAndAdd(initial = '') {
    const picker = vscode.window.createQuickPick<FundPick>();
    picker.title = '搜索并添加基金';
    picker.placeholder = '输入基金名称、拼音或六位代码；例如 沪深300 / 110020。完整代码可用逗号批量添加';
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    picker.ignoreFocusOut = true;
    let timer,
      request,
      generation = 0,
      closed = false,
      accepting = false;
    const update = (value) => {
      const current = ++generation;
      request?.abort();
      clearTimeout(timer);
      picker.busy = false;
      picker.items = [];
      picker.activeItems = [];
      if (!value.trim()) return;
      let direct;
      try {
        direct = fundCodes(value);
      } catch {
        /* Names and partial codes need lookup. */
      }
      if (direct?.length) {
        picker.items = [{ label: `添加 ${direct.join('、')}`, codes: direct, alwaysShow: true }];
        picker.activeItems = [picker.items[0]];
      }
      timer = setTimeout(async () => {
        if (closed || this.disposed || direct?.length > 1) return;
        const abort = (request = new AbortController());
        picker.busy = true;
        try {
          const rows = await this.provider.search(value.trim(), abort.signal);
          if (closed || this.disposed || abort.signal.aborted || current !== generation) return;
          const candidates = rows.map((row) => ({
            label: row.name,
            description: `${row.code} · ${row.type}${this.symbols.includes(row.code) ? ' · 已添加' : ''}`,
            detail: row.pinyin,
            codes: [row.code],
            alwaysShow: true
          }));
          picker.items = candidates.length
            ? candidates
            : direct?.length
              ? picker.items
              : [{ label: '未找到基金，请换一个名称或完整六位代码', alwaysShow: true }];
          picker.activeItems = picker.items[0]?.codes ? [picker.items[0]] : [];
        } catch (error) {
          if (!closed && !abort.signal.aborted && current === generation && !direct?.length)
            picker.items = [
              { label: '搜索失败，可重新输入或直接添加完整代码', detail: error.message, alwaysShow: true }
            ];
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
          if (!item?.codes || accepting) return;
          accepting = true;
          try {
            await this.saveSymbols([...this.symbols, ...item.codes]);
            picker.hide();
          } catch (error) {
            accepting = false;
            void privateUI.showErrorMessage(error.message);
          }
        }),
        picker.onDidHide(() => {
          closed = true;
          request?.abort();
          clearTimeout(timer);
          for (const listener of listeners) listener.dispose();
          picker.dispose();
          if (this.activePicker === picker) this.activePicker = null;
          resolve();
        })
      ];
      this.activePicker?.hide();
      this.activePicker = picker;
      picker.value = initial;
      picker.show();
      update(initial);
    });
  }
  async chooseCode(element, title) {
    const raw = typeof element === 'string' ? element : element?.code;
    if (raw !== undefined) {
      try {
        const code = fundCode(raw);
        return this.symbols.includes(code) ? code : undefined;
      } catch {
        return undefined;
      }
    }
    const selected = await privateUI.showQuickPick(
      this.symbols.map((code) => ({ label: this.quotes.get(code)?.name || code, description: code, code })),
      { title }
    );
    return selected?.code;
  }
  async remove(element) {
    const code = await this.chooseCode(element, '移出基金列表');
    if (code && !this.disposed) await this.saveSymbols(this.symbols.filter((item) => item !== code));
  }
  onHoldingChange?: (code: string, position: { shares: number; cost: number } | null) => Promise<void>;
  saveHolding(code, position) {
    if (this.onHoldingChange && !this.disposed && this.enabled && this.symbols.includes(code))
      return this.onHoldingChange(code, position === null ? null : holdingPosition(position));
    const next = position === null ? null : holdingPosition(position);
    const write = this.holdingWrite
      .catch(() => {})
      .then(async () => {
        if (this.disposed || !this.enabled || !this.symbols.includes(code)) return;
        await this.positionSync.reconcile();
        if (this.disposed || !this.enabled || !this.symbols.includes(code)) return;
        // 读取最新本机状态，保留其他窗口或同步刚写入的其他基金，避免旧内存覆盖它们。
        const holdings = this.readHoldings();
        if (next === null) delete holdings[code];
        else holdings[code] = next;
        // 持仓默认跟随 VS Code 扩展状态同步，不写入 settings.json 或行情请求。
        await this.context.globalState.update('fundHoldings', holdings);
        this.holdings = holdings;
        await this.positionSync.reconcile();
        this.holdings = this.readHoldings();
        this.publish();
      });
    this.holdingWrite = write;
    return write;
  }
  /** Apply all affected fund balances in one write, including hidden and removed funds. */
  applyLedgerHoldings(positions: Record<string, { shares: number; cost: number } | null>) {
    const write = this.holdingWrite
      .catch(() => {})
      .then(async () => {
        if (this.disposed) throw new Error('基金视图已关闭');
        await this.positionSync.reconcile();
        const holdings = this.readHoldings();
        for (const [code, position] of Object.entries(positions)) {
          if (position === null) delete holdings[code];
          else holdings[code] = holdingPosition(position);
        }
        await this.context.globalState.update('fundHoldings', holdings);
        await this.positionSync.reconcile();
        this.holdings = this.readHoldings();
        this.publish();
      });
    this.holdingWrite = write;
    return write;
  }
  private readHoldings() {
    return readPositions(this.context.globalState.get('fundHoldings', {}));
  }
  holdingWasCleared(code: string) {
    return this.positionSync.wasCleared(code);
  }
  async restoreSyncedHoldings(): Promise<void> {
    if (this.disposed) return;
    await this.holdingWrite.catch(() => {});
    if (this.disposed) return;
    await this.positionSync.reconcile();
    if (this.disposed) return;
    this.holdings = this.readHoldings();
    this.publish();
  }
  async editHolding(element) {
    const code = await this.chooseCode(element, '选择基金并设置持仓');
    if (!code || this.disposed || !this.enabled) return;
    if (!this.quotes.has(code)) await this.refresh();
    if (this.disposed || !this.symbols.includes(code)) return;
    const q = this.quotes.get(code);
    if (!q) return privateUI.showErrorMessage('请先成功获取该基金净值，再设置持仓');
    if (q.kind === 'money')
      return privateUI.showErrorMessage(
        '货币基金已显示万份收益和七日年化；累计持仓收益需要交易流水，本版不按净值估算货币基金盈亏。'
      );
    const current = this.holdings[code];
    const validate = (value, field) => {
      try {
        holdingPosition({ shares: 1, cost: 1, [field]: value });
        return undefined;
      } catch (error) {
        return error.message;
      }
    };
    const shares = await privateUI.showInputBox({
      title: `${q.name} · 持仓份额（1/2）`,
      prompt: '填写当前已确认的持仓份额；申购、赎回或分红再投资后需更新。清除持仓请用右键菜单。',
      value: current ? String(current.shares) : '',
      ignoreFocusOut: true,
      validateInput: (value) => validate(value, 'shares')
    });
    if (shares === undefined || this.disposed || !this.symbols.includes(code)) return;
    const cost = await privateUI.showInputBox({
      title: `${q.name} · 持仓总成本（2/2）`,
      prompt: '填写剩余持仓的总成本（含费用，非单位成本），币种应与基金净值一致；已收现金分红可自行从成本扣除。',
      value: current ? String(current.cost) : '',
      ignoreFocusOut: true,
      validateInput: (value) => validate(value, 'cost')
    });
    if (cost === undefined || this.disposed || !this.symbols.includes(code)) return;
    try {
      await this.saveHolding(code, { shares, cost });
    } catch (error) {
      return privateUI.showErrorMessage(error.message);
    }
  }
  async clearHolding(element) {
    const code = await this.chooseCode(element, '清除基金持仓（保留关注）');
    if (code && !this.disposed) {
      try {
        await this.saveHolding(code, null);
      } catch (error) {
        void privateUI.showErrorMessage(error.message || '基金持仓清除失败');
      }
    }
  }
  async open(element) {
    const code = await this.chooseCode(element, '查看基金详情');
    if (code && !this.disposed) return vscode.env.openExternal(vscode.Uri.parse(fundUrl(code)));
  }
  async togglePause() {
    this.paused = !this.paused;
    if (this.paused) this.abort?.abort();
    await this.context.globalState.update('fundsPaused', this.paused);
    this.publish();
    if (!this.paused) return this.refresh(true);
  }
  setHidden(hidden) {
    this.hidden = hidden;
    if (hidden) {
      this.generation++;
      this.abort?.abort();
      this.activePicker?.hide();
    }
    this.publish(true);
    if (!hidden && this.enabled && !this.paused)
      void (this.inflight || Promise.resolve()).then(() => {
        if (!this.disposed && !this.hidden && !this.paused) return this.refresh(true);
      });
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.abort?.abort();
    this.activePicker?.hide();
    for (const listener of this.listeners) listener.dispose();
    this.tree.dispose();
    this.emitter.dispose();
  }
}
export { FundsController };
