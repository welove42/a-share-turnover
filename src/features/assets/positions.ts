import { randomUUID } from 'node:crypto';
import {
  AssetLedger,
  type AssetKind,
  type AssetSummary,
  type AssetTransaction,
  migrateLegacyHoldings,
  summarizeLedger,
  todayBeijing
} from '../ledger/model';
import type { StockHoldings } from '../watchlist/holdings';
import type { FundsController } from '../funds/controller';

type Balance = { shares: number; cost: number };
type Stocks = { holdings: StockHoldings; publish(structural: boolean): void };
type Funds = Pick<
  FundsController,
  'holdings' | 'restoreSyncedHoldings' | 'applyLedgerHoldings' | 'onHoldingChange' | 'holdingWasCleared'
>;
export function assetKey(row: { kind: AssetKind; code: string }) {
  return row.kind + ':' + row.code;
}
function close(a: number, b: number) {
  return Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b));
}
function same(row: AssetSummary | undefined, position: Balance | null) {
  if (!position) return !row?.quantity;
  return (
    !!row &&
    close(row.quantity, position.shares) &&
    close(row.kind === 'stock' ? row.averageCost || 0 : row.costBasis, position.cost)
  );
}
function adjustment(kind: AssetKind, code: string, position: Balance | null, row?: AssetSummary) {
  return {
    kind,
    code,
    type: 'adjust' as const,
    date: todayBeijing(),
    quantity: position?.shares || 0,
    currency: row?.currency,
    amount: position ? (kind === 'fund' ? position.cost : position.shares * position.cost) : 0
  };
}

/** Only fund balances participate in the existing VS Code sync. Ledger history stays local. */
export class LedgerPositions {
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  constructor(
    private ledger: AssetLedger,
    private stocks: Stocks,
    private funds: Funds,
    private changed: () => void
  ) {
    stocks.holdings.onChange = (code, p) => this.adjust('stock', code, p);
    funds.onHoldingChange = (code, p) => this.adjust('fund', code, p);
  }
  private run(work: () => Promise<void>) {
    const job = this.queue.then(async () => {
      if (this.disposed) return;
      const revision = this.ledger.revision;
      try {
        await work();
      } finally {
        if (this.ledger.revision !== revision) this.changed();
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }
  /** Retry unfinished projections before accepting new balances, including after a restart. */
  private async project() {
    const keys = this.ledger.pendingMirrors();
    if (!keys.length) return;
    const rows = new Map(summarizeLedger(this.ledger.all()).map((item) => [assetKey(item), item]));
    const stocks: Record<string, Balance | null> = {},
      funds: Record<string, Balance | null> = {};
    for (const key of keys) {
      const [kind, code] = key.split(':'),
        row = rows.get(key);
      if (kind === 'stock') stocks[code] = row?.quantity ? { shares: row.quantity, cost: row.averageCost! } : null;
      else funds[code] = row?.quantity ? { shares: row.quantity, cost: row.costBasis } : null;
    }
    try {
      if (Object.keys(stocks).length) {
        await this.stocks.holdings.apply(stocks);
        this.stocks.publish(true);
      }
      if (Object.keys(funds).length) await this.funds.applyLedgerHoldings(funds);
      await this.ledger.acknowledge();
    } catch {
      throw new Error('账本已保存，持仓同步尚未完成。请刷新账本重试，不要重复记账。');
    }
  }
  mutate(write: () => Promise<unknown>) {
    return this.run(async () => {
      await this.project();
      await write();
      await this.project();
    });
  }
  private adjust(kind: AssetKind, code: string, position: Balance | null) {
    return this.mutate(async () => {
      const key = kind + ':' + code,
        row = summarizeLedger(this.ledger.all()).find((r) => assetKey(r) === key);
      if (same(row, position)) return;
      await this.ledger.add({ ...adjustment(kind, code, position, row), note: '侧栏持仓调整' }, [key]);
    });
  }
  private initialized = false;
  reconcile(initial = false) {
    return this.run(async () => {
      await this.project();
      await this.funds.restoreSyncedHoldings();
      const current = this.ledger.all(),
        rows = summarizeLedger(current);
      const existing = new Map(rows.map((r) => [assetKey(r), r]));
      const positions = this.funds.holdings;
      const includeStocks = initial || !this.initialized;
      const oldStocks = includeStocks ? this.stocks.holdings.entries() : [];
      const additions: AssetTransaction[] = migrateLegacyHoldings(
        Object.fromEntries(oldStocks.filter(([code]) => !existing.has('stock:' + code))),
        Object.fromEntries(Object.entries(positions).filter(([code]) => !existing.has('fund:' + code)))
      );
      const repair: string[] = [];
      let seq = current.reduce((n, t) => Math.max(n, (t.createdAt || 0) + 1), Date.now());
      for (const row of rows) {
        if (row.kind === 'stock' && !includeStocks) continue;
        const balance = row.kind === 'stock' ? this.stocks.holdings.get(row.code) : positions[row.code];
        if (same(row, balance || null)) continue;
        // Missing local data is not a sell. Only explicit fund tombstones clear a position.
        if (!balance && (row.kind === 'stock' || !this.funds.holdingWasCleared(row.code))) {
          repair.push(assetKey(row));
          continue;
        }
        additions.push({
          ...adjustment(row.kind, row.code, balance || null, row),
          id: randomUUID(),
          createdAt: seq++,
          note: row.kind === 'fund' ? '同步基金持仓' : '原持仓校正'
        });
      }
      if (additions.length || repair.length) {
        await this.ledger.replace([...current, ...additions], repair);
        await this.project();
      }
      this.initialized = true;
    });
  }
  dispose() {
    this.disposed = true;
    this.stocks.holdings.onChange = undefined;
    this.funds.onHoldingChange = undefined;
  }
}
