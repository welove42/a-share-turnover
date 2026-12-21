import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const LEDGER_KEY = 'assetLedgerV1';
export const LEDGER_VERSION = 1;
export const MAX_TRANSACTIONS = 10000;
export type AssetKind = 'stock' | 'fund';
export type TransactionType = 'buy' | 'sell' | 'dividend' | 'fee' | 'adjust';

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
const TYPES = new Set<TransactionType>(['buy', 'sell', 'dividend', 'fee', 'adjust']);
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
export function todayBeijing(): string {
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
  } else if (item.type === 'adjust') {
    if (
      item.price !== undefined ||
      item.fee !== undefined ||
      !nonNegative(item.amount) ||
      item.amount > 1e27 ||
      (item.quantity === 0) !== (item.amount === 0)
    )
      throw new Error('持仓调整需要相符的数量和总成本');
  } else if (item.quantity !== 0) throw new Error('分红或费用交易数量必须为零');
  if (item.type === 'dividend' || item.type === 'fee') {
    if (!positive(item.amount) || item.amount > 1e15) throw new Error('分红或费用需要有效金额');
    if (item.price !== undefined || item.fee !== undefined) throw new Error('分红或费用交易不能填写买卖字段');
  } else if (item.type !== 'adjust' && item.amount !== undefined) throw new Error('买卖交易不能填写现金金额');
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
    if (item.type === 'adjust') {
      // 侧栏或同步带来的余额校正没有成交价，不能虚构买卖和已实现收益。
      quantity = item.quantity;
      costBasis = item.amount!;
    } else if (item.type === 'buy') {
      const fee = item.fee || 0;
      quantity += item.quantity;
      costBasis += transactionValue(item) + fee;
      fees += fee;
    } else if (item.type === 'sell') {
      const fee = item.fee || 0;
      if (item.quantity > quantity + 1e-9) throw new Error(`卖出数量超过持仓：${item.code}`);
      const average = quantity > 0 ? costBasis / quantity : 0;
      quantity -= item.quantity;
      costBasis = Math.abs(quantity) < 1e-9 ? 0 : costBasis - average * item.quantity;
      if (Math.abs(quantity) < 1e-9) quantity = 0;
      realizedPnl += transactionValue(item) - fee - average * item.quantity;
      fees += fee;
    } else if (item.type === 'dividend') dividends += item.amount || 0;
    else {
      fees += item.amount || 0;
      realizedPnl -= item.amount || 0;
    }
  }
  if (Math.abs(quantity) < 1e-9) quantity = 0;
  if (quantity === 0) costBasis = 0;
  const validQuote = quote && positive(quote.price),
    marketValue = quantity === 0 ? 0 : validQuote ? quantity * (quote.price as number) : null;
  const averageCost = quantity > 0 ? costBasis / quantity : null,
    unrealizedPnl = quantity === 0 ? 0 : marketValue === null ? null : marketValue - costBasis;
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

export function validateTransactions(input: unknown): AssetTransaction[] {
  const raw = Array.isArray(input)
    ? input
    : (input as any)?.version === LEDGER_VERSION
      ? (input as any).transactions
      : null;
  if (!Array.isArray(raw)) throw new Error('账本版本不受支持');
  if (raw.length > MAX_TRANSACTIONS) throw new Error('账本交易数量已达上限');
  const ids = new Set<string>(),
    today = todayBeijing();
  const next = raw
    .map((row) => {
      const item = normalizeTransaction(row);
      if (ids.has(item.id)) throw new Error('账本交易 ID 重复：' + item.id);
      ids.add(item.id);
      if (item.date > today) throw new Error('账本不支持未来交易');
      return item;
    })
    .sort(compareTransactions);
  for (const asset of summarizeLedger(next)) {
    if (asset.quantity > 0 && (!positive(asset.averageCost) || !positive(asset.costBasis)))
      throw new Error('持仓成本无效');
    if (asset.kind === 'fund' && (asset.quantity > 1e12 || asset.costBasis > 1e12))
      throw new Error('基金持仓份额和成本不能超过 1 万亿');
  }
  return next;
}

export class AssetLedger {
  private transactions: AssetTransaction[];
  private write: Promise<void> = Promise.resolve();
  private pending: string[];
  private saved: unknown;
  revision = 0;

  constructor(
    private readonly state: {
      get<T>(key: string, fallback?: T): T;
      update(key: string, value: unknown): Thenable<void>;
    }
  ) {
    const raw: any = state.get(LEDGER_KEY, []);
    this.saved = raw;
    this.transactions = normalizeTransactions(raw);
    this.pending = Array.isArray(raw?.pending)
      ? raw.pending.filter((k: unknown) => typeof k === 'string' && /^(stock:(sh|sz|bj)\d{6}|fund:\d{6})$/.test(k))
      : [];
  }
  all() {
    return this.transactions.map((row) => ({ ...row }));
  }
  pendingMirrors() {
    return [...this.pending];
  }
  // Writes run in order. Only expose a new snapshot once the complete history has been validated and saved.
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const job = this.write.then(run);
    this.write = job.then(
      () => {},
      () => {}
    );
    return job;
  }
  private async persist(next: AssetTransaction[], pending: string[]) {
    const snapshot = pending.length ? { version: LEDGER_VERSION, transactions: next, pending } : next;
    if (!isDeepStrictEqual(this.state.get(LEDGER_KEY, []), this.saved))
      throw new Error('其他窗口已修改账本，请重新加载窗口后再操作。');
    await this.state.update(LEDGER_KEY, snapshot);
    this.saved = snapshot;
    this.pending = pending;
    this.transactions = next;
  }
  async acknowledge() {
    return this.enqueue(async () => {
      if (this.pending.length) await this.persist(this.transactions, []);
    });
  }
  private async commit(input: unknown, mirror: string[]) {
    const next = validateTransactions(input);
    await this.persist(next, [...new Set([...this.pending, ...mirror])]);
    this.revision++;
  }
  add(input: Omit<AssetTransaction, 'id'> & { id?: string }, mirror: string[] = []): Promise<AssetTransaction> {
    return this.enqueue(async () => {
      const createdAt = this.transactions.reduce((v, i) => Math.max(v, (i.createdAt || 0) + 1), Date.now());
      const item = normalizeTransaction({ ...input, id: input.id || randomUUID(), createdAt });
      await this.commit([...this.transactions, item], mirror);
      return { ...item };
    });
  }
  replace(input: unknown, mirror: string[] = []) {
    return this.enqueue(() => this.commit(input, mirror));
  }
  edit(item: AssetTransaction, mirror: string[] = []) {
    return this.enqueue(async () => {
      const existing = this.transactions.find((x) => x.id === item.id);
      if (!existing || existing.code !== item.code || existing.kind !== item.kind || existing.type !== item.type)
        throw new Error('原交易已改变，请重新选择');
      await this.commit(
        this.transactions.map((row) => (row.id === item.id ? { ...item, createdAt: row.createdAt } : row)),
        mirror
      );
    });
  }
  remove(id: string, mirror: string[] = []) {
    return this.enqueue(async () => {
      if (!this.transactions.some((row) => row.id === id)) throw new Error('找不到这笔交易');
      await this.commit(
        this.transactions.filter((row) => row.id !== id),
        mirror
      );
    });
  }
  exportJSON() {
    return JSON.stringify({ version: LEDGER_VERSION, transactions: this.transactions }, null, 2);
  }
  static parseJSON(text: string): AssetTransaction[] {
    if (typeof text !== 'string' || text.length > 16_000_000) throw new Error('账本文件过大或格式无效');
    let value: any;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('账本 JSON 格式无效');
    }
    if (value?.version !== LEDGER_VERSION || !Array.isArray(value.transactions)) throw new Error('账本版本不受支持');
    return validateTransactions(value);
  }
}
export { assertTransaction, finite, positive, nonNegative, validDate, validCode };
