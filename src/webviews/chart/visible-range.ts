import type { PriceBar } from '../../shared/types';

interface RangePoint {
  value: number;
  time: string;
}

export interface VisibleRange {
  start: string;
  end: string;
  high: RangePoint | null;
  low: RangePoint | null;
  change: number | null;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function pointTime(bar: PriceBar, mode: string, date: string): string {
  const time = typeof bar.time === 'string' ? bar.time : '';
  if (mode === 'intraday' && /^\d{4}$/.test(time)) {
    return `${date ? `${date} ` : ''}${time.slice(0, 2)}:${time.slice(2)}`;
  }
  return time || '—';
}

/** 只统计图上实际可见的柱；分时使用采样价，不使用报价的全天极值。 */
export function visibleRange(bars: PriceBar[], mode: string, date: string): VisibleRange | null {
  if (!bars.length) return null;
  const sampled = mode === 'intraday' || mode === 'intraday5';
  let high: RangePoint | null = null,
    low: RangePoint | null = null;
  for (const bar of bars) {
    const highPrice = sampled ? bar.close : bar.high;
    const lowPrice = sampled ? bar.close : bar.low;
    // 前复权历史可能出现负值；真实分时采样价则必须为正。
    if (finite(highPrice) && (!sampled || highPrice > 0) && (!high || highPrice > high.value))
      high = { value: highPrice, time: pointTime(bar, mode, date) };
    if (finite(lowPrice) && (!sampled || lowPrice > 0) && (!low || lowPrice < low.value))
      low = { value: lowPrice, time: pointTime(bar, mode, date) };
  }
  const first = bars[0].close,
    last = bars.at(-1)!.close,
    change =
      bars.length > 1 && finite(first) && first > 0 && finite(last) && (!sampled || last > 0)
        ? ((last - first) / first) * 100
        : null;
  return {
    start: pointTime(bars[0], mode, date),
    end: pointTime(bars.at(-1)!, mode, date),
    high,
    low,
    change: change !== null && Number.isFinite(change) ? change : null
  };
}
