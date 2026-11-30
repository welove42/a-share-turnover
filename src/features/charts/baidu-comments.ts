import { requestBuffer } from '../../core/network/http';
import { shanghaiClock } from '../turnover/market';
import { supportsStockComments, shortText } from './comment-text';
import type { StockComment } from './comments';

export async function loadBaiduComments(
  symbol: string,
  signal: AbortSignal,
  request = requestBuffer
): Promise<StockComment[]> {
  signal.throwIfAborted();
  if (!supportsStockComments(symbol)) return [];
  return loadBaiduDiscussion(symbol.slice(2), 'stock', signal, request);
}

export async function loadBaiduDiscussion(
  code: string,
  type: 'stock' | 'block',
  signal: AbortSignal,
  request = requestBuffer
): Promise<StockComment[]> {
  signal.throwIfAborted();
  const url = new URL('https://finance.pae.baidu.com/vapi/v1/stocktalklist');
  url.search = new URLSearchParams({
    code,
    market_type: 'ab',
    finance_type: type,
    pn: '0',
    rn: '20',
    finClientType: 'pc',
    sub_tab: 'baidu'
  }).toString();
  const bytes = await request(url.toString(), signal, { Referer: 'https://finance.baidu.com/' + type + '/ab-' + code });
  signal.throwIfAborted();
  const payload = JSON.parse(bytes.toString('utf8'));
  const board = payload?.Result;
  if (
    String(payload?.ResultCode) !== '0' ||
    board?.code !== code ||
    board?.market_type !== 'ab' ||
    board?.finance_type !== type ||
    board?.sub_tab !== 'baidu' ||
    !Array.isArray(board?.list)
  )
    throw new Error('百度股市通原发股评暂不可用');
  const comments = new Map<string, StockComment>();
  for (const row of board.list) {
    // “全部”会混入雪球和东方财富，分发短文也可能漏掉原帖配图。仅接收百度自己的完整文字节点。
    if (
      row?.provider !== 'FinScope' ||
      row.real_loc !== '' ||
      row.third_url !== '' ||
      row.loc !== '' ||
      row.is_forgery !== 0 ||
      row.parent_id !== '0' ||
      row.extcom?.comment != null
    )
      continue;
    const nodes = row.content?.items;
    if (
      !Array.isArray(nodes) ||
      Object.keys(row.content).length !== 1 ||
      !nodes.length ||
      nodes.some((node) => node?.type !== 'text' || typeof node.data !== 'string')
    )
      continue;
    const text = shortText(nodes.map((node) => node.data).join(''));
    const id = row.comment_id;
    if (
      !text ||
      typeof id !== 'string' ||
      !/^[1-9]\d{0,19}$/.test(id) ||
      comments.has(id) ||
      typeof row.publish_time !== 'string' ||
      !/^[1-9]\d{9}$/.test(row.publish_time)
    )
      continue;
    const clock = shanghaiClock(new Date(Number(row.publish_time) * 1000));
    comments.set(id, {
      id: 'baidu:' + id,
      source: '百度股市通',
      text,
      author: shortText(row.author?.name) || '股友',
      time: clock.date + ' ' + clock.time
    });
  }
  return [...comments.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20);
}
