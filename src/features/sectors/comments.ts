import { requestBuffer } from '../../core/network/http';
import { collectComments, type CommentQuery, type StockComment, type StockCommentsResult } from '../charts/comments';
import { loadEastmoneyForum } from '../charts/eastmoney-comments';
import { isSinaCommentBoard, resolveSinaCommentBoard } from './comment-board-match';
import { loadBaiduSectorComments } from './baidu-comments';

const eastmoneyCode = (code: string) => /^BK\d{4,8}$/.test(code);

export function supportsSectorComments(code: string): boolean {
  return eastmoneyCode(code) || isSinaCommentBoard(code);
}

export class SectorCommentProvider {
  constructor(
    private readonly request = requestBuffer,
    private readonly now = Date.now,
    private readonly resolveBoard = resolveSinaCommentBoard,
    private readonly loadBaidu = loadBaiduSectorComments
  ) {}

  async load(
    key: string,
    signal: AbortSignal,
    sectorName?: string,
    category?: 'industry' | 'concept',
    onPartial?: (items: StockComment[]) => void
  ): Promise<StockCommentsResult> {
    if (!supportsSectorComments(key)) throw new Error('板块代码无效');
    const queries: CommentQuery[] = [{ name: '东方财富股吧', load: () => this.loadEastmoney(key, signal, sectorName) }];
    const type = isSinaCommentBoard(key) ? (key.toLowerCase().startsWith('gn_') ? 'concept' : 'industry') : category;
    if (sectorName && (type === 'industry' || type === 'concept')) {
      queries.push({ name: '百度股市通', load: () => this.loadBaidu(key, sectorName, type, signal) });
    }
    return collectComments(queries, signal, this.now(), onPartial, '未找到同名同类别的板块讨论区');
  }

  private async loadEastmoney(
    key: string,
    signal: AbortSignal,
    sectorName?: string
  ): Promise<StockComment[] | undefined> {
    const code = eastmoneyCode(key) ? key : sectorName && (await this.resolveBoard(key, sectorName, signal));
    signal.throwIfAborted();
    if (!code || !eastmoneyCode(code)) return;
    // 所属股吧在推荐帖中可能是成分股、基金或其他板块。板块帖的市场、类型及代码均须匹配。
    return loadEastmoneyForum(
      code,
      (forum) =>
        forum.stockbar_type === 103 && forum.stockbar_exchange === -1 && forum.stockbar_market === `${code}.BK`,
      signal,
      this.request
    );
  }
}

const provider = new SectorCommentProvider();
export const loadSectorComments = (
  code: string,
  signal: AbortSignal,
  sectorName?: string,
  category?: 'industry' | 'concept',
  onPartial?: (items: StockComment[]) => void
) => provider.load(code, signal, sectorName, category, onPartial);
