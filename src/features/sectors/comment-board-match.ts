import { requestJson } from '../../core/network/http';

export function isSinaCommentBoard(code: string): boolean {
  return /^(?:new|gn)_[a-z0-9_]{1,40}$/i.test(code);
}

/** 新浪与东财的行业划分不同。只采用同名、同类且唯一的东财板块。 */
export async function resolveSinaCommentBoard(
  code: string,
  name: string,
  signal: AbortSignal,
  request = requestJson
): Promise<string | undefined> {
  if (!isSinaCommentBoard(code) || !name?.trim() || name.length > 40) return;
  signal.throwIfAborted();
  const params = new URLSearchParams({ input: name, type: '14', count: '100' });
  const json = await request('https://searchapi.eastmoney.com/api/suggest/get?' + params, signal, {
    Referer: 'https://quote.eastmoney.com/'
  });
  signal.throwIfAborted();
  const table = json?.QuotationCodeTable;
  if (table?.Status !== 0 || (table.Data != null && !Array.isArray(table.Data)))
    throw new Error('板块讨论区匹配服务暂不可用');
  const type = code.toLowerCase().startsWith('gn_') ? '3' : '2';
  const matches = new Set<string>();
  for (const row of table.Data || []) {
    if (
      row?.Classify === 'BK' &&
      row.Name === name &&
      row.MktNum === '90' &&
      row.TypeUS === type &&
      row.JYS === type &&
      /^BK\d{4,8}$/.test(row.Code) &&
      row.QuoteID === '90.' + row.Code
    )
      matches.add(row.Code);
  }
  if (matches.size === 1) return matches.values().next().value;
}
