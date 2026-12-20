import * as vscode from 'vscode';
import * as privateUI from '../../core/ui/privacy';
import { signedMoney } from '../watchlist/holdings';
import {
  AssetLedger,
  type AssetKind,
  type AssetSummary,
  type AssetTransaction,
  type TransactionType,
  migrateLegacyHoldings,
  summarizeLedger,
  validDate
} from '../ledger/model';

interface AssetEntry extends vscode.QuickPickItem {
  assetKind?: AssetKind;
  code?: string;
}
interface TransactionPick extends vscode.QuickPickItem {
  id: string;
  assetKind: AssetKind;
  code: string;
  type: TransactionType;
}
const TRANSACTION_LABELS: Record<TransactionType, string> = {
  buy: '买入',
  sell: '卖出',
  dividend: '分红',
  fee: '费用'
};
const MIGRATION_KEY = 'assetLedgerLegacyMigratedV1';

/** Local unified stock/fund ledger UI. Values remain in the asset's own currency. */
class AssetLedgerController {
  declare context: any;
  declare stocks: any;
  declare funds: any;
  declare ledger: AssetLedger;
  declare disposed: boolean;
  private readonly ready: Promise<void>;

  constructor(context, { stocks, funds, ledger }: { stocks: any; funds: any; ledger?: AssetLedger }) {
    this.context = context;
    this.stocks = stocks;
    this.funds = funds;
    this.ledger = ledger || new AssetLedger(context.globalState);
    this.disposed = false;
    this.ready = this.migrateLegacy().catch((error) => {
      void privateUI.showErrorMessage(error?.message || '旧版持仓迁移失败，账本暂未修改');
    });
  }

  private async migrateLegacy() {
    const marked = this.context.globalState.get(MIGRATION_KEY, false);
    // Merge any existing fund sync copy before taking the one-time migration snapshot.
    await this.funds.restoreSyncedHoldings?.();
    const current = this.ledger.all();
    const existing = new Set(current.map((item) => `${item.kind}:${item.code}`));
    const legacyStocks = Object.fromEntries(
      (this.stocks.holdings?.entries?.() || []).filter(([code]) => !existing.has(`stock:${code}`))
    );
    const legacyFunds = Object.fromEntries(
      Object.entries(this.funds.holdings || {}).filter(([code]) => !existing.has(`fund:${code}`))
    );
    const transactions = migrateLegacyHoldings(legacyStocks, legacyFunds);
    const additions = transactions.filter((item) => !existing.has(`${item.kind}:${item.code}`));
    if (additions.length) await this.ledger.replace([...current, ...additions]);
    if (!marked || additions.length) await this.context.globalState.update(MIGRATION_KEY, true);
  }

  private assetName(kind: AssetKind, code: string) {
    return kind === 'stock' ? this.stocks.quotes.get(code)?.name || code : this.funds.quotes.get(code)?.name || code;
  }

  private quoteMap() {
    const quotes: Record<string, { price?: number | null }> = {};
    for (const [code, quote] of this.stocks.quotes) quotes[`stock:${code}`] = { price: quote?.price };
    for (const [code, quote] of this.funds.quotes) quotes[`fund:${code}`] = { price: quote?.nav };
    return quotes;
  }

  private summaries(): AssetSummary[] {
    return summarizeLedger(this.ledger.all(), this.quoteMap()).map((summary) => ({
      ...summary,
      name: summary.name || this.assetName(summary.kind, summary.code)
    }));
  }

  private summary(kind: AssetKind, code: string) {
    return this.summaries().find((item) => item.kind === kind && item.code === code);
  }

  private summaryEntries(summaries: AssetSummary[]): AssetEntry[] {
    return summaries.map((item) => ({
      label: item.name || item.code,
      description:
        item.marketValue === null
          ? `${item.kind === 'stock' ? 'A股' : '基金'} · ${item.code} · ${item.quantity} · 等待有效报价`
          : `${item.kind === 'stock' ? 'A股' : '基金'} · ${item.code} · ${item.currency || 'CNY'} 市值 ${item.marketValue.toFixed(2)} · 浮盈亏 ${signedMoney(item.unrealizedPnl)} · 总盈亏 ${signedMoney(item.totalPnl)}`,
      detail: `${item.currency || 'CNY'} 成本 ${item.costBasis.toFixed(2)} · 已实现 ${signedMoney(item.realizedPnl)} · 分红 ${signedMoney(item.dividends)} · 费用 ${item.fees.toFixed(2)} · ${item.transactionCount} 笔`,
      assetKind: item.kind,
      code: item.code
    }));
  }

  private currencyTotals(
    summaries: AssetSummary[],
    field: 'marketValue' | 'totalPnl' | 'realizedPnl' | 'dividends' | 'fees',
    signed = false
  ) {
    const totals = new Map<string, number>();
    for (const item of summaries) {
      const value = item[field];
      if (value === null || !Number.isFinite(value)) continue;
      const currency = item.currency || 'CNY';
      totals.set(currency, (totals.get(currency) || 0) + value);
    }
    return [...totals.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, value]) => `${currency} ${signed ? signedMoney(value) : value.toFixed(2)}`)
      .join(' · ');
  }

  private legacyEntries(): AssetEntry[] {
    const entries: AssetEntry[] = [];
    const seen = new Set<string>();
    for (const symbol of this.stocks.config.symbols || [])
      entries.push({
        label: this.assetName('stock', symbol),
        description: `A股 · ${symbol}`,
        assetKind: 'stock',
        code: symbol
      });
    for (const code of this.funds.symbols || [])
      entries.push({ label: this.assetName('fund', code), description: `基金 · ${code}`, assetKind: 'fund', code });
    for (const item of this.ledger.all()) {
      const key = `${item.kind}:${item.code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!entries.some((entry) => entry.assetKind === item.kind && entry.code === item.code))
        entries.push({
          label: item.name || this.assetName(item.kind, item.code),
          description: `${item.kind === 'stock' ? 'A股' : '基金'} · ${item.code}`,
          assetKind: item.kind,
          code: item.code
        });
    }
    return entries;
  }

  private async syncLegacy(kind: AssetKind, code: string) {
    const item = this.summary(kind, code);
    if (kind === 'stock') {
      const current = this.stocks.holdings.get(code);
      if (!item || item.quantity <= 0 || !item.averageCost) {
        if (current) await this.stocks.holdings.set(code, null);
      } else await this.stocks.holdings.set(code, { shares: item.quantity, cost: item.averageCost });
    } else if (typeof this.funds.syncHoldingFromLedger === 'function') {
      if (!item || item.quantity <= 0) await this.funds.syncHoldingFromLedger(code, null);
      else await this.funds.syncHoldingFromLedger(code, { shares: item.quantity, cost: item.costBasis });
    } else if (this.funds.symbols?.includes(code)) {
      if (!item || item.quantity <= 0) await this.funds.saveHolding(code, null);
      else await this.funds.saveHolding(code, { shares: item.quantity, cost: item.costBasis });
    }
  }

  async show() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    const items = this.summaries();
    const rows = this.summaryEntries(items);
    if (!rows.length) {
      void vscode.window.showInformationMessage(
        '账本为空。可使用“资产账本：新增交易”录入股票或基金的买入、卖出、分红和费用。'
      );
      return;
    }
    const priced = items.filter((item) => item.marketValue !== null);
    const marketValue = this.currencyTotals(priced, 'marketValue');
    const totalPnl = this.currencyTotals(priced, 'totalPnl', true);
    const realized = this.currencyTotals(items, 'realizedPnl', true);
    const dividends = this.currencyTotals(items, 'dividends', true);
    const fees = this.currencyTotals(items, 'fees');
    const summary: AssetEntry = {
      label: `资产概览 · ${rows.length} 项 · ${this.ledger.all().length} 笔交易`,
      description: priced.length
        ? `市值 ${marketValue} · 总盈亏 ${totalPnl} · ${priced.length}/${rows.length} 项有有效报价`
        : '暂无有效报价，账本数据仍保存在本机',
      detail: `已实现 ${realized || '—'} · 分红 ${dividends || '—'} · 费用 ${fees || '—'} · 股票和基金按各自报价币种计算，不做汇率换算`,
      alwaysShow: true
    };
    const selected = await privateUI.showQuickPick<AssetEntry>([summary, ...rows], { title: '统一资产账本（本机）' });
    if (!selected?.code) return;
    if (selected.assetKind === 'stock')
      await vscode.commands.executeCommand('welove42.aShareTurnover.stocks.openChart', selected.code);
    else if (selected.assetKind === 'fund')
      await vscode.commands.executeCommand('welove42.aShareTurnover.funds.open', selected.code);
  }

  private async chooseAsset(title: string): Promise<{ kind: AssetKind; code: string } | undefined> {
    const selected = await privateUI.showQuickPick(this.legacyEntries(), { title, placeHolder: '选择自选股票或基金' });
    return selected?.assetKind && selected.code ? { kind: selected.assetKind, code: selected.code } : undefined;
  }

  private async askNumber(title: string, prompt: string, positive = true): Promise<number | undefined> {
    const value = await privateUI.showInputBox({
      title,
      prompt,
      validateInput: (text) => {
        const number = Number(text.trim());
        return Number.isFinite(number) && (positive ? number > 0 : number >= 0)
          ? undefined
          : positive
            ? '请输入大于 0 的数字'
            : '请输入不小于 0 的数字';
      }
    });
    if (value === undefined) return undefined;
    const number = Number(value.trim());
    return Number.isFinite(number) ? number : undefined;
  }

  async addTransaction() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    const asset = await this.chooseAsset('选择账本资产');
    if (!asset) return;
    const typePick = await privateUI.showQuickPick(
      (Object.keys(TRANSACTION_LABELS) as TransactionType[]).map((type) => ({ label: TRANSACTION_LABELS[type], type })),
      { title: `${this.assetName(asset.kind, asset.code)} · 交易类型` }
    );
    if (!typePick) return;
    const type = typePick.type as TransactionType;
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const date = await privateUI.showInputBox({
      title: `${TRANSACTION_LABELS[type]}日期`,
      value: today,
      prompt: '使用 YYYY-MM-DD，账本会按日期计算平均成本和已实现收益',
      validateInput: (value) => {
        const text = value.trim();
        if (!validDate(text)) return '请输入有效的 YYYY-MM-DD 日期';
        if (text > today) return '交易日期不能晚于今天';
        return undefined;
      }
    });
    if (date === undefined) return;
    const quantity =
      type === 'buy' || type === 'sell' ? await this.askNumber('交易数量', '股票填写股数，基金填写份额') : 0;
    if (quantity === undefined) return;
    const price =
      type === 'buy' || type === 'sell' ? await this.askNumber('成交单价', '填写每股或每份成交价格') : undefined;
    if ((type === 'buy' || type === 'sell') && price === undefined) return;
    const amount =
      type === 'dividend' || type === 'fee'
        ? await this.askNumber(type === 'dividend' ? '分红金额' : '费用金额', '填写现金金额')
        : undefined;
    if ((type === 'dividend' || type === 'fee') && amount === undefined) return;
    const fee =
      type === 'buy' || type === 'sell' ? await this.askNumber('交易费用（可选）', '取消表示 0', false) : undefined;
    const note = await privateUI.showInputBox({ title: '备注（可选）', prompt: '可记录券商、批次或分红说明' });
    let saved = false;
    try {
      await this.ledger.add({
        kind: asset.kind,
        code: asset.code,
        name: this.assetName(asset.kind, asset.code),
        type,
        date: date.trim(),
        quantity,
        price,
        amount,
        fee: fee || undefined,
        note: note || undefined
      });
      saved = true;
      await this.syncLegacy(asset.kind, asset.code);
      void vscode.window.showInformationMessage(
        `已记录${TRANSACTION_LABELS[type]}：${this.assetName(asset.kind, asset.code)}`
      );
    } catch (error) {
      void privateUI.showErrorMessage(
        saved
          ? `交易已保存，但旧版持仓显示同步失败：${error.message || '未知错误'}`
          : error.message || '账本交易保存失败'
      );
    }
  }

  async removeTransaction() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    const transactions = this.ledger.all();
    const selected = await privateUI.showQuickPick<TransactionPick>(
      transactions.map((item) => ({
        label: `${item.date} · ${TRANSACTION_LABELS[item.type]} · ${item.code}`,
        description: item.note || '',
        detail: item.type === 'buy' || item.type === 'sell' ? `${item.quantity} × ${item.price}` : `${item.amount}`,
        id: item.id,
        assetKind: item.kind,
        code: item.code,
        type: item.type
      })),
      { title: '删除账本交易' }
    );
    if (!selected) return;
    const confirm = await vscode.window.showWarningMessage(
      `删除 ${TRANSACTION_LABELS[selected.type]} ${selected.code} 的交易？删除后会重新计算持仓。`,
      '删除交易',
      '取消'
    );
    if (confirm !== '删除交易') return;
    let removed = false;
    try {
      await this.ledger.remove(selected.id);
      removed = true;
      await this.syncLegacy(selected.assetKind, selected.code);
      void vscode.window.showInformationMessage('账本交易已删除。');
    } catch (error) {
      void privateUI.showErrorMessage(
        removed
          ? `交易已删除，但旧版持仓显示同步失败：${error.message || '未知错误'}`
          : error.message || '账本交易删除失败'
      );
    }
  }

  async showHistory() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    const transactions = this.ledger.all();
    if (!transactions.length) {
      void vscode.window.showInformationMessage('账本还没有交易流水。');
      return;
    }
    await privateUI.showQuickPick(
      transactions.map((item) => ({
        label: `${item.date} · ${TRANSACTION_LABELS[item.type]} · ${this.assetName(item.kind, item.code)}`,
        description: `${item.kind === 'stock' ? 'A股' : '基金'} · ${item.code}${item.note ? ` · ${item.note}` : ''}`,
        detail:
          item.type === 'buy' || item.type === 'sell'
            ? `${item.quantity} × ${item.price}${item.fee ? ` · 费用 ${item.fee}` : ''}`
            : `${item.amount}`,
        alwaysShow: true
      })),
      { title: `账本交易流水（${transactions.length} 笔）` }
    );
  }

  async editTransaction() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    const transactions = this.ledger.all();
    const selected = await privateUI.showQuickPick<TransactionPick>(
      transactions.map((item) => ({
        label: `${item.date} · ${TRANSACTION_LABELS[item.type]} · ${item.code}`,
        description: item.note || '',
        detail: item.type === 'buy' || item.type === 'sell' ? `${item.quantity} × ${item.price}` : `${item.amount}`,
        id: item.id,
        assetKind: item.kind,
        code: item.code,
        type: item.type
      })),
      { title: '编辑账本交易' }
    );
    if (!selected) return;
    const original = transactions.find((item) => item.id === selected.id);
    if (!original) return;
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const date = await privateUI.showInputBox({
      title: '交易日期',
      value: original.date,
      validateInput: (value) => {
        const text = value.trim();
        if (!validDate(text)) return '请输入有效的 YYYY-MM-DD 日期';
        return text > today ? '交易日期不能晚于今天' : undefined;
      }
    });
    if (date === undefined) return;
    let quantity = original.quantity,
      price = original.price,
      amount = original.amount,
      fee = original.fee;
    if (original.type === 'buy' || original.type === 'sell') {
      const quantityText = await privateUI.showInputBox({ title: '交易数量', value: String(original.quantity) });
      if (quantityText === undefined) return;
      const priceText = await privateUI.showInputBox({ title: '成交单价', value: String(original.price) });
      if (priceText === undefined) return;
      quantity = Number(quantityText.trim());
      price = Number(priceText.trim());
      const feeText = await privateUI.showInputBox({
        title: '交易费用（可选）',
        value: original.fee === undefined ? '' : String(original.fee)
      });
      if (feeText === undefined) return;
      fee = feeText.trim() ? Number(feeText.trim()) : undefined;
    } else {
      const amountText = await privateUI.showInputBox({
        title: original.type === 'dividend' ? '分红金额' : '费用金额',
        value: String(original.amount)
      });
      if (amountText === undefined) return;
      amount = Number(amountText.trim());
    }
    const note = await privateUI.showInputBox({ title: '备注（可选）', value: original.note || '' });
    if (note === undefined) return;
    const replacement: AssetTransaction = {
      ...original,
      date: date.trim(),
      quantity,
      price,
      amount,
      fee,
      note: note.trim() || undefined
    };
    if (
      !Number.isFinite(quantity) ||
      !Number.isFinite(price ?? amount) ||
      (fee !== undefined && !Number.isFinite(fee))
    ) {
      void privateUI.showErrorMessage('交易字段必须是有效数字');
      return;
    }
    let saved = false;
    try {
      await this.ledger.replace(transactions.map((item) => (item.id === original.id ? replacement : item)));
      saved = true;
      await this.syncLegacy(original.kind, original.code);
      void vscode.window.showInformationMessage('账本交易已更新。');
    } catch (error) {
      void privateUI.showErrorMessage(
        saved
          ? `交易已更新，但旧版持仓显示同步失败：${error?.message || '未知错误'}`
          : error?.message || '账本交易更新失败'
      );
    }
  }

  async exportJSON() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    try {
      const uri = await vscode.window.showSaveDialog({
        saveLabel: '导出账本',
        filters: { JSON: ['json'] }
      });
      if (!uri) return;
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(this.ledger.exportJSON()));
      void vscode.window.showInformationMessage('资产账本已导出。');
    } catch (error) {
      void privateUI.showErrorMessage(error?.message || '账本导出失败');
    }
  }

  async importJSON() {
    if (this.disposed || privateUI.isHidden()) return;
    await this.ready;
    let replaced = false;
    try {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        filters: { JSON: ['json'] },
        openLabel: '导入账本'
      });
      if (!uris?.length) return;
      const bytes = await vscode.workspace.fs.readFile(uris[0]);
      const parsed = AssetLedger.parseJSON(new TextDecoder().decode(bytes));
      const assetCount = summarizeLedger(parsed).length;
      const confirm = await vscode.window.showWarningMessage(
        `导入文件包含 ${parsed.length} 笔、${assetCount} 项资产，将替换现有 ${this.ledger.all().length} 笔交易，继续吗？`,
        '导入并替换',
        '取消'
      );
      if (confirm !== '导入并替换') return;
      const previous = this.ledger.all();
      await this.ledger.replace(parsed);
      replaced = true;
      const affected = new Map<string, { kind: AssetKind; code: string }>();
      for (const item of [...previous, ...parsed])
        affected.set(`${item.kind}:${item.code}`, { kind: item.kind, code: item.code });
      for (const item of affected.values()) await this.syncLegacy(item.kind, item.code);
      void vscode.window.showInformationMessage(`已导入 ${parsed.length} 笔账本交易。`);
    } catch (error) {
      const message = error?.message || '未知错误';
      void privateUI.showErrorMessage(
        replaced ? `账本已导入，但旧版持仓显示同步失败：${message}` : `账本导入失败，原账本未修改：${message}`
      );
    }
  }

  dispose() {
    this.disposed = true;
  }
}

export { AssetLedgerController };
