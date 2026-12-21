import type { StockQuote } from '../../shared/types';

/** 股票持仓只保存在 VS Code 的 globalState，不写入 settings 或发送给行情接口。 */
export const HOLDINGS_KEY = 'stockHoldingsV1';
export const MAX_HOLDINGS = 10000;

export interface StockHolding {
  /** 实际持有股数，允许非整数以兼容碎股或模拟仓位。 */
  shares: number;
  /** 每股平均成本，单位为报价币种。 */
  cost: number;
  updatedAt?: string;
}

export interface HoldingMetrics {
  marketValue: number;
  profitLoss: number;
  returnPct: number | null;
  dayProfitLoss: number | null;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validSymbol(value: unknown): value is string {
  return typeof value === 'string' && /^(?:sh|sz|bj)\d{6}$/.test(value);
}

/** 清洗 globalState 中的持仓，坏数据不会进入计算或 UI。 */
export function normalizeHoldings(value: unknown): Record<string, StockHolding> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, StockHolding> = {};
  let count = 0;
  for (const [symbol, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!validSymbol(symbol) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const shares = (raw as any).shares,
      cost = (raw as any).cost;
    if (!finitePositive(shares) || !finitePositive(cost)) continue;
    result[symbol] = {
      shares,
      cost,
      ...(typeof (raw as any).updatedAt === 'string' ? { updatedAt: (raw as any).updatedAt.slice(0, 40) } : {})
    };
    if (++count >= MAX_HOLDINGS) break;
  }
  return result;
}

export function holdingMetrics(
  holding: StockHolding,
  quote: Pick<StockQuote, 'price' | 'delta'>
): HoldingMetrics | null {
  if (!finitePositive(holding.shares) || !finitePositive(holding.cost) || !finitePositive(quote.price)) return null;
  const marketValue = holding.shares * quote.price,
    profitLoss = holding.shares * (quote.price - holding.cost),
    returnPct = holding.cost > 0 ? (quote.price / holding.cost - 1) * 100 : null,
    dayProfitLoss =
      typeof quote.delta === 'number' && Number.isFinite(quote.delta) ? holding.shares * quote.delta : null;
  return { marketValue, profitLoss, returnPct, dayProfitLoss };
}

export function signedMoney(value: number | null, fractionDigits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(fractionDigits)}`;
}

export function percent(value: number | null, fractionDigits = 2): string {
  return value === null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(fractionDigits)}%`;
}

export class StockHoldings {
  private values: Record<string, StockHolding>;

  constructor(
    private readonly state: {
      get<T>(key: string, defaultValue?: T): T;
      update(key: string, value: unknown): Thenable<void>;
    }
  ) {
    this.values = normalizeHoldings(state.get(HOLDINGS_KEY, {}));
  }

  get(symbol: string): StockHolding | undefined {
    const item = this.values[symbol];
    return item ? { ...item } : undefined;
  }

  entries(): Array<[string, StockHolding]> {
    return Object.entries(this.values).map(([symbol, item]) => [symbol, { ...item }]);
  }

  onChange?: (symbol: string, holding: StockHolding | null) => Promise<void>;

  async set(symbol: string, holding: StockHolding | null): Promise<void> {
    if (!validSymbol(symbol)) throw new Error('无效的股票代码');
    if (holding !== null && !normalizeHoldings({ [symbol]: holding })[symbol])
      throw new Error('持仓股数和成本必须为大于 0 的数字');
    if (this.onChange) return this.onChange(symbol, holding);
    return this.apply({ [symbol]: holding });
  }
  async apply(positions: Record<string, StockHolding | null>) {
    const next = { ...this.values };
    for (const [symbol, holding] of Object.entries(positions)) {
      if (!validSymbol(symbol)) throw new Error('无效的股票代码');
      if (!holding) delete next[symbol];
      else {
        const normalized = normalizeHoldings({ [symbol]: holding })[symbol];
        if (!normalized) throw new Error('持仓股数和成本必须为大于 0 的数字');
        next[symbol] = { ...normalized, updatedAt: new Date().toISOString() };
      }
    }
    if (Object.keys(next).length > MAX_HOLDINGS) throw new Error('持仓数量超出上限');
    await this.state.update(HOLDINGS_KEY, next);
    this.values = next;
  }
}

export { finitePositive, validSymbol };
