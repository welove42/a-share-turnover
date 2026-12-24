import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { type AlertContext, type PriceAlertRule, validateRule, sameRule } from '../../shared/price-alerts';
import { priceAlertHtml } from './price-alert-view';

interface EditorOptions {
  context: () => AlertContext;
  current: () => PriceAlertRule;
  save: (value: PriceAlertRule, previous: PriceAlertRule) => Promise<void>;
  settings: () => void;
  resume: () => Promise<void>;
}

/** One editor per symbol. Market updates never replace an in-progress form. */
export class PriceAlertEditor implements vscode.Disposable {
  private readonly token = randomBytes(24).toString('hex');
  private readonly panel: vscode.WebviewPanel;
  private readonly listeners: vscode.Disposable[];
  private ready = false;
  private disposed = false;
  private saving = false;
  private last = '';
  private baseline: PriceAlertRule = {};

  constructor(
    root: vscode.Uri,
    private readonly options: EditorOptions,
    onClose: () => void
  ) {
    const state = options.context();
    const panel = (this.panel = vscode.window.createWebviewPanel(
      'welove42.aShareTurnover.priceAlert',
      state.name + ' · 价格提醒',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(root, 'media'), vscode.Uri.joinPath(root, 'dist', 'webviews')]
      }
    ));
    this.listeners = [
      panel.webview.onDidReceiveMessage((message) => void this.receive(message)),
      panel.onDidChangeViewState(() => this.refresh(true)),
      panel.onDidDispose(() => {
        this.disposed = true;
        this.listeners.forEach((listener) => listener.dispose());
        onClose();
      })
    ];
    panel.webview.html = priceAlertHtml(panel.webview, root, this.token);
  }

  reveal() {
    this.panel.reveal(vscode.ViewColumn.Active);
  }

  private send(message: object) {
    if (!this.disposed)
      void Promise.resolve(this.panel.webview.postMessage({ ...message, token: this.token })).catch(() => {});
  }

  refresh(force = false) {
    if (this.disposed || !this.ready || !this.panel.visible) return;
    const context = this.options.context();
    const signature = JSON.stringify(context);
    if (!force && this.last === signature) return;
    this.last = signature;
    this.panel.title = context.name + ' · 价格提醒';
    this.send({ type: 'context', context });
  }

  private async receive(m: any) {
    if (this.disposed || m?.token !== this.token) return;
    if (m.type === 'ready') {
      this.ready = true;
      this.baseline = this.options.current();
      const context = this.options.context();
      this.last = JSON.stringify(context);
      this.send({ type: 'init', context, rule: this.baseline });
      return;
    }
    if (!this.ready || this.saving) return;
    if (!this.panel.visible) {
      if (m.type === 'save') this.send({ type: 'error', message: '页面已切换，请重新确认保存。' });
      return;
    }
    if (m.type === 'cancel') {
      this.dispose();
      return;
    }
    if (m.type === 'settings') {
      this.options.settings();
      return;
    }
    if (m.type === 'resume') {
      if (this.options.context().paused) {
        try {
          await this.options.resume();
        } catch {
          this.send({ type: 'error', message: '恢复自选行情失败，请稍后重试。' });
        }
        this.refresh(true);
      }
      return;
    }
    if (m.type !== 'save') return;
    this.saving = true;
    try {
      const next = validateRule(m.rule);
      if (!this.options.context().available) throw new Error('已移出自选，请重新添加后再设置提醒。');
      if (!Object.keys(next).length && (m.clear !== true || !Object.keys(this.baseline).length))
        throw new Error('请至少填写一项提醒条件。');
      if (!sameRule(next, this.baseline)) await this.options.save(next, this.baseline);
      if (this.disposed) return;
      this.baseline = next;
      this.send({ type: 'saved', rule: next, context: this.options.context() });
    } catch (error) {
      this.send({ type: 'error', message: error.message || '保存失败，请重试。' });
    } finally {
      this.saving = false;
    }
  }

  dispose() {
    if (!this.disposed) this.panel.dispose();
  }
}
