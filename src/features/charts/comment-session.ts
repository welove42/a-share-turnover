import {
  supportsStockComments,
  type StockComment,
  type StockCommentProvider,
  type StockCommentsResult
} from './comments';

type CommentResult = StockCommentsResult & { status: 'ready' | 'error' };
interface CommentUpdate {
  type: 'comments';
  symbol: string;
  enabled: boolean;
  supported: boolean;
  status: 'idle' | 'loading' | CommentResult['status'];
  items: StockComment[];
  unavailable: string[];
  notice?: string;
}

/** 每个行情页面独立缓存讨论；切换标的、关闭弹幕或隐藏页面时取消当前请求。 */
export class ChartComments {
  private pending?: { symbol: string; abort: AbortController };
  private cache = new Map<string, CommentResult & { expires: number }>();

  constructor(
    private provider: Pick<StockCommentProvider, 'load'>,
    private now: () => Date,
    private supports = supportsStockComments
  ) {}

  cancel() {
    this.pending?.abort.abort();
    this.pending = undefined;
  }

  async show(symbol: string, enabled: boolean, send: (message: CommentUpdate) => void) {
    const supported = this.supports(symbol);
    const publish = (
      status: CommentUpdate['status'],
      items: StockComment[] = [],
      unavailable: string[] = [],
      notice?: string
    ) => send({ type: 'comments', symbol, enabled, supported, status, items, unavailable, notice });
    if (!enabled || !supported) {
      this.cancel();
      publish('idle');
      return;
    }
    if (this.pending?.symbol === symbol) return;
    this.cancel();
    const cached = this.cache.get(symbol);
    if (cached && this.now().getTime() < cached.expires) {
      publish(cached.status, cached.items, cached.unavailable, cached.notice);
      return;
    }
    const abort = new AbortController();
    this.pending = { symbol, abort };
    publish('loading');
    let result: CommentResult;
    try {
      const batch = await this.provider.load(symbol, abort.signal, (items) => {
        if (!abort.signal.aborted) publish('loading', items);
      });
      result = { status: 'ready', ...batch };
    } catch {
      result = { status: 'error', items: [], unavailable: [] };
    }
    if (abort.signal.aborted) return;
    this.pending = undefined;
    this.cache.delete(symbol);
    this.cache.set(symbol, {
      ...result,
      expires: this.now().getTime() + (result.status === 'ready' ? 60_000 : 30_000)
    });
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    publish(result.status, result.items, result.unavailable, result.notice);
  }
}
