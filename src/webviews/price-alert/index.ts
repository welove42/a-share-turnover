import {
  alertMatches,
  boundsError,
  conditions,
  conditionLabel,
  describeCondition,
  invalidBounds,
  parseThreshold,
  presetPrice,
  priceDecimals,
  ruleError,
  sameRule,
  type AlertContext,
  type Condition,
  type PriceAlertRule
} from '../../shared/price-alerts';
import { elements } from '../shared/dom';

const api = acquireVsCodeApi();
const token = document.body.dataset.token;
const post = (type: string, data = {}) => api.postMessage({ type, token, ...data });
const el = elements<
  Record<Condition, HTMLInputElement> & {
    form: HTMLFormElement;
    fields: HTMLFieldSetElement;
    clear: HTMLButtonElement;
    save: HTMLButtonElement;
    cancel: HTMLButtonElement;
    confirm: HTMLDialogElement;
    fix: HTMLButtonElement;
  }
>();
let context: AlertContext;
let saved: PriceAlertRule = {};
let busy = false;
let savedMessage = '';
let lastBase = '';
const isPrice = (key: Condition) => key === 'upper' || key === 'lower';
const isUp = (key: Condition) => key === 'upper' || key === 'rise';
const formatPct = (n: number) => (n > 0 ? '+' : '') + n.toFixed(2) + '%';
function message(id: string, value: string) {
  const field = el(id);
  field.textContent = value;
  field.hidden = !value;
}

function header() {
  const { symbol, market, name, quote: q, paused, mode, available, polling, unit } = context;
  const palette = context.colors;
  for (const [key, color] of [
    ['rise', palette?.up],
    ['fall', palette?.down]
  ] as const) {
    const value =
      palette?.mode === 'neutral'
        ? 'var(--fg)'
        : palette?.mode === 'custom' && /^#[\da-f]{6}$/i.test(color || '')
          ? color
          : '';
    if (value) document.body.style.setProperty('--' + key, value);
    else document.body.style.removeProperty('--' + key);
  }
  el('name').textContent = name;
  el('code').textContent = symbol;
  el('market').textContent = { a: 'A 股', hk: '港股', us: '美股 · 常规盘' }[market];
  el('last').textContent = q ? q.priceText + ' ' + unit : '暂无报价';
  el('change').textContent = q && q.percent !== null ? formatPct(q.percent) : '';
  el('change').className = q?.percent ? (q.percent > 0 ? 'up' : 'down') : '';
  el('date').textContent = q?.referenceOnly
    ? q.time
    : q
      ? (q.cached ? '缓存 · ' : q.fresh ? '' : '最近报价 · ') + q.time + (market === 'us' ? ' 美东' : ' 北京')
      : '仍可手动设置提醒';
  el('base').textContent = q
    ? '按' +
      (q.referenceOnly ? '昨收' : q.fresh ? '现价' : '参考价') +
      ' ' +
      q.priceText +
      ' ' +
      unit +
      ' 换算，保存后价格固定'
    : '请手动输入目标价';
  for (const key of ['upper', 'lower'] as const) {
    el('unit-' + key).textContent = unit;
    el('label-' + key).textContent = conditionLabel(key, unit);
    el('erase-' + key).setAttribute('aria-label', '清除' + conditionLabel(key, unit) + '条件');
  }
  const disabled = mode === 'never';
  const reason = !available
    ? '已移出自选。重新添加后可继续设置。'
    : disabled
      ? '自选股提醒已关闭，保存后也不会弹窗。'
      : paused
        ? '自选行情已暂停，恢复后才会监测。'
        : '';
  el('banner').hidden = !reason;
  el('reason').textContent = reason;
  el('fix').hidden = !available || (!disabled && !paused);
  el('fix').textContent = disabled ? '打开提醒设置' : '恢复自选行情';
  el('fix').onclick = () => post(disabled ? 'settings' : 'resume');
  el('note').textContent =
    (market === 'us' ? '仅按美股常规盘行情提醒。' : '') +
    (polling ? '使用交易时段的有效报价。' : '当前不在提醒时段，恢复交易后按新行情判断。') +
    (mode === 'whenVisible' ? '老板键开启时静默。' : mode === 'always' ? '老板键开启时仍会弹窗。' : '');
  const nextBase = (q?.priceText || '') + '|' + unit;
  if (nextBase !== lastBase) {
    const first = !lastBase;
    lastBase = nextBase;
    for (const key of conditions) if (first || isPrice(key)) presets(key);
  }
}
function presets(key: Condition) {
  const host = el('presets-' + key),
    q = context.quote;
  const price = isPrice(key),
    up = isUp(key);
  if (price && !q) {
    host.replaceChildren();
    return;
  }
  const old = Array.from(host.querySelectorAll('button'));
  const active = new Set<HTMLButtonElement>();
  for (const n of price ? [1, 3, 5] : [3, 5, 7]) {
    const direction = up ? n : -n;
    const value = price && q ? presetPrice(q.price, direction, priceDecimals(q.priceText)) : String(n);
    if (!value) continue;
    const b = old.find((item) => item.dataset.change === String(direction)) || document.createElement('button');
    b.dataset.change = String(direction);
    active.add(b);
    b.type = 'button';
    b.dataset.value = value;
    b.textContent = price ? (up ? '+' : '−') + n + '%' : n + '%';
    b.title = el('label-' + key).textContent + ' ' + value + (price ? ' ' + context.unit : '%');
    b.setAttribute('aria-label', b.title);
    b.onclick = () => {
      if (busy || !context.available) return;
      el(key).value = value;
      change();
      el(key).focus();
    };
    if (!b.parentElement) host.append(b);
  }
  for (const b of old) if (!active.has(b)) b.remove();
}

function preview(key: Condition, target: number) {
  const q = context.quote;
  const unit = context.unit;
  const reached = q?.fresh && alertMatches(key, target, q.price, q.percent);
  let detail = '';
  if (isPrice(key)) {
    if (q && q.price > 0) {
      const gap = (target / q.price - 1) * 100;
      detail = gap === 0 ? '等于参考价' : (gap > 0 ? '高于' : '低于') + '参考价 ' + Math.abs(gap).toFixed(2) + '%';
    }
  } else if (q?.previousClose && (q.fresh || q.referenceOnly) && target <= 1000) {
    const price = q.previousClose * (1 + ((isUp(key) ? 1 : -1) * target) / 100);
    if (price > 0)
      detail = '按昨收 ' + q.previousClose + ' 折算约 ' + price.toFixed(priceDecimals(q.priceText)) + ' ' + unit;
  }
  if (context.sent.includes(key)) return '这项今天已提醒，下个交易日重新判断';
  if (reached && !context.paused && context.mode !== 'never')
    return saved[key] === target ? '当前行情已满足此条件' : '已满足此条件，保存后可能立即提醒';
  return detail;
}

function read() {
  const values: PriceAlertRule = {};
  const errors: Partial<Record<Condition, string>> = {};
  for (const key of conditions) {
    const raw = el(key).value.trim();
    if (!raw) continue;
    const n = parseThreshold(key, raw);
    const problem = ruleError(key, n);
    if (problem) errors[key] = problem;
    else values[key] = n;
  }
  if (invalidBounds(values)) errors.lower = boundsError;
  return { values, errors };
}

function update() {
  const { values, errors } = read();
  const count = Object.keys(saved).length;
  const invalid = Object.keys(errors).length > 0;
  const dirty = invalid || !sameRule(values, saved);
  const clearing = count > 0 && !Object.keys(values).length && !invalid;
  el('fields').disabled = busy || !context.available;
  el('cancel').disabled = busy;
  el('save').disabled = busy || !context.available || invalid || !dirty;
  el('clear').disabled = busy || !context.available;
  el('clear').hidden = !count || clearing;
  el('save').textContent = busy ? '保存中…' : clearing ? '确认清除…' : '保存提醒';
  el('cancel').textContent = dirty || (!count && !savedMessage) ? '取消' : '关闭';
  el('feedback').textContent = savedMessage;
  const summary = conditions
    .filter((k) => values[k] !== undefined)
    .map((k) => describeCondition(k, values[k]!, context.unit))
    .join('，或');
  message(
    'summary',
    invalid
      ? ''
      : clearing
        ? '将清除这只股票的全部自定义提醒'
        : summary
          ? (dirty ? '保存后' : '已设置') + ' · ' + summary
          : ''
  );
  el('status').textContent = busy
    ? '正在保存'
    : dirty
      ? '有未保存的更改'
      : count
        ? '已设置 ' + count + ' 项'
        : '未设置';
  el('status').classList.toggle('active', !dirty && !!count);
  el('status').classList.toggle('dirty', dirty);
  for (const key of conditions) {
    const input = el(key),
      value = values[key];
    const problem = errors[key];
    const hint =
      problem || (value !== undefined ? preview(key, value) : saved[key] !== undefined ? '保存后取消这一项' : '');
    const row = el('row-' + key);
    row.classList.toggle('invalid', !!problem);
    row.classList.toggle('filled', !!value && !problem);
    input.setAttribute('aria-invalid', String(!!problem));
    el('erase-' + key).hidden = !input.value;
    message('hint-' + key, hint);
    el('presets-' + key)
      .querySelectorAll('button')
      .forEach((b) => {
        b.classList.toggle('chosen', Number(b.dataset.value) === value);
        b.setAttribute('aria-pressed', String(Number(b.dataset.value) === value));
      });
  }
}
function change() {
  savedMessage = '';
  message('error', '');
  update();
}
function load(rule: PriceAlertRule) {
  saved = rule;
  for (const key of conditions) el(key).value = rule[key] === undefined ? '' : String(rule[key]);
  message('error', '');
  header();
  update();
}
function clear() {
  if (!Object.keys(saved).length || busy || !context.available) return;
  el('confirm-note').textContent =
    '将清除 ' + context.name + ' 的 ' + Object.keys(saved).length + ' 项自定义条件。其他股票和异常波动提醒不受影响。';
  el('confirm').showModal();
}
function submit(rule: PriceAlertRule, clearing = false) {
  if (busy || !context.available) return;
  busy = true;
  savedMessage = '';
  message('error', '');
  update();
  post('save', { rule, clear: clearing });
}
for (const key of conditions) {
  el(key).oninput = change;
  el('erase-' + key).onclick = () => {
    el(key).value = '';
    change();
    el(key).focus();
  };
}
el('clear').onclick = clear;
el('keep').onclick = () => el('confirm').close();
el('remove').onclick = () => {
  el('confirm').close();
  submit({}, true);
};
el('cancel').onclick = () => {
  if (!busy) post('cancel');
};
el('form').onsubmit = (event) => {
  event.preventDefault();
  if (el('save').disabled) return;
  const { values, errors } = read();
  if (Object.keys(errors).length) return;
  if (!Object.keys(values).length) clear();
  else submit(values);
};
window.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || m.token !== token) return;
  if (m.type === 'init' || m.type === 'saved') {
    const init = m.type === 'init';
    busy = false;
    context = m.context;
    savedMessage = init ? '' : Object.keys(m.rule).length ? '已保存' : '已清除';
    load(m.rule);
    if (init) el(conditions.find((k) => saved[k] !== undefined) || 'upper').focus({ preventScroll: true });
  } else if (m.type === 'context') {
    context = m.context;
    if (!context.available && el('confirm').open) el('confirm').close();
    header();
    update();
  } else if (m.type === 'error') {
    busy = false;
    update();
    message('error', m.message);
  }
});
post('ready');
