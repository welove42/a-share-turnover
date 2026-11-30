import { requestBuffer } from '../../core/network/http';
import { loadBaiduDiscussion } from '../charts/baidu-comments';
import type { StockComment } from '../charts/comments';
import index from './baidu-board-index.json';

type Category = 'industry' | 'concept';
type BoardIndex = Record<Category, Record<string, string>>;

export class BaiduSectorCommentProvider {
  private matches = new Map<string, { at: number; code?: string }>();

  constructor(
    private readonly request = requestBuffer,
    private readonly now = Date.now,
    private readonly boards: BoardIndex = index
  ) {}

  async load(
    sourceCode: string,
    name: string,
    category: Category,
    signal: AbortSignal
  ): Promise<StockComment[] | undefined> {
    signal.throwIfAborted();
    if (category !== 'industry' && category !== 'concept') return;
    const validSina = category === 'industry' ? /^new_[a-z0-9_]{1,40}$/i : /^gn_[a-z0-9_]{1,40}$/i;
    if ((!/^BK\d{4,8}$/.test(sourceCode) && !validSina.test(sourceCode)) || !Object.hasOwn(this.boards[category], name))
      return;
    const key = category + ':' + name;
    const previous = this.matches.get(key);
    const now = this.now();
    let code = previous?.code;
    if (!previous || now < previous.at || now - previous.at >= 60 * 60_000) {
      // 搜索接口的板块 subType 为空。用随包官方分类确认类别，再用实时搜索验证名称和代码仍匹配。
      const params = new URLSearchParams({ wd: name, market: 'ab', rn: '20', finClientType: 'pc' });
      const bytes = await this.request('https://finance.pae.baidu.com/vapi/v1/sug?' + params, signal, {
        Referer: 'https://finance.baidu.com/'
      });
      signal.throwIfAborted();
      const data = JSON.parse(bytes.toString('utf8'));
      if (String(data?.ResultCode) !== '0' || !Array.isArray(data?.Result?.list))
        throw new Error('百度板块讨论区匹配暂不可用');
      const wanted = this.boards[category][name];
      const otherGroup = this.boards[category === 'industry' ? 'concept' : 'industry'];
      const other = Object.hasOwn(otherGroup, name) ? otherGroup[name] : undefined;
      const candidates = new Set<string>();
      for (const row of data.Result.list) {
        if (
          row?.name === name &&
          row.market === 'ab' &&
          row.type === 'block' &&
          row.exchange === 'BK' &&
          typeof row.code === 'string' &&
          (row.code !== other || row.code === wanted)
        )
          candidates.add(row.code);
      }
      code = candidates.size === 1 && candidates.has(wanted) ? wanted : undefined;
      this.matches.set(key, { at: now, code });
    }
    if (code) return loadBaiduDiscussion(code, 'block', signal, this.request);
  }
}

const provider = new BaiduSectorCommentProvider();
export function loadBaiduSectorComments(
  sourceCode: string,
  sectorName: string,
  category: Category,
  signal: AbortSignal
): Promise<StockComment[] | undefined> {
  return provider.load(sourceCode, sectorName, category, signal);
}
