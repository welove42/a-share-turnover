import { requestBuffer } from '../../core/network/http';
import { shanghaiClock, validDate } from '../turnover/market';
import { shortText, supportsStockComments } from './comment-text';
import type { StockComment } from './comments';

function postTime(label: string, today: string) {
  const parts = /^(?:(?:(\d{4})-)?(\d{2}-\d{2}) )?((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(label);
  if (!parts) return;
  const [, explicitYear, monthDay, clock] = parts;
  let date = today;
  if (monthDay) {
    const year = Number(today.slice(0, 4)) - Number(monthDay > today.slice(5));
    date = (explicitYear || year) + '-' + monthDay;
  }
  if (validDate(date) && date <= today) return date + ' ' + clock + ':00';
}

export async function loadSinaComments(
  symbol: string,
  signal: AbortSignal,
  request = requestBuffer
): Promise<StockComment[]> {
  signal.throwIfAborted();
  if (!supportsStockComments(symbol) || symbol.startsWith('bj')) return [];
  const url = 'https://guba.sina.cn/list_' + symbol + '.html';
  const buffer = await request(url, signal, { Referer: 'https://guba.sina.cn/' });
  signal.throwIfAborted();
  const legacy = /<meta\s+charset=["'](?:gb2312|gbk|gb18030)["']/i.test(buffer.toString('latin1', 0, 4096));
  const html = new TextDecoder(legacy ? 'gb18030' : 'utf-8').decode(buffer);
  const config = /<script\b[^>]*>\s*var PAGE_CONFIG\s*=\s*(\{[^\r\n]*\});\s*<\/script>/i.exec(html);
  const board = config && JSON.parse(config[1]);
  const feed = /<section class="s-latest s-infoflow">([\s\S]*?)<\/section>/i.exec(html);
  if (
    !feed || !/^[1-9]\d*$/.test(board?.bid) || board.stockType !== 'cn' ||
    board.stockMarket + board.stockCode !== symbol
  ) {
    throw new Error('新浪股市汇个股讨论列表暂不可用');
  }

  const today = shanghaiClock().date;
  const found = new Map<string, StockComment>();
  const cards = /<article class="normal-post post j-post"([^>]*)>([\s\S]*?)<\/article>/gi;
  for (const [, attrs, card] of feed[1].matchAll(cards)) {
    const tid = /\bdata-tid="([1-9]\d*)"/.exec(attrs)?.[1];
    if (!tid || /\bdata-bid="(\d+)"/.exec(attrs)?.[1] !== String(board.bid) || found.has(tid)) continue;
    // 只认完整的标题和正文。配图、语音、转发及“查看全文”会增加节点。头像和跟帖在正文以外。
    const fields = /<\/header>\s*<div class="post-body open-operation-1">\s*<div class="title open-mainpost">([^<]*)<\/div>\s*<div class="content open-mainpost">([^<]*)<\/div>\s*<\/div>\s*<footer class="post-meta">/i.exec(card);
    if (!fields) continue;
    const title = shortText(fields[1]);
    const body = shortText(fields[2]);
    if (!body || title === undefined) continue;
    const text = title && !body.startsWith(title) ? shortText(title + ' ' + body) : body;
    const time = postTime(/<time class="time">([^<]+)<\/time>/.exec(card)?.[1] ?? '', today);
    if (!text || !time) continue;
    const name = /<span class="nickname(?: open-user)?">([^<]*)<\/span>/.exec(card)?.[1];
    found.set(tid, {
      id: 'sina:' + board.bid + ':' + tid,
      source: '新浪股市汇',
      text,
      time,
      author: shortText(name) || '股友'
    });
  }
  return [...found.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20);
}
