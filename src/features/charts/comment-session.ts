import { supportsStockComments, type StockComment, type StockCommentProvider } from './comments';

type CommentResult = { status: 'ready' | 'error'; items: StockComment[] };
interface CommentUpdate {
  type: 'comments';
  symbol: string;
  enabled: boolean;
  supported: boolean;
  status: 'idle' | 'loading' | CommentResult['status'];
  items: StockComment[];
}

/** 个股详情共用一个标签页。只在打开、恢复可见或打开弹幕时查询。 */
export class ChartComments {
  private pending?: { symbol: string; abort: AbortController };
  private cache = new Map<string, CommentResult & { expires: number }>();

  constructor(
    private provider: Pick<StockCommentProvider, 'load'>,
    private now: () => Date
  ) {}

  cancel() {
    this.pending?.abort.abort();
    this.pending = undefined;
  }

  async show(symbol: string, enabled: boolean, send: (message: CommentUpdate) => void) {
    const supported = supportsStockComments(symbol);
    const publish = (status: CommentUpdate['status'], items: StockComment[] = []) =>
      send({ type: 'comments', symbol, enabled, supported, status, items });
    if (!enabled || !supported) {
      this.cancel();
      publish('idle');
      return;
    }
    if (this.pending?.symbol === symbol) return;
    this.cancel();
    const cached = this.cache.get(symbol);
    if (cached && this.now().getTime() < cached.expires) {
      publish(cached.status, cached.items);
      return;
    }
    const abort = new AbortController();
    this.pending = { symbol, abort };
    publish('loading');
    let result: CommentResult;
    try {
      result = { status: 'ready', items: await this.provider.load(symbol, abort.signal) };
    } catch {
      result = { status: 'error', items: [] };
    }
    if (abort.signal.aborted) return;
    this.pending = undefined;
    this.cache.delete(symbol);
    this.cache.set(symbol, {
      ...result,
      expires: this.now().getTime() + (result.status === 'ready' ? 60_000 : 30_000)
    });
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    publish(result.status, result.items);
  }
}
