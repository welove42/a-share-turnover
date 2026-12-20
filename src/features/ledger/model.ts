import { randomUUID } from 'node:crypto';

export const LEDGER_KEY = 'assetLedgerV1';
export const LEDGER_VERSION = 1;
export const MAX_TRANSACTIONS = 10000;
export type AssetKind = 'stock' | 'fund';
export type TransactionType = 'buy' | 'sell' | 'dividend' | 'fee';

export interface AssetRef {
  kind: AssetKind;
  code: string;
  name?: string;
  currency?: string;
}
export interface AssetTransaction extends AssetRef {
  id: string;
  type: TransactionType;
  date: string;
  quantity: number;
  price?: number;
  amount?: number;
  fee?: number;
  note?: string;
  /** Creation order makes same-day transactions deterministic. */
  createdAt?: number;
}
export interface AssetSummary extends AssetRef {
  quantity: number;
  costBasis: number;
  averageCost: number | null;
  marketValue: number | null;
  realizedPnl: number;
  unrealizedPnl: number | null;
  dividends: number;
  fees: number;
  totalPnl: number | null;
  transactionCount: number;
}

const ASSET_CODE = { stock: /^(?:sh|sz|bj)\d{6}$/, fund: /^\d{6}$/ } as const;
const TYPES = new Set<TransactionType>(['buy', 'sell', 'dividend', 'fee']);
const CURRENCIES = /^[A-Za-z]{3}$/;
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}
function nonNegative(value: unknown): value is number {
  return finite(value) && value >= 0;
}
function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function validCode(kind: AssetKind, code: unknown): code is string {
  return typeof code === 'string' && ASSET_CODE[kind].test(code);
}
function todayBeijing(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function cleanText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u001f<>]/.test(value)
    ? value.trim()
    : undefined;
}
function assertTransaction(value: unknown): asserts value is AssetTransaction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('账本交易必须是对象');
  const item = value as Partial<AssetTransaction>;
  if (item.kind !== 'stock' && item.kind !== 'fund') throw new Error('账本资产类型无效');
  if (!validCode(item.kind, item.code)) throw new Error('账本资产代码无效');
  if (typeof item.id !== 'string' || !/^[\w-]{1,96}$/.test(item.id)) throw new Error('账本交易 ID 无效');
  if (!TYPES.has(item.type as TransactionType)) throw new Error('账本交易类型无效');
  if (!validDate(item.date)) throw new Error('账本交易日期无效');
  if (!nonNegative(item.quantity) || item.quantity > 1e12) throw new Error('账本交易数量无效');
  if (item.type === 'buy' || item.type === 'sell') {
    if (!positive(item.quantity) || !positive(item.price) || item.price > 1e15)
      throw new Error('买卖交易需要有效数量和价格');
  } else if (item.quantity !== 0) throw new Error('分红或费用交易数量必须为零');
  if (item.type === 'dividend' || item.type === 'fee') {
    if (!positive(item.amount) || item.amount > 1e15) throw new Error('分红或费用需要有效金额');
    if (item.price !== undefined || item.fee !== undefined) throw new Error('分红或费用交易不能填写买卖字段');
  } else if (item.amount !== undefined) throw new Error('买卖交易不能填写现金金额');
  if (item.fee !== undefined && (!nonNegative(item.fee) || item.fee > 1e15)) throw new Error('交易费用无效');
  if (item.currency !== undefined && (typeof item.currency !== 'string' || !CURRENCIES.test(item.currency)))
    throw new Error('账本币种必须是三位字母');
  if (item.createdAt !== undefined && (!Number.isSafeInteger(item.createdAt) || item.createdAt < 0))
    throw new Error('账本创建时间无效');
}
export function normalizeTransaction(value: unknown): AssetTransaction {
  assertTransaction(value);
  const item = value as AssetTransaction;
  return {
    kind: item.kind,
    code: item.code,
    id: item.id,
    type: item.type,
    date: item.date,
    quantity: item.quantity,
    ...(item.price === undefined ? {} : { price: item.price }),
    ...(item.amount === undefined ? {} : { amount: item.amount }),
    ...(item.fee === undefined ? {} : { fee: item.fee }),
    ...(cleanText(item.name, 200) ? { name: cleanText(item.name, 200) } : {}),
    ...(item.currency ? { currency: item.currency.toUpperCase() } : {}),
    ...(cleanText(item.note, 500) ? { note: cleanText(item.note, 500) } : {}),
    ...(item.createdAt === undefined ? {} : { createdAt: item.createdAt })
  };
}
function compareTransactions(a: AssetTransaction, b: AssetTransaction): number {
  return a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0) || a.id.localeCompare(b.id);
}
export function normalizeTransactions(value: unknown): AssetTransaction[] {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && (value as any).version === LEDGER_VERSION
      ? (value as any).transactions
      : undefined;
  if (!Array.isArray(raw)) return [];
  const result: AssetTransaction[] = [],
    ids = new Set<string>();
  for (const item of raw) {
    try {
      const transaction = normalizeTransaction(item);
      if (ids.has(transaction.id)) continue;
      ids.add(transaction.id);
      result.push(transaction);
      if (result.length >= MAX_TRANSACTIONS) break;
    } catch {
      /* ignore malformed rows */
    }
  }
  return result.sort(compareTransactions);
}
function syntheticId(kind: AssetKind, code: string): string {
  return `legacy-${kind}-${code}`;
}
/** Convert the existing average-cost records into one synthetic opening buy. */
export function migrateLegacyHoldings(stocks: unknown, funds: unknown, date = todayBeijing()): AssetTransaction[] {
  if (!validDate(date)) throw new Error('迁移日期无效');
  const output: AssetTransaction[] = [];
  if (stocks && typeof stocks === 'object' && !Array.isArray(stocks))
    for (const [code, raw] of Object.entries(stocks)) {
      const item = raw as any;
      if (!validCode('stock', code) || !positive(item?.shares) || !positive(item?.cost)) continue;
      output.push(
        normalizeTransaction({
          id: syntheticId('stock', code),
          kind: 'stock',
          code,
          type: 'buy',
          date,
          quantity: item.shares,
          price: item.cost
        })
      );
    }
  if (funds && typeof funds === 'object' && !Array.isArray(funds))
    for (const [code, raw] of Object.entries(funds)) {
      const item = raw as any;
      if (!validCode('fund', code) || !positive(item?.shares) || !positive(item?.cost)) continue;
      output.push(
        normalizeTransaction({
          id: syntheticId('fund', code),
          kind: 'fund',
          code,
          type: 'buy',
          date,
          quantity: item.shares,
          price: item.cost / item.shares
        })
      );
    }
  return output.sort((a, b) => a.id.localeCompare(b.id));
}
function transactionValue(item: AssetTransaction): number {
  return item.quantity * (item.price || 0);
}
/** Calculate average-cost accounting for one asset. */
export function summarizeAsset(
  transactions: readonly AssetTransaction[],
  quote?: { price?: number | null }
): AssetSummary | null {
  if (!transactions.length) return null;
  const first = transactions[0];
  const currencies = new Set(transactions.map((item) => item.currency || 'CNY'));
  if (currencies.size > 1) throw new Error(`同一资产不能混用多个币种：${first.code}`);
  let quantity = 0,
    costBasis = 0,
    realizedPnl = 0,
    dividends = 0,
    fees = 0;
  for (const item of [...transactions].sort(compareTransactions)) {
    if (item.type === 'buy') {
      const fee = item.fee || 0;
      quantity += item.quantity;
      costBasis += transactionValue(item) + fee;
      fees += fee;
    } else if (item.type === 'sell') {
      const fee = item.fee || 0;
      if (item.quantity > quantity + 1e-9) throw new Error(`卖出数量超过持仓：${item.code}`);
      const average = quantity > 0 ? costBasis / quantity : 0;
      quantity -= item.quantity;
      costBasis -= average * item.quantity;
      realizedPnl += transactionValue(item) - fee - average * item.quantity;
      fees += fee;
    } else if (item.type === 'dividend') dividends += item.amount || 0;
    else {
      fees += item.amount || 0;
      realizedPnl -= item.amount || 0;
    }
  }
  if (Math.abs(quantity) < 1e-9) quantity = 0;
  if (Math.abs(costBasis) < 1e-8) costBasis = 0;
  const validQuote = quote && positive(quote.price),
    marketValue = validQuote ? quantity * (quote.price as number) : null;
  const averageCost = quantity > 0 ? costBasis / quantity : null,
    unrealizedPnl = marketValue === null ? null : marketValue - costBasis;
  const totalPnl = unrealizedPnl === null ? null : realizedPnl + unrealizedPnl + dividends;
  return {
    kind: first.kind,
    code: first.code,
    name: first.name,
    currency: first.currency,
    quantity,
    costBasis,
    averageCost,
    marketValue,
    realizedPnl,
    unrealizedPnl,
    dividends,
    fees,
    totalPnl,
    transactionCount: transactions.length
  };
}
export function summarizeLedger(
  transactions: readonly AssetTransaction[],
  quotes: Record<string, { price?: number | null }> = {}
): AssetSummary[] {
  const groups = new Map<string, AssetTransaction[]>();
  for (const item of transactions) {
    const key = `${item.kind}:${item.code}`,
      list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.values()]
    .map((items) => summarizeAsset(items, quotes[`${items[0].kind}:${items[0].code}`]))
    .filter((item): item is AssetSummary => Boolean(item));
}
export class AssetLedger {
  private transactions: AssetTransaction[];
  private write: Promise<void> = Promise.resolve();
  private lastCreatedAt = 0;
  constructor(
    private readonly state: {
      get<T>(key: string, fallback?: T): T;
      update(key: string, value: unknown): Thenable<void>;
    }
  ) {
    this.transactions = normalizeTransactions(state.get(LEDGER_KEY, []));
    this.lastCreatedAt = this.transactions.reduce((max, item) => Math.max(max, item.createdAt || 0), 0);
  }
  all(): AssetTransaction[] {
    return this.transactions.map((item) => ({ ...item }));
  }
  async add(input: Omit<AssetTransaction, 'id'> & { id?: string }): Promise<AssetTransaction> {
    const nextCreatedAt = Math.max(Date.now(), this.lastCreatedAt + 1);
    if (!Number.isSafeInteger(nextCreatedAt)) throw new Error('账本交易创建序号已耗尽');
    this.lastCreatedAt = nextCreatedAt;
    const item = normalizeTransaction({
      ...input,
      id: input.id || randomUUID().replace(/-/g, ''),
      createdAt: this.lastCreatedAt
    });
    if (item.date > todayBeijing()) throw new Error('账本不能记录未来交易');
    if (this.transactions.some((row) => row.id === item.id)) throw new Error('账本交易 ID 已存在');
    if (this.transactions.length >= MAX_TRANSACTIONS) throw new Error('账本交易数量已达上限');
    const next = [...this.transactions, item].sort(compareTransactions);
    summarizeLedger(next);
    const previous = this.transactions;
    this.transactions = next;
    try {
      await this.persist();
    } catch (error) {
      if (this.transactions === next) this.transactions = previous;
      throw error;
    }
    return { ...item };
  }
  async replace(input: unknown): Promise<void> {
    const next = normalizeTransactions(input);
    summarizeLedger(next);
    const previous = this.transactions;
    const previousCreatedAt = this.lastCreatedAt;
    const nextCreatedAt = next.reduce((max, item) => Math.max(max, item.createdAt || 0), 0);
    this.transactions = next;
    this.lastCreatedAt = Math.max(this.lastCreatedAt, nextCreatedAt);
    try {
      await this.persist();
    } catch (error) {
      if (this.transactions === next) {
        this.transactions = previous;
        this.lastCreatedAt = previousCreatedAt;
      }
      throw error;
    }
  }
  async remove(id: string): Promise<void> {
    if (!this.transactions.some((item) => item.id === id)) return;
    const previous = this.transactions;
    const next = this.transactions.filter((item) => item.id !== id);
    this.transactions = next;
    try {
      await this.persist();
    } catch (error) {
      if (this.transactions === next) this.transactions = previous;
      throw error;
    }
  }
  exportJSON(): string {
    return JSON.stringify({ version: LEDGER_VERSION, transactions: this.transactions }, null, 2);
  }
  static parseJSON(text: string): AssetTransaction[] {
    if (typeof text !== 'string' || text.length > 2_000_000) throw new Error('账本文件过大或格式无效');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('账本 JSON 格式无效');
    }
    if (
      !value ||
      typeof value !== 'object' ||
      (value as any).version !== LEDGER_VERSION ||
      !Array.isArray((value as any).transactions)
    )
      throw new Error('账本版本不受支持');
    const raw = (value as any).transactions as unknown[];
    if (raw.length > MAX_TRANSACTIONS) throw new Error('账本交易数量已达上限');
    const ids = new Set<string>(),
      next: AssetTransaction[] = [];
    for (const item of raw) {
      const transaction = normalizeTransaction(item);
      if (ids.has(transaction.id)) throw new Error(`账本交易 ID 重复：${transaction.id}`);
      ids.add(transaction.id);
      if (transaction.date > todayBeijing()) throw new Error('账本不能导入未来交易');
      next.push(transaction);
    }
    next.sort(compareTransactions);
    summarizeLedger(next);
    return next;
  }
  private persist() {
    const snapshot = this.transactions.map((item) => ({ ...item }));
    this.write = this.write.catch(() => {}).then(() => this.state.update(LEDGER_KEY, snapshot));
    return this.write;
  }
}
export { assertTransaction, finite, positive, nonNegative, validDate, validCode };
