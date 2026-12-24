/** Shared by the extension host and the isolated price alert form. */
export const conditions = ['upper', 'lower', 'rise', 'fall'] as const;
export type Condition = (typeof conditions)[number];
export type PriceAlertRule = Partial<Record<Condition, number>>;
export type AlertMarket = 'a' | 'hk' | 'us';
export interface AlertContext {
  name: string;
  symbol: string;
  market: AlertMarket;
  unit: string;
  quote: null | {
    price: number;
    priceText: string;
    previousClose: number | null;
    percent: number | null;
    time: string;
    fresh: boolean;
    cached: boolean;
    referenceOnly: boolean;
  };
  colors?: { mode: string; up: string; down: string };
  sent: Condition[];
  paused: boolean;
  mode: string;
  available: boolean;
  polling: boolean;
}
export const conditionNames = { upper: '股价涨到', lower: '股价跌到', rise: '日涨幅达到', fall: '日跌幅达到' };

export function conditionLabel(key: Condition, unit: string) {
  return unit === '点' ? conditionNames[key].replace('股价', '指数') : conditionNames[key];
}
export function describeCondition(key: Condition, target: number, unit: string) {
  return conditionLabel(key, unit) + ' ' + target + (key === 'upper' || key === 'lower' ? ' ' + unit : '%');
}
export function ruleError(key: Condition, value: unknown): string {
  const percent = key === 'rise' || key === 'fall';
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    return percent ? '请输入大于 0 的百分比' : '请输入大于 0 的目标价';
  if (percent && value > 1000) return '涨跌幅不能超过 1000%';
  return '';
}

export function parseThreshold(key: Condition, input: string): number {
  const percent = key === 'rise' || key === 'fall';
  let text = input.trim();
  if (percent) text = text.replace(/[%％]$/, '').trim();
  if (key === 'fall') text = text.replace(/^[-−]/, '');
  else if (key === 'rise') text = text.replace(/^\+/, '');
  return /^(?:\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
}
export const boundsError = '涨到的价格要高于跌到的价格';
export function invalidBounds(rule: PriceAlertRule) {
  return rule.upper !== undefined && rule.lower !== undefined && rule.upper <= rule.lower;
}
export function validateRule(input: unknown): PriceAlertRule {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('提醒条件无效');
  const result: PriceAlertRule = {};
  for (const [key, value] of Object.entries(input)) {
    if (!conditions.includes(key as Condition)) throw new Error('无法识别提醒条件');
    const message = ruleError(key as Condition, value);
    if (message) throw new Error(message);
    result[key as Condition] = value as number;
  }
  if (invalidBounds(result)) throw new Error(boundsError);
  return result;
}
export function sameRule(left: PriceAlertRule, right: PriceAlertRule) {
  return conditions.every((key) => left[key] === right[key]);
}
export function alertMatches(key: Condition, target: number, price: number | null, percent: number | null) {
  if (key === 'upper' || key === 'lower')
    return price !== null && Number.isFinite(price) && (key === 'upper' ? price >= target : price <= target);
  return percent !== null && Number.isFinite(percent) && (key === 'rise' ? percent >= target : percent <= -target);
}
export function priceDecimals(priceText: string) {
  return Math.min(6, Math.max(2, priceText.split('.')[1]?.length || 0));
}
export function presetPrice(price: number, change: number, decimals: number) {
  const scale = 10 ** decimals;
  const value = Math.round((price * scale * (100 + change)) / 100 + 1e-8) / scale;
  return value > 0 && (change > 0 ? value > price : value < price) ? value.toFixed(decimals) : '';
}
