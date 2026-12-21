import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import * as privateUI from '../../core/ui/privacy';
import { AssetLedger, type AssetKind, type AssetTransaction, summarizeLedger, todayBeijing } from '../ledger/model';
import type { WatchlistController } from '../watchlist/controller';
import type { FundsController } from '../funds/controller';
import { LedgerPositions, assetKey } from './positions';
import { ledgerHtml } from './view';

type Intent = 'overview' | 'history' | 'add' | 'edit' | 'remove';
type Entry = { kind: AssetKind; code: string; name: string; currency?: string };
export class AssetLedgerController implements vscode.Disposable {
  private readonly stocks: WatchlistController;
  private readonly funds: FundsController;
  private readonly ledger: AssetLedger;
  private readonly balances: LedgerPositions;
  private readonly ready: Promise<void>;
  private panel?: vscode.WebviewPanel;
  private listeners: vscode.Disposable[] = [];
  private scheduled?: NodeJS.Timeout;
  private intent?: Intent;
  private token = '';
  private connected = false;
  private disposed = false;
  private syncError = '';
  private sentRevision = -1;
  private busy = false;

  constructor(
    private context: vscode.ExtensionContext,
    { stocks, funds, ledger }: { stocks: WatchlistController; funds: FundsController; ledger?: AssetLedger }
  ) {
    this.stocks = stocks;
    this.funds = funds;
    this.ledger = ledger || new AssetLedger(context.globalState);
    this.balances = new LedgerPositions(this.ledger, stocks, funds, () => this.schedule());
    this.ready = this.balances.reconcile(true).catch((error) => {
      this.syncError = error.message;
      this.schedule();
    });
  }
  async reconcileFunds() {
    await this.ready;
    if (this.disposed) return;
    try {
      await this.balances.reconcile();
      this.syncError = '';
    } catch (error) {
      this.syncError = error.message;
      this.schedule();
      throw error;
    }
  }
  private entries(history: AssetTransaction[]) {
    const map = new Map<string, Entry>();
    const include = (kind: AssetKind, code: string, name?: string, currency?: string) => {
      const key = kind + ':' + code;
      const quote = kind === 'stock' ? this.stocks.quotes.get(code) : this.funds.quotes.get(code);
      map.set(key, {
        kind,
        code,
        name: quote?.name || name || map.get(key)?.name || code,
        currency: currency || 'CNY'
      });
    };
    for (const code of this.stocks.config.symbols) include('stock', code);
    for (const code of this.funds.symbols) include('fund', code);
    for (const item of history) include(item.kind, item.code, item.name, item.currency);
    return map;
  }
  private snapshot() {
    const history = this.ledger.all(),
      entries = this.entries(history);
    // Only the existing watchlist and NAV snapshots are used. No network or polling here.
    const quotes: Record<string, { price?: number | null; asOf?: string; cached: boolean }> = {};
    const recorded = new Set(history.map(assetKey));
    for (const [key, item] of entries) {
      if (!recorded.has(key)) continue;
      if (item.kind === 'stock') {
        const q = this.stocks.holdingQuote(item.code);
        const time = q?.timestamp?.slice(8, 12);
        quotes[key] = {
          price: q?.price,
          asOf: time ? q.date + ' ' + time.slice(0, 2) + ':' + time.slice(2) : q?.date,
          cached: !!q?.stale || this.stocks.paused
        };
      } else {
        const q = this.funds.quotes.get(item.code);
        quotes[key] = {
          price: q?.kind === 'nav' ? q.nav : null,
          asOf: q?.date,
          cached: this.funds.cached || this.funds.paused || this.funds.errors.has(item.code)
        };
      }
    }
    let summary: ReturnType<typeof summarizeLedger> = [];
    let warning = this.syncError;
    try {
      summary = summarizeLedger(history, quotes);
    } catch {
      warning = '现有流水存在超额卖出或币种冲突。请在交易流水中修正，或导入有效备份。';
    }
    if (this.ledger.pendingMirrors().length) warning = '账本已保存，持仓尚未同步。请点击刷新重试。';
    return {
      rows: summary.map((row) => ({ ...row, ...quotes[assetKey(row)], name: entries.get(assetKey(row))?.name })),
      entries: [...entries.values()],
      history: this.sentRevision === this.ledger.revision ? undefined : history.reverse(),
      revision: this.ledger.revision,
      warning,
      today: todayBeijing()
    };
  }
  private schedule() {
    if (!this.panel?.visible || !this.connected || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      this.render();
    }, 120);
  }
  private send(message: object) {
    if (!this.panel?.visible || this.disposed || privateUI.isHidden() || !this.connected) return;
    void Promise.resolve(this.panel.webview.postMessage({ ...message, token: this.token })).catch(() => {
      this.sentRevision = -1;
    });
  }
  private render() {
    if (!this.panel?.visible || !this.connected || this.disposed || privateUI.isHidden()) return;
    this.send({ type: 'state', ...this.snapshot(), intent: this.intent });
    this.sentRevision = this.ledger.revision;
    this.intent = undefined;
  }
  async show(intent: Intent = 'overview') {
    if (this.disposed || privateUI.isHidden()) return;
    this.intent = intent;
    if (this.panel) {
      this.panel.reveal();
      if (this.intent) this.render();
      return;
    }
    const root = this.context.extensionUri;
    const panel = (this.panel = vscode.window.createWebviewPanel(
      'welove42.aShareTurnover.assets',
      '资产账本',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(root, 'media'), vscode.Uri.joinPath(root, 'dist', 'webviews')]
      }
    ));
    this.token = randomBytes(24).toString('hex');
    this.sentRevision = -1;
    this.connected = false;
    this.listeners = [
      this.stocks.onDidChangeTreeData(() => this.schedule()),
      this.funds.onDidChangeTreeData(() => this.schedule()),
      panel.webview.onDidReceiveMessage((message) => void this.receive(message)),
      panel.onDidChangeViewState(() => {
        if (panel.visible) {
          this.sentRevision = -1;
          this.render();
        }
      }),
      panel.onDidDispose(() => {
        clearTimeout(this.scheduled);
        this.scheduled = undefined;
        this.panel = undefined;
        this.connected = false;
        this.listeners.splice(0).forEach((listener) => listener.dispose());
      })
    ];
    panel.webview.html = ledgerHtml(panel.webview, root, this.token);
  }
  showHistory() {
    return this.show('history');
  }
  addTransaction() {
    return this.show('add');
  }
  editTransaction() {
    return this.show('edit');
  }
  removeTransaction() {
    return this.show('remove');
  }
  private checkRevision(revision: number) {
    if (revision !== this.ledger.revision) throw new Error('账本已更新，请重新打开这笔交易。');
  }
  private async save(data: any, revision: number) {
    await this.balances.mutate(async () => {
      this.checkRevision(revision);
      const history = this.ledger.all(),
        entries = this.entries(history);
      const existing = data.id ? history.find((row) => row.id === data.id) : undefined;
      const entry = entries.get(data.key);
      if (!entry || (data.id && !existing)) throw new Error('请重新选择资产或交易');
      if (existing && (assetKey(existing) !== data.key || existing.type !== data.type))
        throw new Error('编辑时不能切换资产或交易类型');
      if (!['buy', 'sell', 'dividend', 'fee'].includes(data.type) && existing?.type !== 'adjust')
        throw new Error('请选择交易类型');
      const type = data.type,
        trade = type === 'buy' || type === 'sell';
      if (typeof data.note !== 'string' || data.note.length > 500 || /[<>\u0000-\u001f]/.test(data.note))
        throw new Error('备注无效，请去掉特殊字符或缩短到 500 字以内');
      const item = {
        ...entry,
        type,
        date: data.date,
        quantity: trade || type === 'adjust' ? data.quantity : 0,
        price: trade ? data.price : undefined,
        fee: trade ? data.fee : undefined,
        amount: trade ? undefined : data.amount,
        note: data.note
      };
      if (existing) await this.ledger.edit({ ...item, id: existing.id }, [data.key]);
      else await this.ledger.add(item, [data.key]);
    });
  }
  private async remove(id: string, revision: number) {
    const row = this.ledger.all().find((item) => item.id === id);
    if (!row) throw new Error('找不到这笔交易');
    const confirmed = await vscode.window.showWarningMessage(
      '确定删除 ' + row.date + ' 的 ' + row.code + ' 交易？删除后将重新计算持仓。',
      { modal: true },
      '删除交易'
    );
    if (confirmed !== '删除交易' || privateUI.isHidden() || !this.panel?.visible) return false;
    await this.balances.mutate(() => {
      this.checkRevision(revision);
      return this.ledger.remove(id, [assetKey(row)]);
    });
    return true;
  }
  private async receive(m: any) {
    if (this.disposed || privateUI.isHidden() || !this.panel?.visible || m?.token !== this.token) return;
    const before = this.ledger.revision;
    if (m.action === 'ready') {
      await this.ready;
      if (m.token !== this.token) return;
      this.connected = true;
      this.sentRevision = -1;
      this.render();
      return;
    }
    if (!this.connected) return;
    if (this.busy) {
      if (m.action === 'save') this.send({ type: 'error', message: '当前操作尚未结束，请稍后再保存。' });
      return;
    }
    this.busy = true;
    try {
      switch (m.action) {
        case 'refresh':
          await this.reconcileFunds();
          break;
        case 'open': {
          const entry = this.entries(this.ledger.all()).get(m.key);
          if (!entry) return;
          if (entry.kind === 'stock')
            await vscode.commands.executeCommand('welove42.aShareTurnover.stocks.openChart', entry.code);
          else if (this.funds.symbols.includes(entry.code)) await this.funds.open(entry.code);
          else throw new Error('请先将这只基金加入关注列表。');
          break;
        }
        case 'save':
          await this.save(m.data, m.revision);
          this.send({ type: 'saved' });
          break;
        case 'delete':
          if (await this.remove(m.id, m.revision)) this.send({ type: 'notice', message: '交易已删除' });
          break;
        case 'import':
          await this.importJSON();
          break;
        case 'export':
          await this.exportJSON();
          break;
        default:
          return;
      }
    } catch (error) {
      this.send({
        type: 'error',
        message: error.message || '操作失败，请重试',
        committed: this.ledger.revision !== before && !!this.ledger.pendingMirrors().length
      });
    } finally {
      this.busy = false;
      this.render();
    }
  }
  async exportJSON() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    try {
      const uri = await vscode.window.showSaveDialog({ saveLabel: '导出账本', filters: { JSON: ['json'] } });
      if (!uri || privateUI.isHidden() || this.disposed) return;
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(this.ledger.exportJSON()));
      if (!privateUI.isHidden()) void vscode.window.showInformationMessage('已导出本机账本。');
    } catch (error) {
      void privateUI.showErrorMessage(error.message || '导出账本失败');
    }
  }
  async importJSON() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    try {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        filters: { JSON: ['json'] },
        openLabel: '导入账本'
      });
      if (!uris?.length || privateUI.isHidden()) return;
      const parsed = AssetLedger.parseJSON(new TextDecoder().decode(await vscode.workspace.fs.readFile(uris[0])));
      const revision = this.ledger.revision,
        previous = this.ledger.all();
      if (privateUI.isHidden() || this.disposed) return;
      const confirm = await vscode.window.showWarningMessage(
        '导入 ' + parsed.length + ' 笔交易将替换现有 ' + previous.length + ' 笔，并更新股票和基金持仓。',
        { modal: true, detail: '导入文件中缺少的持仓将被清除。基金份额和成本沿用现有同步设置。建议先导出备份。' },
        '导入并替换'
      );
      if (confirm !== '导入并替换' || privateUI.isHidden() || this.disposed) return;
      const affected = [...new Set([...previous, ...parsed].map(assetKey))];
      await this.balances.mutate(() => {
        this.checkRevision(revision);
        return this.ledger.replace(parsed, affected);
      });
      this.render();
      if (!privateUI.isHidden()) void vscode.window.showInformationMessage('已导入 ' + parsed.length + ' 笔交易。');
    } catch (error) {
      void privateUI.showErrorMessage(error.message || '导入账本失败');
    }
  }
  setHidden(hidden: boolean) {
    if (hidden) this.panel?.dispose();
  }
  dispose() {
    this.disposed = true;
    this.panel?.dispose();
    this.balances.dispose();
  }
}
