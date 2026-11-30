import { supportsStockComments, type StockComment } from './comment-text';
import { EastmoneyCommentProvider } from './eastmoney-comments';
import { loadSinaComments } from './sina-comments';
import { loadTaogubaComments } from './taoguba-comments';
import { loadBaiduComments } from './baidu-comments';

export { supportsStockComments, type StockComment } from './comment-text';

interface CommentSource {
  name: string;
  supports?: (symbol: string) => boolean;
  load(symbol: string, signal: AbortSignal): Promise<StockComment[]>;
}

const eastmoney = new EastmoneyCommentProvider();
const sources: CommentSource[] = [
  { name: '东方财富股吧', load: (symbol, signal) => eastmoney.load(symbol, signal) },
  { name: '新浪股市汇', supports: (symbol) => !symbol.startsWith('bj'), load: loadSinaComments },
  { name: '淘股吧', load: loadTaogubaComments },
  { name: '百度股市通', load: loadBaiduComments }
];

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const newest = (a: StockComment, b: StockComment) => b.time.localeCompare(a.time);

export function mergeComments(batches: StockComment[][], now: number): StockComment[] {
  // 每个来源按时间取一条轮流补入，避免活跃平台占满全部 20 条。
  const lists = batches.map((rows) =>
    rows
      .filter(({ time }) => {
        const published = Date.parse(time.replace(' ', 'T') + '+08:00');
        return published >= now - WEEK_MS && published <= now + 60_000;
      })
      .sort(newest)
  );
  const seen = new Set<string>();
  const selected: StockComment[] = [];
  for (let index = 0; selected.length < 20 && lists.some((list) => index < list.length); index++) {
    for (const list of lists) {
      const item = list[index];
      if (!item || seen.has(item.text)) continue;
      seen.add(item.text);
      selected.push(item);
      if (selected.length === 20) break;
    }
  }
  return selected.sort(newest);
}

export interface StockCommentsResult {
  items: StockComment[];
  unavailable: string[];
  notice?: string;
}

export interface CommentQuery {
  name: string;
  /** undefined 表示该来源未能对应到此讨论区；空数组表示已匹配，但没有符合条件的短评。 */
  load(): Promise<StockComment[] | undefined>;
}

export async function collectComments(
  sources: CommentQuery[],
  signal: AbortSignal,
  now: number,
  onPartial?: (items: StockComment[]) => void,
  unmatchedNotice?: string
): Promise<StockCommentsResult> {
  signal.throwIfAborted();
  const batches: StockComment[][] = sources.map(() => []);
  let remaining = sources.length;
  const results = await Promise.allSettled(
    sources.map(async (source, index) => {
      let rows: StockComment[] | undefined;
      try {
        rows = await source.load();
      } finally {
        remaining--;
      }
      if (rows) batches[index] = rows;
      if (remaining && !signal.aborted && rows?.length && onPartial) {
        const items = mergeComments(batches, now);
        if (items.length) onPartial(items);
      }
      return rows !== undefined;
    })
  );
  signal.throwIfAborted();
  const unavailable = sources.filter((_, index) => results[index].status === 'rejected').map(({ name }) => name);
  const matched = results.some((result) => result.status === 'fulfilled' && result.value);
  if (!matched && (unavailable.length || !unmatchedNotice)) throw new Error('股评来源均暂不可用');
  if (!matched) return { items: [], unavailable, notice: unmatchedNotice };
  return { items: mergeComments(batches, now), unavailable };
}

export class StockCommentProvider {
  constructor(
    private readonly providers: readonly CommentSource[] = sources,
    private readonly now = Date.now
  ) {}

  async load(
    symbol: string,
    signal: AbortSignal,
    onPartial?: (items: StockComment[]) => void
  ): Promise<StockCommentsResult> {
    if (!supportsStockComments(symbol)) throw new Error('该品种不支持个股弹幕');
    const active = this.providers.filter((source) => !source.supports || source.supports(symbol));
    return collectComments(
      active.map((source) => ({ name: source.name, load: () => source.load(symbol, signal) })),
      signal,
      this.now(),
      onPartial
    );
  }
}
