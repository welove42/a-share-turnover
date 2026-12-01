/** 右侧分析面板的会话状态机。会话切换时递增代次，迟到的网络响应不能覆盖新会话。 */
import { html } from './view';
import type { AnalysisTargetOption } from '../../shared/types';
import type { AttributionGroup, AttributionSnapshot, AttributionStock } from '../../shared/market-attribution';
import type { AnalysisDependencies } from './dependencies';
import type {
  AiConfiguration,
  AnalysisSnapshot,
  ChatMessage,
  AnalysisMessage,
  AiConversation,
  AiDiagnostic,
  RequestPhase
} from './types';
import * as vscode from 'vscode';
import { randomBytes, randomUUID } from 'node:crypto';
import * as privateUI from '../../core/ui/privacy';
import { endpoint, modelName, secretId, complete, completeTurn, diagnosticText } from './client';
import { AnalysisContext, SYSTEM } from './context';
import { AiHistoryStore } from './history';
import { listModels } from './models';
import { conversationContext, snapshotText, estimateTokens } from './agent-context';
import { AnalysisAgent, type TurnRequest } from './agent';
import { AgentData, applyEvidence, explanationOnly, type QueryData } from './agent-data';
import { summarizeConversation, rollConversation, type ConversationMemory } from './conversation-memory';
import { ProfileStore } from './profile';
import type { InterestStore } from './interests';
const VIEW = 'welove42.aShareTurnover.aiAnalysis';
const PHASES = {
  querying: '正在补查行情与相关数据…',
  connecting: '正在连接 AI 服务…',
  waiting: '等待模型回复…',
  reasoning: '模型正在思考，尚未返回正文…',
  answering: '正在接收分析…'
};
function readConfig(): AiConfiguration {
  const config = vscode.workspace.getConfiguration('aShareTurnover');
  // Ignore workspace overrides: a repository must never redirect a stored key.
  const read = (key: string): string =>
    config.inspect
      ? (config.inspect<string>(key)?.globalValue ?? config.inspect<string>(key)?.defaultValue ?? '')
      : config.get(key, '');
  return { url: read('ai.baseUrl'), model: read('ai.model') };
}

interface AttributionTurn {
  question: string;
  snapshot: AnalysisSnapshot;
}

const attributionTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});
const attributionIndices: readonly string[] = ['sh000001', 'sh000300', 'sz399001', 'sz399006'];

function attributionTurn(data: AttributionSnapshot): AttributionTurn | undefined {
  const validTime = (value: unknown): value is number =>
    typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime());
  const date = (value: string | null) => {
    const match = typeof value === 'string' && /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
    if (!match) return;
    const normalized = `${match[1]}-${match[2]}-${match[3]}`;
    const timestamp = Date.parse(normalized + 'T00:00:00Z');
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === normalized
      ? normalized
      : undefined;
  };
  const label = (value: unknown, limit = 80) =>
    typeof value === 'string'
      ? value
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .trim()
          .slice(0, limit)
      : '';
  const weight = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100.1;
  if (!data || !attributionIndices.includes(data.index)) return;
  const periodNames = { day: '当日', '5m': '近5分钟', '30m': '近30分钟' };
  if (!Object.hasOwn(periodNames, data.period) || data.availablePeriods?.[data.period] !== true) return;
  const tradeDate = date(data.tradeDate);
  const weightDate = date(data.weightDate);
  if (
    !validTime(data.asOf) ||
    !tradeDate ||
    tradeDate !== attributionTime.format(data.asOf).slice(0, 10) ||
    (data.period !== 'day' &&
      (!validTime(data.fromTime) ||
        data.fromTime >= data.asOf ||
        attributionTime.format(data.fromTime).slice(0, 10) !== tradeDate)) ||
    (data.weightDate !== null && (!weightDate || weightDate > tradeDate)) ||
    !label(data.indexName) ||
    !label(data.weightSource) ||
    !label(data.quoteSource) ||
    typeof data.estimated !== 'boolean' ||
    !Number.isFinite(data.indexPrice) ||
    data.indexPrice <= 0 ||
    ![data.indexPoints, data.indexPercent, data.calculatedPoints, data.residualPoints].every(Number.isFinite) ||
    !Number.isInteger(data.coverageCount) ||
    data.coverageCount < 1 ||
    !Number.isInteger(data.totalCount) ||
    data.totalCount < data.coverageCount ||
    (data.coverageWeightPercent !== null && !weight(data.coverageWeightPercent)) ||
    !Array.isArray(data.groups)
  )
    return;
  const validGroup = (group: AttributionGroup) =>
    group &&
    label(group.name) &&
    Number.isFinite(group.points) &&
    weight(group.weightPercent) &&
    Number.isInteger(group.count) &&
    group.count > 0 &&
    Array.isArray(group.stocks);
  const validStock = (stock: AttributionStock) =>
    stock &&
    /^(sh|sz|bj)\d{6}$/.test(stock.symbol) &&
    label(stock.name) &&
    weight(stock.weightPercent) &&
    Number.isFinite(stock.changePercent) &&
    Number.isFinite(stock.points);
  const groups = data.groups.filter(validGroup).sort((a, b) => b.points - a.points);
  if (!groups.length) return;
  const describe = (group: AttributionGroup) => {
    const stocks = group.stocks
      .filter(validStock)
      .sort((a, b) => Math.abs(b.points) - Math.abs(a.points))
      .slice(0, 2);
    const samples = stocks.map(
      (s) =>
        `${label(s.name, 24)}(${s.symbol}) 权重${s.weightPercent.toFixed(3)}% 区间涨跌${s.changePercent.toFixed(2)}% 贡献${s.points.toFixed(2)}点`
    );
    return (
      `${label(group.name, 36)} ${group.points.toFixed(2)}点，权重${group.weightPercent.toFixed(2)}%，${group.count}只` +
      (samples.length ? `；主要成分：${samples.join('、')}` : '')
    );
  };
  const positive = groups.filter((g) => g.points > 0).slice(0, 3);
  const negative = groups
    .filter((g) => g.points < 0)
    .reverse()
    .slice(0, 3);
  const time = attributionTime.format(data.asOf);
  const interval = data.period !== 'day' ? `${attributionTime.format(data.fromTime!)} 至 ${time}` : time;
  const notes = label(data.note, 350);
  const freshnessWarning = label(data.freshnessWarning, 300);
  const attributionTimeNote = `${label(data.indexName)}${periodNames[data.period]}的行业贡献计算截至北京时间 ${time}。追问刷新指数或个股报价时，行业贡献仍沿用这个时点的计算结果。需要最新归因时，请回到「大盘归因」刷新并再次点击「AI 解读」。`;
  return {
    question: [
      `请解读${label(data.indexName)}（${data.index}）${periodNames[data.period]}的行业点数贡献，说明主要拉动、拖累及关键成分。以本次快照为准，明确估算误差与覆盖缺口，勿将历史行情称为实时行情。`,
      `交易日 ${tradeDate}；行情时间（北京）${interval}；行情来源 ${label(data.quoteSource)}。`,
      `指数 ${data.indexPrice.toFixed(2)} 点；区间变动 ${data.indexPoints.toFixed(2)} 点（${data.indexPercent.toFixed(2)}%）。`,
      `权重日期 ${weightDate || '未披露'}；权重来源 ${label(data.weightSource)}；贡献口径 ${data.estimated ? '估算' : '页面标记为非估算'}。`,
      `覆盖 ${data.coverageCount}/${data.totalCount} 只；覆盖权重 ${data.coverageWeightPercent === null ? '未知' : data.coverageWeightPercent.toFixed(2) + '%'}；已归因 ${data.calculatedPoints.toFixed(2)} 点；未归因差额 ${data.residualPoints.toFixed(2)} 点。`,
      attributionTimeNote,
      '正贡献行业：' + (positive.map(describe).join('\n') || '已覆盖行业中无正贡献'),
      '负贡献行业：' + (negative.map(describe).join('\n') || '已覆盖行业中无负贡献'),
      ...(notes ? ['数据说明：' + notes] : [])
    ].join('\n'),
    snapshot: {
      target: data.index,
      capturedAt: new Date(data.asOf).toISOString(),
      timeZone: 'Asia/Shanghai',
      notes: freshnessWarning ? [attributionTimeNote, freshnessWarning] : [attributionTimeNote]
    }
  };
}
class AiAnalysisController {
  private agent = new AnalysisAgent();
  private agentData: QueryData;
  private requestTurn: TurnRequest;
  private memory?: ConversationMemory;
  private memoryRetryAt = 0;
  private interests?: InterestStore;
  private profile: ProfileStore;
  private profileVisible = false;
  private profileStatus = '';
  declare collect: (target: string, signal?: AbortSignal) => Promise<AnalysisSnapshot>;
  declare messages: AnalysisMessage[];
  declare history: ChatMessage[];
  declare interruptedHistory: ChatMessage[] | null;
  declare status: string;
  declare generation: number;
  declare busy: boolean;
  declare configured: boolean;
  declare archive: AiHistoryStore;
  declare draft: string;
  declare sessionRevision: number;
  declare hidden: boolean;
  declare suspendedSession: AiConversation | null | undefined;
  declare registration: vscode.Disposable;
  declare listener: vscode.Disposable;
  declare ready: Promise<void>;
  declare configRevision: number | undefined;
  declare keyConfigured: boolean | undefined;
  declare keyEndpoint: string | undefined;
  declare view: vscode.WebviewView | null | undefined;
  declare token: string | undefined;
  declare historyVisible: boolean | undefined;
  declare saveTimer: NodeJS.Timeout | null | undefined;
  declare saveWarning: string | undefined;
  declare snapshot: AnalysisSnapshot | null;
  declare sessionId: string | null;
  declare createdAt: number | null;
  declare target: string | undefined;
  declare selectionIntent: number | undefined;
  private targetPickerRequest = 0;
  declare historyItems:
    | any[]
    | {
        id: any;
        name: any;
        createdAt: any;
        preview: any;
      }[]
    | undefined;
  declare lastDiagnostic: AiDiagnostic | undefined;
  declare openIntent: number | undefined;
  declare pendingTurn: { prior: ChatMessage[]; user: ChatMessage; answer: AnalysisMessage } | null;
  declare abort: AbortController | null | undefined;
  declare publishTimer: ReturnType<typeof setTimeout> | null;
  declare progressTimer: NodeJS.Timeout | null | undefined;
  declare pendingAnswer: AnalysisMessage | null | undefined;
  declare lastRequestId: symbol | undefined;
  declare disposed: boolean | undefined;
  declare config: () => AiConfiguration;
  declare context: vscode.ExtensionContext;
  declare openSettings: () => void;
  declare output: vscode.OutputChannel | undefined;
  declare stocks: AnalysisDependencies['stocks'];
  declare request: typeof complete;
  declare requestModels: typeof listModels;

  constructor(
    context: vscode.ExtensionContext,
    {
      stocks,
      interests,
      market,
      globals,
      commodities,
      news,
      collect,
      request = complete,
      requestTurn,
      agentData,
      requestModels = listModels,
      config = readConfig,
      openSettings = () => {}
    }: AnalysisDependencies = {}
  ) {
    Object.assign(this, { context, stocks, request, requestModels, config, openSettings });
    this.interests = interests;
    this.profile = new ProfileStore(context.globalState);
    const source = collect ? null : new AnalysisContext({ stocks, market, globals, commodities, news });
    this.collect = collect || ((target, signal) => source!.collect(target, signal));
    this.agentData =
      agentData ||
      (source
        ? new AgentData(source)
        : {
            prepare: (target, previous, question, signal) =>
              question && previous && explanationOnly(question)
                ? Promise.resolve(previous)
                : this.collect(target, signal),
            execute: async () => ({ missing: true, reason: '该数据适配器未提供补查工具' })
          });
    this.requestTurn =
      requestTurn ||
      (request === complete
        ? completeTurn
        : async (options) => ({
            content: await request({
              ...options,
              messages: options.messages.filter((m) => m.role !== 'tool') as ChatMessage[]
            }),
            calls: []
          }));
    this.messages = [];
    this.history = [];
    this.interruptedHistory = null;
    this.status = '';
    this.generation = 0;
    this.busy = false;
    this.configured = false;
    this.archive = new AiHistoryStore(context.globalState);
    this.draft = '';
    this.sessionRevision = 0;
    this.hidden = Boolean(context.globalState.get('bossKeyHidden', false));
    const saved = this.archive.read();
    const activeSession = saved.sessions.find((s) => s.id === saved.activeId);
    if (this.hidden) this.suspendedSession = activeSession;
    else if (activeSession) this.restoreSession(activeSession);
    this.registration = vscode.window.registerWebviewViewProvider(VIEW, this);
    this.listener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('aShareTurnover.ai')) return;
      this.stop();
      this.resetCurrent();
      this.status = '配置已更新，点击开始分析。';
      void this.updateConfiguration();
    });
    this.ready = this.updateConfiguration();
  }
  async updateConfiguration() {
    const revision = (this.configRevision || 0) + 1;
    this.configRevision = revision;
    let configured = false,
      keyConfigured = false,
      keyEndpoint = '';
    try {
      const c = this.config();
      keyEndpoint = endpoint(c.url);
      keyConfigured = Boolean(await this.context.secrets.get(secretId(c.url)));
      modelName(c.model);
      configured = keyConfigured;
    } catch {
      /* Empty setup. */
    }
    if (revision !== this.configRevision || this.disposed) return;
    this.configured = configured;
    this.keyConfigured = keyConfigured;
    this.keyEndpoint = keyEndpoint;
    this.publish();
  }
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.token = randomBytes(24).toString('hex');
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'media'),
        vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webviews')
      ]
    };
    view.webview.html = this.hidden ? '' : html(view.webview, this.context, this.token!);
    const token = this.token;
    view.webview.onDidReceiveMessage((message) => {
      if (this.hidden || this.disposed || this.view !== view || message?.token !== token) return;
      if (message.type === 'profile') {
        this.profileVisible = !this.profileVisible;
        this.profileStatus = '';
        this.publish();
        return;
      }
      if (['profileSave', 'profileClear', 'holdingSave', 'holdingClear'].includes(message.type)) {
        if (this.busy) return;
        void (async () => {
          try {
            if (message.type === 'profileClear') await this.profile.clear();
            else if (message.type === 'holdingSave') {
              if (message.symbol !== this.target) throw new Error('分析对象已变化，请重新打开持仓记录');
              await this.profile.editHolding(message.value, this.target!);
            } else if (message.type === 'holdingClear') {
              if (message.symbol !== this.target) throw new Error('分析对象已变化，请重新打开持仓记录');
              await this.profile.clearHolding(this.target!);
            } else await this.profile.edit(message.value);
            this.status =
              message.type === 'profileClear'
                ? '已清空全局画像，个股持仓独立保留'
                : message.type.startsWith('holding')
                  ? '本股持仓已更新，不影响全局画像'
                  : '全局画像已保存，所有个股分析共用';
          } catch (e) {
            this.status = e.message;
          }
          this.profileStatus = this.status;
          this.publish();
        })();
        return;
      }
      if (message.type === 'ready') this.publish();
      else if (message.type === 'settings') this.openSettings();
      else if (message.type === 'refreshTargets') this.publish();
      else if (message.type === 'selectTarget') {
        // Validate against host-owned choices; a Webview message cannot analyze an arbitrary code.
        if (typeof message.symbol === 'string' && this.targetOptions().some((item) => item.symbol === message.symbol))
          void this.selectTarget(message.symbol);
      } else if (message.type === 'analyze') void this.analyze();
      else if (message.type === 'stop') this.stop();
      else if (message.type === 'clear') this.clear();
      else if (message.type === 'history') void this.showHistory();
      else if (message.type === 'historyClose') {
        this.historyVisible = false;
        this.publish();
      } else if (message.type === 'historyRestore' && typeof message.id === 'string') void this.openHistory(message.id);
      else if (message.type === 'historyDelete' && typeof message.id === 'string') void this.deleteHistory(message.id);
      else if (message.type === 'diagnostics') this.showDiagnostics();
      else if (
        message.type === 'draft' &&
        message.sessionRevision === this.sessionRevision &&
        typeof message.text === 'string'
      ) {
        this.draft = message.text.slice(0, 2000);
        this.scheduleSave();
      } else if (message.type === 'ask' && typeof message.text === 'string') void this.analyze(message.text);
    });
    view.onDidDispose(() => {
      if (this.view === view) {
        this.stop();
        this.view = null;
      }
    });
  }
  publish() {
    if (this.hidden || this.disposed || !this.view) return;
    void this.view.webview.postMessage({
      type: 'state',
      token: this.token,
      target: this.target,
      targetOptions: this.targetOptions(),
      targetPickerRequest: this.targetPickerRequest,
      name: this.name(),
      model: this.config().model,
      configured: this.configured,
      busy: this.busy,
      status: this.status,
      messages: this.messages,
      snapshot: this.snapshot,
      canAsk: Boolean(this.interruptedHistory || this.history.length),
      interrupted: Boolean(this.interruptedHistory),
      sessionRevision: this.sessionRevision,
      draft: this.draft,
      saveWarning: this.saveWarning || '',
      historyVisible: Boolean(this.historyVisible),
      historyItems: this.historyItems || [],
      activeSessionId: this.sessionId,
      profileVisible: this.profileVisible,
      profileStatus: this.profileStatus,
      profile: this.profile.forAnalysis(),
      holding: this.profile.positionForAnalysis(this.target || '')
    });
  }
  async clearInterestProfile() {
    await this.profile.noteInterests(null);
    this.publish();
  }
  record(): AiConversation | null {
    if (!this.sessionId || !this.target || !this.messages.length) return null;
    const turn = this.pendingTurn;
    const interruptedHistory: ChatMessage[] | null = turn?.answer.content.trim()
      ? [
          ...turn.prior,
          turn.user,
          { role: 'assistant', content: turn.answer.content + '\n\n【此回复传输中断，以上内容不完整。】' }
        ]
      : this.interruptedHistory;
    return {
      id: this.sessionId,
      target: this.target,
      name: this.name(),
      createdAt: this.createdAt!,
      updatedAt: Date.now(),
      messages: this.messages,
      history: this.history,
      interruptedHistory,
      snapshot: this.snapshot,
      draft: this.draft,
      memory: this.memory
    };
  }
  saveCurrent() {
    clearTimeout(this.saveTimer ?? undefined);
    this.saveTimer = null;
    const record = this.record();
    if (!record) return this.archive.write.catch(() => {});
    return this.archive.save(record).then(
      () => {
        this.saveWarning = '';
        if (this.historyVisible) this.refreshHistory();
      },
      () => {
        this.saveWarning = '本地对话保存失败，请检查磁盘空间或权限。';
        this.publish();
      }
    );
  }
  scheduleSave() {
    if (!this.saveTimer)
      this.saveTimer = setTimeout(() => {
        void this.saveCurrent();
      }, 500);
  }
  resetCurrent() {
    clearTimeout(this.saveTimer ?? undefined);
    this.saveTimer = null;
    this.messages = [];
    this.history = [];
    this.memory = undefined;
    this.interruptedHistory = null;
    this.snapshot = null;
    this.sessionId = null;
    this.createdAt = null;
    this.draft = '';
    this.status = '';
    this.sessionRevision++;
  }
  restoreSession(record: AiConversation) {
    this.resetCurrent();
    this.sessionId = record.id;
    this.createdAt = record.createdAt;
    this.target = record.target;
    this.messages = record.messages;
    this.history = record.history;
    this.memory = record.memory;
    this.interruptedHistory = record.interruptedHistory;
    this.snapshot = record.snapshot;
    this.draft = record.draft || '';
    this.status = '已恢复历史对话 · 追问时自动检查行情并按需补查';
  }
  async selectTarget(symbol: string, attribution?: AttributionTurn) {
    const intent = (this.selectionIntent = (this.selectionIntent || 0) + 1);
    if (symbol === this.target && this.messages.length) {
      if (attribution) return this.analyze(undefined, attribution);
      this.publish();
      return;
    }
    this.stop();
    await this.saveCurrent();
    if (this.hidden || this.disposed || intent !== this.selectionIntent) return;
    const saved = this.archive.read().sessions.find((s) => s.target === symbol);
    if (saved) {
      this.restoreSession(saved);
      void this.saveCurrent();
      this.publish();
      if (attribution) return this.analyze(undefined, attribution);
      return;
    }
    this.resetCurrent();
    this.target = symbol;
    return this.analyze(undefined, attribution);
  }
  async showHistory() {
    if (this.hidden || this.disposed) return;
    await this.saveCurrent();
    if (this.hidden || this.disposed) return;
    this.historyVisible = true;
    this.refreshHistory();
  }
  refreshHistory() {
    this.historyItems = this.archive.read().sessions.map((s) => ({
      id: s.id,
      name: s.name,
      createdAt: s.createdAt,
      preview:
        s.messages
          .filter((m) => m.role === 'user')
          .at(-1)
          ?.content.slice(0, 90) || ''
    }));
    this.publish();
  }
  async openHistory(id: string) {
    if (this.hidden || this.disposed) return;
    this.stop();
    await this.saveCurrent();
    if (this.hidden || this.disposed) return;
    const record = this.archive.read().sessions.find((s) => s.id === id);
    if (record) {
      this.historyVisible = false;
      this.restoreSession(record);
      void this.saveCurrent();
      this.publish();
    }
  }
  async deleteHistory(id: string) {
    if (this.hidden || this.disposed) return;
    if (id === 'all' || id === this.sessionId) {
      this.stop();
      this.resetCurrent();
    }
    try {
      if (id === 'all') await this.archive.clear();
      else await this.archive.remove(id);
    } catch {
      this.saveWarning = '本地对话删除失败，请重试。';
    }
    this.refreshHistory();
  }
  diagnostic(value: AiDiagnostic) {
    this.lastDiagnostic = { at: new Date().toISOString(), ...value };
    void Promise.resolve(this.context.globalState.update('ai.lastDiagnostic.v1', this.lastDiagnostic)).catch(() => {});
  }
  showDiagnostics() {
    if (this.hidden || this.disposed) return;
    this.output ||= vscode.window.createOutputChannel('牛来盯盘 · AI 诊断');
    this.output.clear();
    this.output.appendLine('仅记录请求耗时、数量和结束原因，不包含 API Key、提示词、回复正文或思考内容。');
    this.output.appendLine(diagnosticText(this.lastDiagnostic || this.context.globalState.get('ai.lastDiagnostic.v1')));
    const report = this.context.globalState.get<import('./types').AgentReport>('ai.agentDiagnostic.v1');
    if (report)
      this.output.appendLine(
        `本轮${report.mode === 'agent' ? 'Agent' : '兼容分析'}：模型请求 ${report.requests} 次，工具查询 ${report.queries} 次；${report.estimated ? '含估算（未报告输出按请求上限预扣）' : '服务商报告'}输入 ${report.inputTokens} / 输出 ${report.outputTokens} tokens。`
      );
    const auxiliary = this.context.globalState.get<
      Array<{
        name: string;
        elapsedMs: number;
        complete: boolean;
        inputTokens: number;
        outputTokens: number;
        estimated: boolean;
      }>
    >('ai.preparationDiagnostic.v1', []);
    for (const item of auxiliary)
      this.output.appendLine(
        `本轮${item.name}（额外请求）：${item.complete ? '已返回' : '中断或失败'}，${item.elapsedMs}ms；${item.estimated ? '估算（输出按上限预扣）' : '服务商报告'}输入 ${item.inputTokens} / 输出 ${item.outputTokens} tokens。`
      );
    this.output.show(true);
  }
  name() {
    return this.target === 'market'
      ? '沪深大盘'
      : this.target
        ? `${this.stocks?.quotes.get(this.target)?.name || this.snapshot?.quote?.name || this.target} · ${this.target}`
        : '选择分析对象';
  }
  async open(target?: string | { symbol?: string }): Promise<void> {
    const symbol = typeof target === 'string' ? target : target?.symbol;
    return this.focusAnalysis(symbol);
  }
  async openAttribution(data: AttributionSnapshot): Promise<void> {
    if (this.hidden || this.disposed) return;
    const turn = attributionTurn(data);
    if (turn) await this.focusAnalysis('market', turn);
  }
  private async focusAnalysis(symbol?: string, attribution?: AttributionTurn): Promise<void> {
    if (this.hidden || this.disposed) return;
    const intent = (this.openIntent = (this.openIntent || 0) + 1);
    await vscode.commands.executeCommand(`${VIEW}.focus`);
    if (this.hidden || this.disposed || intent !== this.openIntent) return;
    this.historyVisible = false;
    if (attribution && this.busy) {
      this.status = '当前分析进行中，请在完成或停止后再次点击归因解读。';
      this.publish();
      return;
    }
    if (symbol && (symbol === 'market' || /^(?:sh|sz|bj)\d{6}$/.test(symbol)))
      return this.selectTarget(symbol, attribution);
    if (!this.target) return this.choose();
    this.publish();
  }
  async choose() {
    if (this.hidden || this.disposed) return;
    this.targetPickerRequest++;
    this.publish();
  }
  targetOptions(): AnalysisTargetOption[] {
    const symbols = [...new Set([...(this.stocks?.config.symbols || []), this.target])].filter(
      (symbol): symbol is string => typeof symbol === 'string' && /^(?:sh|sz|bj)\d{6}$/.test(symbol)
    );
    return [
      { symbol: 'market', label: '沪深大盘' },
      ...symbols.map((symbol) => ({
        symbol,
        label: (
          this.stocks?.quotes.get(symbol)?.name ||
          (symbol === this.target && this.snapshot?.quote?.name) ||
          symbol
        ).slice(0, 100)
      }))
    ];
  }
  retainInterruptedTurn() {
    const turn = this.pendingTurn;
    if (turn?.answer.content.trim()) {
      // Keep incomplete output separate from completed history and label it explicitly.
      this.interruptedHistory = [
        ...turn.prior,
        turn.user,
        { role: 'assistant', content: turn.answer.content + '\n\n【此回复传输中断，以上内容不完整。】' }
      ];
    }
    this.pendingTurn = null;
  }
  stop() {
    this.generation++;
    this.abort?.abort();
    this.abort = null;
    clearTimeout(this.publishTimer ?? undefined);
    this.publishTimer = null;
    clearInterval(this.progressTimer ?? undefined);
    this.progressTimer = null;
    this.retainInterruptedTurn();
    if (this.pendingAnswer) {
      this.pendingAnswer.state = 'stopped';
      this.pendingAnswer.notice = this.pendingAnswer.content.trim()
        ? '已停止，收到的内容已保留；可输入“继续”补全或继续追问。'
        : '已停止分析，尚未收到正文；可重新分析。';
      this.pendingAnswer = null;
    }
    if (this.busy)
      this.status = this.interruptedHistory ? '已停止，回复尚未完整；可继续追问或重新分析。' : '已停止分析。';
    this.busy = false;
    void this.saveCurrent();
    this.publish();
  }
  clear() {
    this.stop();
    const id = this.sessionId;
    this.resetCurrent();
    if (id)
      void this.archive.remove(id).then(
        () => this.refreshHistory(),
        () => {
          this.saveWarning = '本地对话删除失败，请重试。';
          this.publish();
        }
      );
    this.publish();
  }
  async analyze(question?: string, attribution?: AttributionTurn): Promise<void> {
    if (this.hidden || this.disposed || this.busy) return;
    const followupHistory = this.interruptedHistory || this.history;
    if (typeof question === 'string' && (!question.trim() || question.length > 2000 || !followupHistory.length)) return;
    const followup = attribution ? followupHistory.length > 0 : typeof question === 'string';
    if (!this.target) return this.choose();
    this.stop();
    const generation = this.generation,
      abort = (this.abort = new AbortController());
    const active = () => generation === this.generation && !abort.signal.aborted && !this.hidden && !this.disposed;
    this.busy = true;
    this.status = '正在检查配置…';
    this.publish();
    try {
      const c = this.config();
      let url, model, key;
      try {
        url = endpoint(c.url);
        model = modelName(c.model);
        key = await this.context.secrets.get(secretId(url));
      } catch {
        /* Setup hint below. */
      }
      if (!active()) return;
      if (!url || !model || !key) {
        this.configured = false;
        this.status = '请先在设置 → AI 分析中填写 API 地址、模型，并设置 API Key。';
        return;
      }
      this.configured = true;
      if (!followup) {
        await this.saveCurrent();
        if (!active()) return;
        this.resetCurrent();
        this.sessionId = randomUUID();
        this.createdAt = Date.now();
      }
      this.status = attribution
        ? '正在解读所选指数的行业贡献…'
        : followup
          ? '正在检查行情时效…'
          : '正在汇总多周期与市场环境…';
      this.publish();
      // 同一大盘会话可以依次解读不同指数。追问和省略代码的工具调用沿用最后一次选定的指数。
      const analysisTarget =
        attribution?.snapshot.target ??
        (followup && this.target === 'market' && this.snapshot && attributionIndices.includes(this.snapshot.target)
          ? this.snapshot.target
          : this.target);
      const snapshot =
        attribution?.snapshot ?? (await this.agentData.prepare(analysisTarget, this.snapshot, question, abort.signal));
      if (!active()) return;
      this.snapshot = snapshot;
      const content = attribution?.question ?? question?.trim() ?? `请综合分析 ${this.name()}，结合各周期和市场背景。`;
      let prior = followup ? followupHistory : [];
      const aiOptions = {
        url,
        model,
        key,
        signal: abort.signal,
        protocol: (url.endsWith('/responses') ||
        (new URL(url).hostname === 'api.openai.com' && /^gpt-6(?:[.-]|$)/.test(model))
          ? 'responses'
          : 'chat') as 'responses' | 'chat'
      };
      const preparation: Array<{
        name: string;
        elapsedMs: number;
        complete: boolean;
        inputTokens: number;
        outputTokens: number;
        estimated: boolean;
      }> = [];
      await this.context.globalState.update('ai.preparationDiagnostic.v1', []).then(undefined, () => {});
      if (!active()) return;
      // 摘要与画像有独立的短超时及请求上限，诊断单列其用量，避免把额外费用藏在正文预算外。
      const auxiliary =
        (name: string): TurnRequest =>
        async (args) => {
          const started = Date.now();
          const item = {
            name,
            elapsedMs: 0,
            complete: false,
            inputTokens: estimateTokens(args.messages),
            outputTokens: args.maxTokens || 0,
            estimated: true
          };
          preparation.push(item);
          try {
            const result = await this.requestTurn(args);
            item.complete = true;
            const input = result.usage?.input_tokens ?? result.usage?.prompt_tokens;
            const output = result.usage?.output_tokens ?? result.usage?.completion_tokens;
            if (Number.isFinite(input) && Number.isFinite(output)) {
              item.inputTokens = input!;
              item.outputTokens = output!;
              item.estimated = false;
            }
            return result;
          } finally {
            item.elapsedMs = Date.now() - started;
            if (active())
              await this.context.globalState
                .update(
                  'ai.preparationDiagnostic.v1',
                  preparation.map((value) => ({ ...value }))
                )
                .then(undefined, () => {});
          }
        };
      this.interests?.noteSector(this.target, this.snapshot?.sectors?.industry);
      const focus =
        this.interests?.summary(this.target, this.stocks?.config.symbols || [], this.snapshot?.sectors?.industry) ||
        null;
      const globalFocus =
        this.interests?.globalSummary?.(
          this.stocks?.config.symbols || [],
          (symbol) => this.stocks?.quotes.get(symbol)?.name
        ) || null;
      const preferences = vscode.workspace.getConfiguration('aShareTurnover');
      if (!attribution && this.interests && preferences.get('ai.profileEnabled', true)) {
        this.status = '正在整理关注点与用户画像…';
        this.publish();
        try {
          await this.profile.noteInterests(globalFocus);
          if (!active()) return;
          await this.profile.learn(question, globalFocus, this.target, aiOptions, auxiliary('画像整理'));
        } catch {
          /* 画像服务失败不阻止分析，仍使用用户此前确认的记录。 */
        }
        if (!active()) return;
      }
      let memoryNote = '';
      if (!attribution && followup && preferences.get('ai.semanticMemory', true) && Date.now() >= this.memoryRetryAt) {
        this.status = '正在检查对话记忆…';
        this.publish();
        const started = Date.now();
        try {
          const compressed = await summarizeConversation(prior, this.memory, aiOptions, auxiliary('对话摘要'));
          if (!active()) return;
          this.memory = compressed.memory;
          memoryNote = compressed.attempted
            ? '已更新语义摘要，近期问答保留原文'
            : compressed.memory
              ? '复用会话记忆与近期原文'
              : '';
          if (compressed.attempted)
            void Promise.resolve(
              this.context.globalState.update('ai.memoryDiagnostic.v1', {
                elapsedMs: Date.now() - started,
                usage: compressed.usage || null
              })
            ).catch(() => {});
        } catch {
          if (!active()) return;
          this.memoryRetryAt = Date.now() + 5 * 60000;
          memoryNote = '摘要暂不可用：保留尚未摘要的完整问答';
        }
      }
      const rolled = rollConversation(prior, this.memory);
      const removed = prior.length - rolled.history.length;
      prior = rolled.history;
      this.memory = rolled.memory;
      if (removed) {
        this.history = this.history.slice(removed);
        if (this.interruptedHistory) this.interruptedHistory = this.interruptedHistory.slice(removed);
      }
      const profile =
        preferences.get('ai.profileEnabled', true) && (this.interests || this.profile.read().initialized)
          ? this.profile.forAnalysis(preferences.get('ai.behaviorContext', true))
          : null;
      if (memoryNote || focus)
        this.snapshot = {
          ...this.snapshot,
          coverage: [
            ...(this.snapshot.coverage || []).filter((c) => !['对话记忆', '浏览偏好'].includes(c.label)),
            ...(memoryNote ? [{ label: '对话记忆', detail: memoryNote }] : []),
            ...(focus ? [{ label: '浏览偏好', detail: `${focus.horizonHint}（弱参考）` }] : [])
          ]
        };
      const user: ChatMessage = { role: 'user', content };
      const answer: AnalysisMessage = {
        role: 'assistant',
        content: '',
        state: 'pending',
        phase: 'connecting',
        elapsedSeconds: 0
      };
      const recovery =
        followup && this.interruptedHistory
          ? '\n上一轮回复传输中断，已收到的部分已标记。请结合原始行情快照和用户的新问题继续回答；如用户要求继续，补全未完成的分析，不要将截断内容当成完整结论。'
          : '';
      const requestMessages = [
        { role: 'system' as const, content: SYSTEM + recovery },
        { role: 'user' as const, content: '当前行情快照（逐项核对数据时间）：\n' + snapshotText(this.snapshot) },
        ...conversationContext(prior, this.memory, content),
        ...(profile || focus
          ? [
              {
                role: 'user' as const,
                content:
                  '用户关注与画像（仅辅助信息，当前明确问题优先；不作为实时行情）：\n' +
                  JSON.stringify({
                    profile,
                    focus,
                    holding: profile ? this.profile.positionForAnalysis(this.target) : null,
                    askHolding: !followup && this.target !== 'market' && !!profile
                  })
              }
            ]
          : []),
        user
      ];
      this.messages.push({ role: 'user', content: attribution || followup ? content : `分析 ${this.name()}` }, answer);
      this.pendingAnswer = answer;
      this.pendingTurn = { prior, user, answer };
      this.status = PHASES.connecting;
      this.publish();
      this.draft = '';
      void this.saveCurrent();
      const requestId = (this.lastRequestId = Symbol());
      const started = Date.now();
      this.progressTimer = setInterval(() => {
        if (!active()) return;
        answer.elapsedSeconds = Math.floor((Date.now() - started) / 1000);
        this.publish();
      }, 1000);
      const result = await this.agent.run({
        request: this.requestTurn,
        data: this.agentData,
        target: analysisTarget,
        // 归因已用所选指数与区间的真实快照构造问题，跳过通用“大盘缺口”预查，模型仍可按需调用工具。
        snapshot: attribution ? undefined : this.snapshot,
        onSnapshot: (snapshot) => {
          if (active()) {
            this.snapshot = snapshot;
            this.publish();
          }
        },
        onStatus: (text) => {
          if (active()) {
            this.status = text;
            answer.phase = 'querying';
            this.publish();
          }
        },
        onResetText: () => {
          if (active()) {
            answer.content = '';
            this.publish();
          }
        },
        onReport: (report) => {
          if (this.lastRequestId === requestId && !this.disposed)
            void Promise.resolve(this.context.globalState.update('ai.agentDiagnostic.v1', report)).catch(() => {});
        },
        url,
        model,
        key,
        messages: requestMessages,
        maxTokens: 3000,
        signal: abort.signal,
        onDiagnostic: (value) => {
          if (this.lastRequestId === requestId && !this.disposed) this.diagnostic(value);
        },
        onProgress: (phase) => {
          if (!active() || !PHASES[phase]) return;
          answer.phase = phase;
          this.status = PHASES[phase];
          this.publish();
        },
        onDelta: (text) => {
          if (!active()) return;
          answer.phase = 'answering';
          this.status = PHASES.answering;
          answer.content += text;
          this.scheduleSave();
          if (!this.publishTimer)
            this.publishTimer = setTimeout(() => {
              this.publishTimer = null;
              if (active()) this.publish();
            }, 80);
        }
      });
      if (!active()) return;
      if (!result.content?.trim()) throw new Error('AI 未返回分析正文，请重试或更换模型。');
      answer.state = 'complete';
      this.pendingAnswer = null;
      this.pendingTurn = null;
      this.interruptedHistory = null;
      answer.content = result.content;
      this.snapshot = {
        ...applyEvidence(this.snapshot!, analysisTarget, result.evidence),
        agent: { report: result.report, evidence: result.evidence }
      };
      this.history = [...prior, user, { role: 'assistant', content: result.content }] as ChatMessage[];
      this.status = `${result.report.mode === 'compatible' ? '兼容分析完成（接口不支持工具调用）' : '分析完成'} · 追问会检查行情并按需补查`;
    } catch (error) {
      if (active()) {
        this.status = error.message || '分析失败，请重试。';
        this.retainInterruptedTurn();
        if (this.pendingAnswer) {
          this.pendingAnswer.state = 'error';
          this.pendingAnswer.notice = this.status;
          this.pendingAnswer = null;
        }
      }
    } finally {
      if (active()) {
        this.busy = false;
        this.abort = null;
        clearTimeout(this.publishTimer ?? undefined);
        this.publishTimer = null;
        clearInterval(this.progressTimer ?? undefined);
        this.progressTimer = null;
        await this.saveCurrent();
        this.publish();
      }
    }
  }
  async saveKey(value: string, expectedUrl: string) {
    if (this.hidden || this.disposed) throw new Error('操作已取消');
    const url = endpoint(this.config().url);
    if (endpoint(expectedUrl) !== url) throw new Error('API 地址已变化，请重新保存。');
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\r\n]/.test(value))
      throw new Error('请输入有效的 API Key。');
    this.stop();
    try {
      await this.context.secrets.store(secretId(url), value.trim());
    } catch {
      throw new Error('API Key 保存失败，请重试。');
    }
    await this.updateConfiguration();
  }
  async getModels({ url, key = '', signal }: { url: string; key?: string; signal?: AbortSignal }) {
    if (this.hidden || this.disposed || signal?.aborted) throw new Error('获取模型列表已取消。');
    const address = endpoint(url);
    // A draft URL can only use a freshly entered key or the secret bound to that exact endpoint.
    const value = key.trim() ? key : (await this.context.secrets.get(secretId(address))) || '';
    if (this.hidden || this.disposed || signal?.aborted) throw new Error('获取模型列表已取消。');
    return this.requestModels({ url: address, key: value, signal });
  }
  async clearKey(expectedUrl = this.config().url) {
    if (this.hidden || this.disposed) throw new Error('操作已取消');
    const url = endpoint(this.config().url);
    if (endpoint(expectedUrl) !== url) throw new Error('请先保存 API 地址，再清除对应的 Key。');
    this.stop();
    try {
      await this.context.secrets.delete(secretId(url));
    } catch {
      throw new Error('API Key 清除失败，请重试。');
    }
    await this.updateConfiguration();
  }
  async testConnection({
    signal,
    onProgress = () => {},
    expectedUrl,
    expectedModel
  }: {
    signal?: AbortSignal;
    onProgress?: (phase: RequestPhase) => void;
    expectedUrl?: string;
    expectedModel?: string;
  } = {}) {
    const cancelled = () => {
      const e = new Error('连接测试已取消。');
      e.name = 'AbortError';
      return e;
    };
    if (this.hidden || this.disposed || signal?.aborted) throw cancelled();
    this.stop();
    const generation = this.generation,
      abort = (this.abort = new AbortController());
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const active = () => !this.hidden && !this.disposed && !abort.signal.aborted && generation === this.generation;
    this.busy = true;
    this.status = '正在测试连接…';
    this.publish();
    try {
      const c = this.config(),
        url = endpoint(c.url),
        model = modelName(c.model),
        key = await this.context.secrets.get(secretId(url));
      if (!active()) throw cancelled();
      if ((expectedUrl && endpoint(expectedUrl) !== url) || (expectedModel && expectedModel !== model))
        throw new Error('配置已变化，请重新测试。');
      const requestId = (this.lastRequestId = Symbol());
      const result = await this.request({
        url,
        model,
        key: key || '',
        messages: [{ role: 'user', content: '请只回复：连接成功' }],
        signal: abort.signal,
        maxTokens: 64,
        onDiagnostic: (value) => {
          if (this.lastRequestId === requestId && !this.disposed) this.diagnostic(value);
        },
        onProgress: (phase) => {
          if (active()) onProgress(phase);
        }
      });
      if (!active()) throw cancelled();
      if (typeof result !== 'string' || !result.trim()) throw new Error('AI 未返回测试回复，请检查模型或重试。');
      this.status = '连接成功，可以开始分析。';
      return { ok: true, model };
    } catch (error) {
      if (!active()) error = cancelled();
      if (!this.hidden && !this.disposed && generation === this.generation)
        this.status = error.message || '连接测试失败，请重试。';
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (generation === this.generation) {
        this.busy = false;
        this.abort = null;
        this.publish();
      }
    }
  }
  setHidden(hidden: boolean) {
    this.hidden = hidden;
    if (hidden) {
      this.openIntent = (this.openIntent || 0) + 1;
      this.stop();
      this.historyVisible = false;
      this.historyItems = [];
      this.suspendedSession = this.record() || this.suspendedSession;
      this.resetCurrent();
      this.target = undefined;
      if (this.view) this.view.webview.html = '';
      this.output?.hide();
      this.output?.clear();
    } else {
      if (this.suspendedSession) {
        this.restoreSession(this.suspendedSession);
        this.suspendedSession = null;
      }
      if (this.view) {
        this.view.webview.html = html(this.view.webview, this.context, this.token!);
        this.publish();
      }
    }
  }
  dispose() {
    this.disposed = true;
    this.stop();
    this.output?.dispose();
    this.listener.dispose();
    this.registration.dispose();
  }
}
export { AiAnalysisController, VIEW, html, readConfig };
