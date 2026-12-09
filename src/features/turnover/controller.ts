import * as vscode from 'vscode';
import * as privateUI from '../../core/ui/privacy';
import { MarketProvider } from './provider';
import { POLL_MS, session, turnoverSession, statusBarRefreshAllowed, isSnapshot, PHASE_LABELS } from './market';
import { view } from './view';
import { marketRisk } from './risk';
import { cachedTemperature, marketTemperature, temperatureView } from '../temperature/service';
import { TemperatureHistory } from '../temperature/history';
import { TemperatureChartController } from '../temperature/chart';
import { TurnoverAlerts } from './alerts';
import { marketBreadth, type TemperatureDisplayMode } from '../temperature/breadth';
import { stockColors } from '../watchlist/colors';
import { StockSettings } from '../watchlist/settings';

const LAST_TEMPERATURE_SNAPSHOT = 'temperatureLastValidSnapshot';

/** 管理成交额轮询、缓存与状态栏；入口只负责创建和销毁实例。 */
class TurnoverController {
  declare context: any;
  declare now: () => Date;
  declare disposed: boolean;
  declare lastAttempt: number;
  declare lastPhase: string;
  declare inflight: any;
  declare rendered: any;
  declare visible: boolean;
  declare state: {
    paused: boolean;
    cached: boolean;
    error: string;
    busy: boolean;
  };
  declare snapshot: any;
  declare temperatureSnapshot: any;
  declare temperatureSnapshotWrite: Promise<void>;
  declare output: vscode.OutputChannel;
  declare turnoverAlerts: TurnoverAlerts;
  declare item: vscode.StatusBarItem;
  declare temperatureItem: vscode.StatusBarItem;
  declare temperatureOutput: vscode.OutputChannel;
  declare temperatureHistory: TemperatureHistory;
  declare temperatureChart: TemperatureChartController;
  declare provider: any;
  private stockSettings: StockSettings;
  declare config: {
    enabled: boolean;
    comparisonMode: string;
    showDifferenceAmount: boolean;
    colorMode: string;
    turnoverAlerts: {
      enabled: boolean;
      percent: number;
      colorize: boolean;
    };
    additionalClosedDates: never[];
    temperature: {
      enabled: boolean;
      colorize: boolean;
      statusBarMode: TemperatureDisplayMode;
    };
    risk: {
      enabled: boolean;
      volumePercent: number;
      dropPercent: number;
    };
  };
  declare requestController: AbortController | null;
  declare listeners: vscode.Disposable[];
  declare timer: NodeJS.Timeout | undefined;
  declare temperatureVisible: boolean | undefined;
  declare temperatureResult:
    | {
        score: null;
        label: any;
        reason: any;
      }
    | {
        score: number;
        label: string;
        components: {
          breadth: number;
          momentum: number;
          turnover: number;
        };
        counts: {
          [k: string]: any;
        };
        total: any;
        averagePercent: number;
        volumePercent: any;
        markets: any[];
        comparisonTime: any;
        date: any;
        phase: any;
        reason: string;
      }
    | undefined;
  declare temperatureRendered:
    | {
        text: string;
        markdown: string;
        detail: string;
        color: string | undefined;
        accessibility: string;
      }
    | undefined;
  declare hidden: any;
  declare riskSource: any;

  constructor(context, provider?: MarketProvider, now = () => new Date()) {
    this.context = context;
    this.stockSettings = new StockSettings(context);
    this.now = now;
    this.disposed = false;
    this.lastAttempt = -Infinity;
    this.lastPhase = '';
    this.inflight = null;
    this.rendered = null;
    this.visible = false;
    this.state = { paused: Boolean(context.globalState.get('paused', false)), cached: false, error: '', busy: false };
    const cached = context.globalState.get('snapshot');
    this.snapshot = isSnapshot(cached) ? cached : null;
    const temperatureSnapshot = context.globalState.get(LAST_TEMPERATURE_SNAPSHOT);
    this.temperatureSnapshot = isSnapshot(temperatureSnapshot) ? temperatureSnapshot : null;
    this.temperatureSnapshotWrite = Promise.resolve();
    this.state.cached = Boolean(this.snapshot);
    this.output = vscode.window.createOutputChannel('A股成交额');
    this.turnoverAlerts = new TurnoverAlerts(
      context.globalState,
      (text) => vscode.window.showWarningMessage(text),
      (message) => this.log(message)
    );
    this.item = vscode.window.createStatusBarItem('aShareTurnover', vscode.StatusBarAlignment.Right, 100);
    this.item.name = '沪深 A 股成交额';
    this.item.command = 'welove42.aShareTurnover.showMenu';
    this.temperatureItem = vscode.window.createStatusBarItem(
      'aShareTurnover.temperature',
      vscode.StatusBarAlignment.Right,
      99
    );
    this.temperatureItem.name = '沪深A股市场温度 / 涨跌家数';
    this.temperatureItem.command = 'welove42.aShareTurnover.showTemperature';
    this.temperatureOutput = vscode.window.createOutputChannel('A股市场温度');
    this.temperatureHistory = new TemperatureHistory(context.globalState, session(this.now()).date, (message) =>
      this.log(message)
    );
    this.temperatureChart = new TemperatureChartController(
      context,
      () => this.temperatureChartData(),
      async (mode) => {
        if (this.disposed || this.hidden) return;
        await vscode.workspace
          .getConfiguration('aShareTurnover')
          .update('temperature.statusBarMode', mode, vscode.ConfigurationTarget.Global);
      }
    );
    this.provider = provider || new MarketProvider({ log: (message) => this.log(message), now });
    this.config = this.readConfig();
    this.requestController = null;
    this.listeners = [
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('aShareTurnover')) return;
        const wasEnabled = this.config.enabled;
        this.config = this.readConfig();
        if (!this.config.enabled) this.requestController?.abort();
        this.render();
        if (!wasEnabled && this.config.enabled && !this.state.paused) {
          // A quick disable/enable may still have an aborted request settling.
          // Wait for it before resuming scheduled requests.
          void (this.inflight || Promise.resolve()).then(() => {
            if (!this.disposed && this.config.enabled && !this.state.paused) return this.refresh();
          });
        }
      })
    ];
  }

  readConfig(): TurnoverController['config'] {
    const config = vscode.workspace.getConfiguration('aShareTurnover');
    return {
      enabled: config.get('enabled', true),
      comparisonMode: config.get('comparisonMode', 'sameTime'),
      showDifferenceAmount: config.get('showDifferenceAmount', true),
      colorMode: config.get('colorMode', 'neutral'),
      turnoverAlerts: {
        enabled: config.get('turnoverAlerts.enabled', true),
        percent: config.get('turnoverAlerts.percent', 20),
        colorize: config.get('turnoverAlerts.colorize', true)
      },
      additionalClosedDates: config.get('additionalClosedDates', []),
      temperature: {
        enabled: config.get('temperature.enabled', true),
        colorize: config.get('temperature.colorize', true),
        statusBarMode:
          config.get<string>('temperature.statusBarMode', 'temperature') === 'breadth' ? 'breadth' : 'temperature'
      },
      risk: {
        enabled: config.get('risk.enabled', true),
        volumePercent: config.get('risk.volumePercent', 30),
        dropPercent: config.get('risk.dropPercent', 1.5)
      }
    };
  }

  log(message) {
    if (!this.disposed) this.output.appendLine(`[${this.now().toISOString()}] ${message}`);
  }

  start() {
    const clock = turnoverSession(this.now(), this.config.additionalClosedDates);
    this.lastPhase = clock.phase;
    this.render();
    // This timer checks the local clock only. Network requests remain 10s apart.
    this.timer = setInterval(() => void this.tick(), 1000);
    if (this.config.enabled && !this.state.paused) void this.refresh();
  }

  /** 当日开盘撮合结果只自动获取一次；重载时也可复用已经保存的有效快照。 */
  private hasOpeningSnapshot(clock = turnoverSession(this.now(), this.config.additionalClosedDates)) {
    if (clock.phase !== 'opening' || !isSnapshot(this.snapshot) || this.snapshot.date !== clock.date) return false;
    const fetched = Date.parse(this.snapshot.fetchedAt);
    return (
      fetched >= Date.parse(`${clock.date}T09:25:00+08:00`) &&
      fetched <= this.now().getTime() &&
      this.snapshot.markets.every(
        (market) =>
          market.timestamp.slice(0, 8) === clock.date.replaceAll('-', '') &&
          market.timestamp.slice(8, 12) >= '0925' &&
          market.timestamp.slice(8, 12) < '0930'
      )
    );
  }

  tick() {
    if (this.disposed || this.hidden) return;
    const clock = turnoverSession(this.now(), this.config.additionalClosedDates);
    const lunchBoundary = this.lastPhase === 'trading' && clock.phase === 'lunch' && clock.minute === 690;
    const openingBoundary =
      (clock.phase === 'opening' && this.lastPhase !== 'opening') ||
      (clock.phase === 'trading' && this.lastPhase === 'opening');
    this.lastPhase = clock.phase;
    // Re-render locally so data staleness is visible even during a failed request.
    this.render();
    if (!this.config.enabled || this.state.paused || this.inflight) return;
    if (this.hasOpeningSnapshot(clock)) return;
    const elapsed = this.now().getTime() - this.lastAttempt;
    if (lunchBoundary || (statusBarRefreshAllowed(clock, this.lastAttempt) && (openingBoundary || elapsed >= POLL_MS)))
      return this.refresh(false, lunchBoundary);
  }

  refresh(manual = false, lunchBoundary = false) {
    if (this.disposed || this.hidden || !this.config.enabled) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const clock = turnoverSession(this.now(), this.config.additionalClosedDates);
    if (!manual && (this.state.paused || (!lunchBoundary && !statusBarRefreshAllowed(clock, this.lastAttempt))))
      return Promise.resolve();
    if (!manual && this.hasOpeningSnapshot(clock)) {
      if (this.state.cached) {
        this.state.cached = false;
        this.render();
      }
      return Promise.resolve();
    }
    this.lastAttempt = this.now().getTime();
    this.requestController = new AbortController();
    this.state.busy = true;
    this.render();
    this.inflight = this.fetchAndRender(this.requestController.signal, manual).finally(() => {
      this.inflight = null;
      this.requestController = null;
      this.state.busy = false;
      if (!this.disposed) this.render();
    });
    return this.inflight;
  }

  async fetchAndRender(signal, manual) {
    try {
      const snapshot = await this.provider.load(signal, manual);
      if (this.disposed || signal.aborted) return;
      if (!isSnapshot(snapshot)) throw new Error('行情快照校验失败');
      const clock = session(this.now(), this.config.additionalClosedDates);
      if (snapshot.date > clock.date) throw new Error('行情日期晚于北京时间，请核对系统时间');
      this.snapshot = snapshot;
      this.state.error = '';
      this.state.cached = false;
      this.temperatureHistory.rollover(clock.date);
      if (this.config.temperature.enabled) {
        const result = marketTemperature(snapshot, this.state, clock, this.now(), this.config.additionalClosedDates);
        this.temperatureHistory.record(result, snapshot.fetchedAt);
        if (result.score !== null) this.rememberTemperatureSnapshot(snapshot);
        await this.temperatureHistory.flush();
      }
      await this.context.globalState
        .update('snapshot', snapshot)
        .catch((error) => this.log(`缓存保存失败：${error.message}`));
      if (!this.disposed && !this.hidden && !signal.aborted) {
        const now = this.now();
        this.turnoverAlerts.check(
          snapshot,
          this.state,
          this.config,
          session(now, this.config.additionalClosedDates),
          now
        );
      }
    } catch (error) {
      if (this.disposed || signal.aborted) return;
      this.state.error = error.message || '网络连接失败';
      this.log(this.state.error);
    }
  }

  render() {
    if (this.disposed) return;
    const now = this.now(),
      clock = session(now, this.config.additionalClosedDates);
    this.temperatureHistory.rollover(clock.date);
    if (!this.config.enabled || this.hidden) {
      if (this.visible) {
        this.item.hide();
        this.visible = false;
      }
      if (this.temperatureVisible) {
        this.temperatureItem.hide();
        this.temperatureVisible = false;
      }
      this.temperatureChart.update();
      return;
    }
    // 读取自选设置及其本机回退值；每次本地渲染均更新配色，不需要重新请求行情。
    const palette = stockColors((key, fallback) => this.stockSettings.get(key, fallback));
    const result = view(this.snapshot, this.state, { ...this.config, stockColors: palette }, clock, now);
    const risk = marketRisk(this.snapshot, this.state, this.riskSource?.(), clock, now, this.config.risk);
    if (risk) {
      result.text += ` | $(warning) ${risk.label}`;
      result.markdown += `\n\n**风险提示：${risk.label}**。沪深A股成交额较昨同刻 ${risk.volume >= 0 ? '+' : ''}${risk.volume.toFixed(2)}%，上证指数 ${risk.change.toFixed(2)}%；比较时间 ${risk.comparisonTime}，触发阈值为成交额变化至少 ${risk.volumeLimit}% 且指数跌幅至少 ${risk.dropLimit}%。`;
      result.accessibility += ` 风险提示：${risk.label}。`;
    }
    const markdown = result.markdown.replace(/[<>]/g, '');
    const previous = this.rendered;
    // Avoid invalidating the status bar/hover during unchanged clock checks.
    if (!previous || result.text !== previous.text) this.item.text = result.text;
    if (!previous || markdown !== previous.markdown) {
      // All tooltip text is generated locally; disable executable links and HTML.
      const tooltip = new vscode.MarkdownString(markdown);
      tooltip.isTrusted = false;
      tooltip.supportHtml = false;
      this.item.tooltip = tooltip;
    }
    if (!previous || result.color !== previous.color) {
      this.item.color = result.color?.startsWith('#')
        ? result.color
        : result.color
          ? new vscode.ThemeColor(result.color)
          : undefined;
    }
    if (!previous || result.accessibility !== previous.accessibility) {
      this.item.accessibilityInformation = { label: result.accessibility };
    }
    this.rendered = { ...result, markdown };
    if (!this.visible) {
      this.item.show();
      this.visible = true;
    }
    this.renderTemperature(clock, now);
    this.temperatureChart.update();
  }

  renderTemperature(clock, now) {
    if (!this.config.temperature.enabled) {
      if (this.temperatureVisible) {
        this.temperatureItem.hide();
        this.temperatureVisible = false;
      }
      return;
    }
    this.temperatureResult = marketTemperature(
      this.snapshot,
      this.state,
      clock,
      now,
      this.config.additionalClosedDates
    );
    // Keep temperatureResult live-only: AI and alerts must not mistake restored data for a fresh reading.
    const display =
      this.config.temperature.statusBarMode === 'temperature'
        ? this.temperatureDisplay(this.temperatureResult, now)
        : this.temperatureResult;
    const breadth = marketBreadth(this.snapshot, this.state, clock, now, this.config.additionalClosedDates);
    const result = temperatureView(display, {
        ...this.config.temperature,
        breadth
      }),
      previous = this.temperatureRendered;
    if (display.cached && !display.closedSnapshot && this.temperatureResult.reason) {
      const message = `当前温度未更新：${this.temperatureResult.reason}`;
      result.markdown += `\n\n${message}`;
      result.detail += `\n\n${message}`;
      result.accessibility += ` ${message}`;
    }
    if ((display.closedSnapshot || breadth.closedSnapshot) && this.state.error) {
      const message = `最近一次请求失败：${this.state.error}。`;
      result.markdown += `\n\n${message}`;
      result.detail += `\n\n${message}`;
      result.accessibility += ` ${message}`;
    }
    if (!previous || previous.text !== result.text) this.temperatureItem.text = result.text;
    if (!previous || previous.markdown !== result.markdown) {
      const tooltip = new vscode.MarkdownString(result.markdown);
      tooltip.isTrusted = false;
      tooltip.supportHtml = false;
      this.temperatureItem.tooltip = tooltip;
    }
    if (!previous || previous.color !== result.color)
      this.temperatureItem.color = result.color ? new vscode.ThemeColor(result.color) : undefined;
    if (!previous || previous.accessibility !== result.accessibility)
      this.temperatureItem.accessibilityInformation = { label: result.accessibility };
    this.temperatureRendered = result;
    if (!this.temperatureVisible) {
      this.temperatureItem.show();
      this.temperatureVisible = true;
    }
  }

  /** Restore a verifiable reading for display without changing the real-time result. */
  temperatureDisplay(result, now) {
    if (result.score !== null || this.state.paused) return result;
    return (
      cachedTemperature(
        this.snapshot,
        this.temperatureHistory.data(),
        now,
        this.config.additionalClosedDates,
        this.temperatureSnapshot
      ) || result
    );
  }

  /** Preserve the latest valid sample independently from the turnover snapshot and minute chart. */
  rememberTemperatureSnapshot(snapshot) {
    const previousTime = Date.parse(this.temperatureSnapshot?.fetchedAt);
    if (
      this.temperatureSnapshot?.date === snapshot.date &&
      Number.isFinite(previousTime) &&
      previousTime > Date.parse(snapshot.fetchedAt)
    ) {
      // Validate a saved candidate at its sampling time, so slight quote-clock
      // skew and a backwards local clock cannot overwrite a newer valid sample.
      const captured = new Date(previousTime);
      const previous = marketTemperature(
        this.temperatureSnapshot,
        { paused: false, cached: false, error: '' },
        session(captured, this.config.additionalClosedDates),
        captured,
        this.config.additionalClosedDates
      );
      if (previous.score !== null) return;
    }
    this.temperatureSnapshot = snapshot;
    // Do not delay quotes if storage is slow or fails; serialize writes to preserve sampling order.
    this.temperatureSnapshotWrite = this.temperatureSnapshotWrite
      .then(() => this.context.globalState.update(LAST_TEMPERATURE_SNAPSHOT, snapshot))
      .catch((error) => this.log(`温度缓存保存失败：${error?.message || String(error)}`));
  }

  temperatureChartData() {
    const now = this.now(),
      clock = session(now, this.config.additionalClosedDates);
    const live =
      !this.config.enabled || !this.config.temperature.enabled
        ? { score: null, label: '已停用', reason: '温度或成交额模块已停用，当前曲线保留已采集记录。' }
        : marketTemperature(this.snapshot, this.state, clock, now, this.config.additionalClosedDates);
    const result = this.config.enabled && this.config.temperature.enabled ? this.temperatureDisplay(live, now) : live;
    const reason = result.cached
      ? `缓存：${result.cacheDate || result.date} ${result.cacheTime}（北京时间）。${
          result.closedSnapshot
            ? this.state.error
              ? `最近一次请求失败：${this.state.error}。`
              : ''
            : result.reason || live.reason || ''
        }`
      : result.reason;
    return {
      ...this.temperatureHistory.data(),
      current: { score: result.score, label: result.label, reason },
      breadth: marketBreadth(this.snapshot, this.state, clock, now, this.config.additionalClosedDates),
      statusBarMode: this.config.temperature.statusBarMode,
      phase: PHASE_LABELS[clock.phase]
    };
  }

  showTemperature() {
    if (this.disposed || this.hidden) return;
    this.temperatureHistory.rollover(session(this.now(), this.config.additionalClosedDates).date);
    this.temperatureChart.open();
  }

  showTemperatureDetails() {
    const now = this.now(),
      clock = session(now, this.config.additionalClosedDates);
    const live = marketTemperature(this.snapshot, this.state, clock, now, this.config.additionalClosedDates);
    const result = this.temperatureDisplay(live, now);
    const details = temperatureView(result, {
      ...this.config.temperature,
      breadth: marketBreadth(this.snapshot, this.state, clock, now, this.config.additionalClosedDates)
    }).detail;
    this.temperatureOutput.clear();
    this.temperatureOutput.appendLine(
      result.cached && result.closedSnapshot && this.state.error
        ? `${details}\n\n最近一次请求失败：${this.state.error}。`
        : result.cached && !result.closedSnapshot && live.reason
          ? `${details}\n\n当前温度未更新：${live.reason}`
          : details
    );
    this.temperatureOutput.show();
  }

  async togglePause() {
    this.state.paused = !this.state.paused;
    if (this.state.paused) this.requestController?.abort();
    await this.context.globalState.update('paused', this.state.paused);
    this.render();
    if (!this.state.paused) {
      if (this.inflight) await this.inflight;
      return this.refresh();
    }
  }

  async switchComparison() {
    const selected = await privateUI.showQuickPick(
      [
        { label: '昨日同刻', description: '相同分钟的累计成交额（默认）', mode: 'sameTime' },
        { label: '昨日全天', description: '当前累计额对比上个交易日全天', mode: 'previousDay' }
      ],
      { title: '选择缩量 / 放量的比较口径', placeHolder: '昨日均指上一交易日' }
    );
    if (selected)
      await vscode.workspace
        .getConfiguration('aShareTurnover')
        .update('comparisonMode', selected.mode, vscode.ConfigurationTarget.Global);
  }

  async showMenu() {
    const selected = await privateUI.showQuickPick(
      [
        { label: '$(refresh) 立即刷新', command: 'welove42.aShareTurnover.refresh' },
        { label: '$(arrow-swap) 切换比较口径', command: 'welove42.aShareTurnover.switchComparison' },
        { label: '$(dashboard) 市场温度走势图', command: 'welove42.aShareTurnover.showTemperature' },
        { label: '$(sparkle) AI 分析大盘', command: 'welove42.aShareTurnover.ai.market' },
        {
          label: this.state.paused ? '$(play) 恢复自动刷新' : '$(debug-pause) 暂停自动刷新',
          command: 'welove42.aShareTurnover.togglePause'
        },
        { label: '$(settings-gear) 插件设置', command: 'welove42.aShareTurnover.settings.open' },
        { label: '$(output) 查看请求日志', command: 'welove42.aShareTurnover.showLog' }
      ],
      { title: '沪深 A 股成交额', placeHolder: this.item.accessibilityInformation?.label }
    );
    if (!selected) return;
    return vscode.commands.executeCommand(selected.command);
  }

  setHidden(hidden) {
    this.hidden = hidden;
    if (hidden) {
      this.requestController?.abort();
      this.temperatureChart.state?.panel.dispose();
      this.output.hide();
      this.temperatureOutput.hide();
    }
    this.render();
    if (!hidden && !this.state.paused && this.config.enabled) {
      void (this.inflight || Promise.resolve()).then(() => {
        if (!this.disposed && !this.hidden && !this.state.paused && this.config.enabled) return this.refresh();
      });
    }
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.requestController?.abort();
    for (const listener of this.listeners) listener.dispose();
    this.item.dispose();
    this.temperatureItem.dispose();
    this.temperatureOutput.dispose();
    this.temperatureChart.dispose();
    this.output.dispose();
  }
}
export { TurnoverController };
