import { requestBuffer } from '../../core/network/http';
import { plain } from '../news/data';
import { validDate } from '../turnover/market';

export interface StockComment {
  id: string;
  text: string;
  author: string;
  /** 发帖时间，北京时间 YYYY-MM-DD HH:mm:ss。 */
  time: string;
  source: string;
}

export function supportsStockComments(symbol: string): boolean {
  return /^(?:sh6\d{5}|sz(?:00|30)\d{4}|bj(?:4\d|8[0-8]|92)\d{4})$/.test(symbol);
}

// 公开股吧首页在 script 的第一个赋值中嵌入帖子列表。仅提取 JSON 对象，不运行页面脚本。
interface ForumPost {
  post_type?: number;
  post_state?: number;
  source_post_id?: number;
  post_guba?: { stockbar_code?: string; stockbar_exchange?: number };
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

function articleList(html: string) {
  const marker = /<script\b[^>]*>\s*var\s+article_list\s*=\s*(?=\{)/i.exec(html);
  if (marker) {
    const start = marker.index + marker[0].length;
    const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}]/g;
    tokens.lastIndex = start;
    let depth = 0;
    let token: RegExpExecArray | null;
    while ((token = tokens.exec(html))) {
      if (token[0] === '{') depth++;
      if (token[0] === '}' && --depth === 0) {
        const data = JSON.parse(html.slice(start, tokens.lastIndex));
        if (data.rc === 1 && Array.isArray(data.re)) return data.re as ForumPost[];
        break;
      }
    }
  }
  throw new Error('东方财富股吧列表暂不可用');
}

const EXCHANGES = { sh: 100, sz: 101, bj: 102 } as const;
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const emptyArray = (value: unknown) => Array.isArray(value) && value.length === 0;
const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };

function decodedText(input: string): string {
  // 股吧偶尔返回转义后的标签。先解码才能识别内嵌图片，也避免按转义字符串计数。
  let text = input;
  for (let depth = 0; depth < 3; depth++) {
    const decoded = text.replace(/&(lt|gt|amp|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, name: string) => {
      const key = name.toLowerCase();
      if (!key.startsWith('#')) return entities[key];
      const code = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    });
    if (decoded === text) break;
    text = decoded;
  }
  return text;
}

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  // 仅放行纯文字和简单的文字格式。媒体标签、图片占位和链接可能对应列表隐藏的配图。
  const text = decodedText(value)
    .replace(/<\/?(?:p|br)\s*\/?>/gi, ' ')
    .replace(/<\/?(?:b|i|em|strong|span)\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    /<[!/?a-z]|&(?:lt|amp|#)|(?:https?:)?\/\/|data:image\/|!\[|\[(?:图片|图像|动图|表情图片|img|image)\]|【图片】|查看(?:原图|图片)|^(?:图片|图像)$|(?:…|\.{3})$/i.test(
      text
    )
  )
    return;
  let length = 0;
  for (const _ of graphemes.segment(text)) {
    if (++length > 60) return;
  }
  return text;
}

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

export class StockCommentProvider {
  constructor(private readonly request = requestBuffer) {}

  async load(symbol: string, signal: AbortSignal): Promise<StockComment[]> {
    if (!supportsStockComments(symbol)) throw new Error('该品种不支持个股弹幕');
    signal.throwIfAborted();
    const code = symbol.slice(2);
    const exchange = EXCHANGES[symbol.slice(0, 2) as keyof typeof EXCHANGES];
    const page = await this.request(`https://guba.eastmoney.com/list,${code},f.html`, signal, {
      Referer: 'https://guba.eastmoney.com/',
      // 股吧「摘要」视图的公开展示偏好，不含用户身份。
      Cookie: 'listtype=1'
    });
    signal.throwIfAborted();
    const comments = new Map<string, StockComment>();
    for (const row of articleList(page.toString('utf8'))) {
      // 首页可能夹带其他股票的推荐帖、新闻、置顶公告。只取本吧已公开的普通帖子。
      if (
        row?.post_type !== 0 ||
        row.post_state !== 0 ||
        row.post_guba?.stockbar_code !== code ||
        row.post_guba.stockbar_exchange !== exchange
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
}
