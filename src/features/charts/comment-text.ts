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

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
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

export function shortText(value: unknown): string | undefined {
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
