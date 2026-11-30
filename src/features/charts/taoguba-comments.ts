import { requestBuffer } from '../../core/network/http';
import { validDate } from '../turnover/market';
import { shortText } from './comment-text';
import type { StockComment } from './comments';

// 官网将 flashs/voices 编码成 JSON 字符串，imgurl 是数组；img 和 images 是作者头像。
function emptyMedia(value: unknown): boolean {
  return value === '[]' || (Array.isArray(value) && value.length === 0);
}

export async function loadTaogubaComments(
  symbol: string,
  signal: AbortSignal,
  request = requestBuffer
): Promise<StockComment[]> {
  if (!/^(?:sh|sz|bj)\d{6}$/.test(symbol)) throw new Error('淘股吧股票代码无效');
  signal.throwIfAborted();
  const code = symbol.slice(2);
  const response = await request(`https://m.tgb.cn/uptodate?fullCode=${symbol}&type=x`, signal, {
    Referer: `https://m.tgb.cn/quotes/${code}`
  });
  signal.throwIfAborted();
  const result = JSON.parse(response.toString('utf8'));
  const page = result?.dto?.coolAttr;
  if (
    result?.status !== true ||
    result.dto?.type !== 'x' ||
    !Array.isArray(page?.record) ||
    typeof page.stockName !== 'string' ||
    !page.stockName.trim()
  )
    throw new Error('淘股吧讨论暂不可用');
  const name = page.stockName.trim();
  const codeInText = new RegExp(`(?:^|[^0-9])${code}(?![0-9])`);
  const comments = new Map<string, StockComment>();
  for (const row of page.record) {
    if (
      (row?.rType !== 'R' && row?.rType !== 'W') ||
      row.deleteFlag !== 'N' ||
      !Array.isArray(row.imgurl) ||
      row.imgurl.length ||
      !emptyMedia(row.flashs) ||
      !emptyMedia(row.voices)
    )
      continue;
    // 长回复和长说说的预览可能直接截断且不带省略号；在清洗 HTML 实体/空白前排除预览边界。
    if (typeof row.body !== 'string' || row.body.length >= (row.rType === 'R' ? 100 : 400)) continue;
    const text = shortText(row.body);
    if (!text || /［(?:图片|视频|语音|表情)］/.test(text) || (!text.includes(name) && !codeInText.test(text))) continue;
    const time = row.actionDate;
    if (
      typeof time !== 'string' ||
      !/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time) ||
      !validDate(time.slice(0, 10))
    )
      continue;
    // rID 是原始十进制字符串，同一条记录还含 JSON 数字 riD，长说说编号作为数字会丢精度。
    if (typeof row.rID !== 'string' || !/^[1-9]\d{0,19}$/.test(row.rID)) continue;
    const id = `tgb-${row.rType}-${row.rID}`;
    const author = shortText(row.userName) || '股友';
    if (!comments.has(id)) comments.set(id, { id, text, time, author, source: '淘股吧' });
  }
  return [...comments.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20);
}
