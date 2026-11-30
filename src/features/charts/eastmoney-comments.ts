import { shortText, supportsStockComments, type StockComment } from './comment-text';
import { requestBuffer } from '../../core/network/http';
import { plain } from '../news/data';
import { validDate } from '../turnover/market';

interface ForumInfo {
  stockbar_code?: string;
  stockbar_exchange?: number;
  stockbar_type?: number;
  stockbar_market?: string;
}

interface ForumPost {
  post_type?: number;
  post_state?: number;
  source_post_id?: number;
  post_guba?: ForumInfo;
  post_user?: { user_nickname?: string };
  post_id?: unknown;
  post_publish_time?: unknown;
  post_title?: unknown;
  post_content?: unknown;
  post_abstract?: unknown;
  post_has_pic?: unknown;
  post_pic_url?: unknown;
  post_pic_url2?: unknown;
  media_type?: unknown;
  content_type?: unknown;
  modules?: unknown;
}

function articleList(buffer: Buffer): ForumPost[] {
  try {
    const data = JSON.parse(buffer.toString('utf8'));
    if (data?.rc === 1 && Array.isArray(data.re)) return data.re;
  } catch {
    /* 网页错误响应也按来源不可用处理。 */
  }
  throw new Error('东方财富股吧列表暂不可用');
}

const EXCHANGES = { sh: 100, sz: 101, bj: 102 } as const;
const emptyArray = (value: unknown) => Array.isArray(value) && value.length === 0;

function commentText(row: ForumPost): string | undefined {
  // 股吧摘要视图同时给出正文预览及两种图片列表。字段不齐时无法确认是短纯文字帖。
  if (
    row.media_type !== 0 ||
    row.content_type !== 0 ||
    row.post_has_pic !== false ||
    !emptyArray(row.post_pic_url) ||
    !emptyArray(row.post_pic_url2) ||
    !emptyArray(row.modules) ||
    row.source_post_id !== 0
  )
    return;
  const body = shortText(row.post_content);
  const title = shortText(row.post_title);
  if (!body || title === undefined) return;
  if (row.post_abstract && shortText(row.post_abstract) !== body) return;
  return title && !body.startsWith(title) ? shortText(title + ' ' + body) : body;
}

export async function loadEastmoneyForum(
  code: string,
  matches: (forum: ForumInfo) => boolean,
  signal: AbortSignal,
  request = requestBuffer
): Promise<StockComment[]> {
  signal.throwIfAborted();
  // 手机股吧的“最新发帖”读接口使用表单提交分页参数，无需 Cookie。
  const api = '/webarticlelist/api/Article/WebArticleListV2';
  const forumCode = code.toLowerCase();
  const form = new URLSearchParams({
    param: `code=${forumCode}&p=1&ps=40&sorttype=0`,
    plat: 'wap',
    version: '200',
    path: api,
    env: '1'
  });
  const page = await request(
    `https://mguba.eastmoney.com/mguba2020/interface/GetData.aspx?path=${api}`,
    signal,
    {
      Referer: `https://mguba.eastmoney.com/mguba/list/${forumCode}`
    },
    form
  );
  signal.throwIfAborted();
  const comments = new Map<string, StockComment>();
  for (const row of articleList(page)) {
    // 首页可能夹带其他股票的推荐帖、新闻、置顶公告。只取本吧已公开的普通帖子。
    if (
      row?.post_type !== 0 ||
      row.post_state !== 0 ||
      typeof row.post_guba?.stockbar_code !== 'string' ||
      row.post_guba.stockbar_code.toUpperCase() !== code ||
      !matches(row.post_guba)
    )
      continue;
    const id = String(row.post_id ?? '');
    const time = row.post_publish_time;
    if (
      !/^[1-9]\d{0,18}$/.test(id) ||
      typeof time !== 'string' ||
      !/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time) ||
      !validDate(time.slice(0, 10))
    )
      continue;
    const text = commentText(row);
    if (text && !comments.has(id)) {
      const author = Array.from(plain(row.post_user?.user_nickname).replace(/\s+/g, ' ')).slice(0, 24).join('');
      comments.set(id, { id, time, text, author: author || '股友', source: '东方财富股吧' });
    }
  }
  return [...comments.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20);
}

export class EastmoneyCommentProvider {
  constructor(private readonly request = requestBuffer) {}

  async load(symbol: string, signal: AbortSignal): Promise<StockComment[]> {
    if (!supportsStockComments(symbol)) throw new Error('该品种不支持个股弹幕');
    const exchange = EXCHANGES[symbol.slice(0, 2) as keyof typeof EXCHANGES];
    return loadEastmoneyForum(symbol.slice(2), (forum) => forum.stockbar_exchange === exchange, signal, this.request);
  }
}
