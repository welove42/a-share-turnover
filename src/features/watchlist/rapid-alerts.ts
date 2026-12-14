import type { StockQuote } from '../../shared/types';
import { isMainlandStock } from './quotes';
import { contributes } from '../../../package.json';

type Market = 'a' | 'hk' | 'us';
type Clock = { date: string; minute: number; phase: string };
type Sample = { second: number; points: number };
type History = { date: string; previousClose: number; observedAt: number; samples: Sample[] };
export interface RapidMove {
  direction: 'up' | 'down';
  label: '急速攀升' | '急速下跌';
  seconds: number;
  from: number;
  change: number;
}

export function rapidOptions(read: (key: string, fallback: number | boolean) => unknown) {
  const schema = contributes.configuration.properties;
  function number(key: 'windowSeconds' | 'points' | 'cooldownMinutes') {
    const name = `stockAlerts.rapid.${key}` as const;
    const rule = schema[`aShareTurnover.${name}` as const];
    const value = read(name, rule.default);
    return typeof value === 'number' &&
      value >= rule.minimum &&
      value <= rule.maximum &&
      (rule.type !== 'integer' || Number.isInteger(value))
      ? value
      : rule.default;
  }
  return {
    enabled: read('stockAlerts.rapid.enabled', true) !== false,
    windowSeconds: number('windowSeconds'),
    points: number('points'),
    cooldownMs: number('cooldownMinutes') * 60_000
  };
}

function regularSecond(q: StockQuote, market: Market, clock: Clock, now: number, since: number): number | undefined {
  if (market === 'a') {
    if (clock.phase !== 'trading' || !isMainlandStock(q) || clock.minute >= 897) return;
  } else if (clock.phase !== 'regular' || q.securityType !== 'GP') return;
  if (
    q.cached ||
    q.etf ||
    q.volume === 0 ||
    q.date !== clock.date ||
    !/^\d{14}$/.test(q.timestamp) ||
    q.timestamp.slice(0, 8) !== q.date.replaceAll('-', '')
  )
    return;
  const hour = Number(q.timestamp.slice(8, 10)),
    minute = Number(q.timestamp.slice(10, 12)),
    second = Number(q.timestamp.slice(12));
  if (hour > 23 || minute > 59 || second > 59) return;
  const minutes = hour * 60 + minute;
  // 当前时段由各市场日历判定，开盘和午休后也必须排除上一时段的迟到报价。
  const start = market !== 'us' && clock.minute >= 780 ? 780 : 570;
  if (minutes < start) return;
  const time = minutes * 60 + second;
  const nowSecond = Math.floor(now / 1000);
  const lag = clock.minute * 60 + (nowSecond % 60) - time;
  if (lag >= 0 && lag <= 30 && nowSecond - lag >= since) return time;
}

/** 只保存当前窗口的涨跌幅采样。过期、倒序和重复报价不能触发或延长一次异动。 */
export class RapidAlertTracker {
  private readonly history = new Map<string, History>();
  private since = -Infinity;

  reset(now: number) {
    this.history.clear();
    // 恢复监测后，列表可能仍在展示暂停前的最后一笔，不用它重建窗口。
    this.since = Math.floor(now / 1000);
  }

  clear(symbol?: string) {
    if (symbol) this.history.delete(symbol);
    else this.history.clear();
  }

  observe(
    q: StockQuote,
    market: Market,
    clock: Clock,
    now: number,
    options: ReturnType<typeof rapidOptions>
  ): RapidMove | undefined {
    const second = regularSecond(q, market, clock, now, this.since);
    if (
      second === undefined ||
      q.price === null ||
      !Number.isFinite(q.price) ||
      q.price <= 0 ||
      q.previousClose === null ||
      !Number.isFinite(q.previousClose) ||
      q.previousClose <= 0 ||
      q.percent === null ||
      !Number.isFinite(q.percent)
    ) {
      this.clear(q.symbol);
      return;
    }
    // 采用列表的两位涨跌幅口径，整数相减避免刚好 5 个点误报。
    const points = Math.round(q.percent * 100);
    let state = this.history.get(q.symbol);
    if (
      !state ||
      state.date !== q.date ||
      state.previousClose !== q.previousClose ||
      now < state.observedAt ||
      now - state.observedAt > options.windowSeconds * 1000 + 30_000
    ) {
      state = { date: q.date, previousClose: q.previousClose, observedAt: now, samples: [] };
      this.history.set(q.symbol, state);
    }
    const samples = state.samples;
    const last = samples.at(-1);
    if (last && second <= last.second) return;
    state.observedAt = now;
    while (samples.length && second - samples[0].second > options.windowSeconds) samples.shift();
    const current = { second, points };
    samples.push(current);
    if (!last || samples.length === 1 || points === last.points) return;

    const up = points > last.points;
    let base = samples[0];
    for (const s of samples) {
      if (up ? s.points <= base.points : s.points >= base.points) base = s;
    }
    const change = Math.abs(points - base.points) / 100;
    // 仅在新报价越过阈值时触发。冷却期间已发生的越线不会在到期后补发。
    if (change <= options.points || Math.abs(last.points - base.points) / 100 > options.points) return;
    return {
      direction: up ? 'up' : 'down',
      label: up ? '急速攀升' : '急速下跌',
      seconds: second - base.second,
      from: base.points / 100,
      change
    };
  }
}
