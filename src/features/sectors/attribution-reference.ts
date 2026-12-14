import type { Memento } from 'vscode';
import { readFirstSheet } from 'xls-reader';
import type { requestBuffer, requestJson } from '../../core/network/http';
import { normalizeDate, shanghaiClock, validDate } from '../turnover/market';
import { withSectorDeadline } from './request';

const CSI = 'https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile';
const HEADERS = { Referer: 'https://www.csindex.com.cn/' };
const DAY = 86_400_000;
const LABELS = { cons: '成分名单', closeweight: '收盘权重表' };
export const NAMES = { sh000001: '上证指数', sh000300: '沪深300' } as const;
export type SupportedIndex = keyof typeof NAMES;
type TableKind = 'cons' | 'closeweight';
interface ReferenceTable {
  date: string;
  members: Set<string>;
  weights: Map<string, number>;
}
export interface IndexReference {
  cacheNote?: string;
  basis?: 'sseShares';
  membershipDate: string | null;
  weightDate: string;
  totalCount: number;
  weights: Map<string, number>;
  excludedBCount: number;
}

// 文件日期和指数代码来自工作表内的每一行。HTTP 更新时间不表示成员或权重生效日期。
export function parseCsiTable(
  rows: readonly (readonly unknown[])[],
  index: SupportedIndex,
  kind: TableKind
): ReferenceTable {
  const header = rows[0] || [];
  const position = (field: string) => {
    const col = header.findIndex((x) => typeof x === 'string' && x.replace(/\s+/g, '').toLowerCase() === field);
    if (col < 0) throw new Error('中证指数文件缺少必要列');
    return col;
  };
  const dateCol = position('日期date'),
    indexCol = position('指数代码indexcode'),
    stockCol = position('成份券代码constituentcode'),
    exchangeCol = position('交易所exchange');
  const weightCol = kind === 'closeweight' ? position('权重(%)weight') : -1;
  const entries = rows.slice(1).map((row) => {
    const market = row[exchangeCol],
      code = row[stockCol],
      prefix = market === '上海证券交易所' ? 'sh' : market === '深圳证券交易所' ? 'sz' : undefined;
    if (row[indexCol] !== index.slice(2) || !prefix || typeof code !== 'string')
      throw new Error('中证指数文件的指数、市场或证券代码不符');
    return [normalizeDate(String(row[dateCol] ?? '')), prefix + code, row[weightCol]] as const;
  });
  return validateTable(entries, index, kind);
}

function validateTable(
  entries: readonly (readonly [string, string, unknown])[],
  index: SupportedIndex,
  kind: TableKind
): ReferenceTable {
  const date = entries[0]?.[0];
  if (!validDate(date)) throw new Error('中证指数文件日期无效');
  const members = new Set<string>(),
    weights = new Map<string, number>();
  for (const [day, symbol, weight] of entries) {
    if (day !== date || typeof symbol !== 'string' || !/^(sh|sz)\d{6}$/.test(symbol))
      throw new Error('中证指数文件的日期、市场或证券代码不符');
    if (members.has(symbol)) throw new Error('中证指数文件存在重复成分');
    members.add(symbol);
    if (kind === 'closeweight') {
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 100)
        throw new Error('中证指数成分权重无效');
      weights.set(symbol, weight);
    }
  }
  if (!members.size || (index === 'sh000300' && members.size !== 300)) throw new Error('中证指数成分记录不完整');
  if (kind === 'closeweight') {
    const sum = Array.from(weights.values()).reduce((a, b) => a + b, 0);
    // 文件以千分之一个百分点公布，可因逐行舍入而略偏离 100%。
    if (Math.abs(sum - 100) > 0.0005 * members.size + 0.01) throw new Error('中证指数权重合计异常');
  }
  return { date, members, weights };
}

export function joinCsiReference(members: ReferenceTable, weightTable: ReferenceTable): IndexReference {
  if (weightTable.date > members.date) throw new Error('成分名单日期早于权重日期');
  const weights = new Map<string, number>();
  let excludedBCount = 0;
  for (const symbol of members.members) {
    if (symbol.startsWith('sh900')) {
      excludedBCount++;
      continue;
    }
    const weight = weightTable.weights.get(symbol);
    if (weight !== undefined && weight > 0) weights.set(symbol, weight);
  }
  return {
    membershipDate: members.date,
    weightDate: weightTable.date,
    totalCount: members.members.size,
    weights,
    excludedBCount
  };
}

type Storage = Pick<Memento, 'get' | 'update'>;
type SavedTable = {
  index: SupportedIndex;
  kind: TableKind;
  at: number;
  date: string;
  count: number;
  rows: [string, number | null][];
};
type Entry = { at: number; table: ReferenceTable; retryAt?: number; restored?: boolean };

function usableTableDate(date: string, kind: TableKind, today: string) {
  // 名单按日更新，权重按月更新，给长假及月末发布留出余量。
  const age = Date.parse(today) - Date.parse(date);
  return age >= 0 && age <= (kind === 'cons' ? 14 : 45) * DAY;
}

export class CsiReferenceProvider {
  private storage?: Storage;
  private readonly cache = new Map<string, Entry>();
  constructor(
    private readonly bytes: typeof requestBuffer,
    private readonly json: typeof requestJson,
    private readonly now: () => number
  ) {}

  attach(storage: Storage) {
    this.storage = storage;
  }

  private restore(key: string, index: SupportedIndex, kind: TableKind): Entry | undefined {
    try {
      const saved = this.storage?.get<SavedTable>(key);
      if (
        !saved ||
        saved.index !== index ||
        saved.kind !== kind ||
        !Number.isSafeInteger(saved.at) ||
        !validDate(saved.date) ||
        saved.date > shanghaiClock(new Date(saved.at)).date ||
        !Array.isArray(saved.rows) ||
        saved.rows.length !== saved.count ||
        saved.count > 5000
      )
        return;
      const entries = saved.rows.map((row) => {
        if (!Array.isArray(row) || row.length !== 2 || (kind === 'cons' && row[1] !== null))
          throw new Error('缓存格式错误');
        return [saved.date, row[0], row[1]] as const;
      });
      return { at: saved.at, table: validateTable(entries, index, kind), restored: true };
    } catch {
      // 损坏的本地表只影响本次缓存命中，仍可重新下载。
      return;
    }
  }

  private async persist(key: string, index: SupportedIndex, kind: TableKind, entry: Entry) {
    if (!this.storage) return;
    const { at, table } = entry;
    const saved: SavedTable = {
      index,
      kind,
      at,
      date: table.date,
      count: table.members.size,
      rows: Array.from(table.members, (symbol) => [symbol, table.weights.get(symbol) ?? null])
    };
    await this.storage.update(key, saved);
  }

  private async weightUrl(code: string, base: string, signal: AbortSignal) {
    // 只接受中证原文件附加的数字版本号，目录响应不能改变请求主机或文件名。
    const directory =
      'https://www.csindex.com.cn/csindex-home/indexInfo/index-details-data?fileLang=2&indexCode=' + code;
    try {
      const result = await withSectorDeadline(signal, 1500, (s) => this.json(directory, s, HEADERS), '目录超时');
      const url = result?.data?.['样本权重']?.[0]?.filePath;
      if (typeof url === 'string' && url.startsWith(base) && /^\?\d{14}$/.test(url.slice(base.length))) return url;
    } catch {
      signal.throwIfAborted();
    }
    return base;
  }

  private async read(index: SupportedIndex, kind: TableKind, signal: AbortSignal): Promise<Entry> {
    const key = `sectorAttribution.v1.${index}.${kind}`;
    const now = this.now();
    const today = shanghaiClock(new Date(now)).date;
    const stored = this.cache.get(key) ?? this.restore(key, index, kind);
    const cached =
      stored && now >= stored.at && now - stored.at <= 7 * DAY && usableTableDate(stored.table.date, kind, today)
        ? stored
        : undefined;
    if (cached) {
      this.cache.set(key, cached);
      const sameDay = shanghaiClock(new Date(cached.at)).date === today;
      if (cached.retryAt !== undefined ? now < cached.retryAt : sameDay && now - cached.at < 3_600_000) return cached;
    }

    const code = index.slice(2);
    const base = `${CSI}/${kind}/${code}${kind}.xls`;
    // 冷启动时只重试失败的文件。有可用旧表时短等一次，给后续实时行情留出预算。
    // 上证还有独立的股本估算法，避免连续等待同一下载站 14 秒。其他指数保留原有重试时限。
    const attempts = cached ? [2500] : index === 'sh000001' ? [3000, 2000] : [8000, 4500];
    let reason = '下载失败';
    for (const [attempt, timeout] of attempts.entries()) {
      signal.throwIfAborted();
      try {
        const retry = attempt > 0 || cached?.retryAt !== undefined;
        const url = kind === 'closeweight' && retry ? await this.weightUrl(code, base, signal) : base;
        const b = await withSectorDeadline(signal, timeout, (s) => this.bytes(url, s, HEADERS), '下载超时');
        signal.throwIfAborted();
        if (b.length < 512 || b.readBigUInt64BE(0) !== 0xd0cf11e0a1b11ae1n) throw new Error('文件格式异常');
        const sheet = readFirstSheet(b);
        if (!sheet) throw new Error('文件缺少工作表');
        const table = parseCsiTable(sheet.rows, index, kind);
        if (!usableTableDate(table.date, kind, today) || (cached && table.date < cached.table.date))
          throw new Error('文件日期异常');
        const entry = { at: now, table };
        this.cache.set(key, entry);
        void this.persist(key, index, kind, entry).catch(() => {});
        return entry;
      } catch (error) {
        signal.throwIfAborted();
        reason = /超时|timeout/i.test(error?.message) ? '下载超时' : '下载或校验失败';
      }
    }
    if (cached) {
      cached.retryAt = this.now() + 5 * 60_000;
      return cached;
    }
    throw new Error(LABELS[kind] + reason);
  }

  async load(index: SupportedIndex, signal: AbortSignal): Promise<IndexReference> {
    const results = await Promise.allSettled([
      this.read(index, 'cons', signal),
      this.read(index, 'closeweight', signal)
    ]);
    signal.throwIfAborted();
    const [members, weights] = results;
    if (members.status === 'rejected' || weights.status === 'rejected') {
      const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason.message] : []));
      throw new Error(`中证指数${errors.join('、')}，暂时无法计算板块贡献，请稍后刷新。`);
    }
    // 月末两张表可能不同步。禁止拼接，也不要让旧名单的一小时缓存阻止下次补查。
    if (weights.value.table.date > members.value.table.date) {
      members.value.retryAt = 0;
      throw new Error('中证指数成分名单日期早于权重日期，暂时无法计算板块贡献，请稍后刷新。');
    }
    const ref = joinCsiReference(members.value.table, weights.value.table);
    const notes: string[] = [];
    for (const [label, entry] of [
      [LABELS.cons, members.value],
      [LABELS.closeweight, weights.value]
    ] as const) {
      if (entry.retryAt || entry.restored)
        notes.push(`${label}${entry.retryAt ? '更新失败，' : ''}使用本地缓存（${entry.table.date}）。`);
    }
    ref.cacheNote = notes.join('');
    return ref;
  }
}
