export {};
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const api = acquireVsCodeApi(),
  token = document.body.dataset.token;
const post = (action: string, payload = {}) => api.postMessage({ action, token, ...payload });
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
const select = (id: string) => el<HTMLSelectElement>(id);
const click = (id: string, fn: () => void) => el(id).addEventListener('click', fn);
const text = (id: string, value: string) => (el(id).textContent = value);
type Entry = { kind: 'stock' | 'fund'; code: string; name: string; currency?: string };
type Row = Entry & {
  price?: number;
  asOf?: string;
  cached: boolean;
  quantity: number;
  averageCost: number | null;
  costBasis: number;
  marketValue: number | null;
  realizedPnl: number;
  unrealizedPnl: number | null;
  totalPnl: number | null;
  dividends: number;
  fees: number;
};
type Trade = Entry & {
  date: string;
  id: string;
  type: keyof typeof labels;
  quantity: number;
  price?: number;
  fee?: number;
  amount?: number;
  note?: string;
};
type State = {
  entries: Entry[];
  rows: Row[];
  revision: number;
  today: string;
  warning: string;
  history?: Trade[];
  intent?: string;
};
const labels = { buy: '买入', sell: '卖出', dividend: '分红', fee: '费用', adjust: '持仓调整' };
const key = (r: Entry) => r.kind + ':' + r.code;
const codeName = (r: Entry) => (r.kind === 'stock' ? 'A 股' : '基金') + ' · ' + r.code;
const fmt = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 });
function num(v?: number | null, exact = false) {
  return v == null || !Number.isFinite(v) ? '—' : (exact ? decimal : fmt).format(v);
}
const signed = (n: number | null) => (n === null ? '—' : (n > 0 ? '+' : '') + num(n));
function node<K extends keyof HTMLElementTagNameMap>(tag: K, value = '', className = '') {
  const n = document.createElement(tag);
  n.className = className;
  n.textContent = value;
  return n;
}
function button(label: string, action: () => void, style = 'link') {
  const b = node('button', label, style);
  b.onclick = action;
  return b;
}
function paint(n: HTMLElement, value: number | null) {
  n.textContent = signed(value);
  n.classList.toggle('positive', !!value && value > 0);
  n.classList.toggle('negative', !!value && value < 0);
}
let data: State,
  history: Trade[] = [],
  names = new Map<string, Entry>(),
  currency = 'CNY',
  mode = 'positions',
  page = 0;
const limit = 20;
const inCurrency = (r: Entry) => (r.currency || 'CNY') === currency;
const dialog = el<HTMLDialogElement>('dialog');
document.querySelector('main')!.inert = true;
let timer: number | undefined;
function notify(msg: string) {
  text('notice', msg);
  el('notice').hidden = false;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => (el('notice').hidden = true), 4500);
}
function overview() {
  const rows = data.rows.filter(inCurrency);
  const held = rows.filter((r) => r.quantity > 0),
    priced = held.filter((r) => r.marketValue !== null);
  const missing = held.length - priced.length,
    cached = priced.filter((r) => r.cached).length;
  const sum = (
    field: 'realizedPnl' | 'unrealizedPnl' | 'costBasis' | 'fees' | 'dividends' | 'marketValue' | 'totalPnl'
  ) => rows.reduce((a, r) => a + (r[field] ?? 0), 0);
  const total = sum('marketValue');
  text('mv-label', (missing ? '已报价市值' : '持仓市值') + ' · ' + currency);
  text('mv', held.length && !priced.length ? '—' : num(total));
  paint(el('total'), missing ? null : sum('totalPnl'));
  const metrics = el('metrics');
  metrics.replaceChildren();
  for (const [label, field] of [
    ['持仓成本', 'costBasis'],
    ['浮动盈亏', 'unrealizedPnl'],
    ['已实现盈亏', 'realizedPnl'],
    ['现金分红', 'dividends'],
    ['累计费用', 'fees']
  ] as const) {
    const wrap = node('div'),
      n = node('b', num(sum(field)));
    if (field === 'realizedPnl' || field === 'unrealizedPnl')
      paint(n, field === 'unrealizedPnl' && missing ? null : sum(field));
    wrap.append(node('span', label), n);
    metrics.append(wrap);
  }
  text(
    'coverage',
    [
      '共 ' + held.length + ' 项持仓，' + priced.length + ' 项有报价',
      cached ? cached + ' 项使用缓存' : '',
      missing ? '缺少 ' + missing + ' 项报价，分布仅含已报价资产，暂不汇总浮动及总盈亏' : '',
      '不同币种单独汇总'
    ]
      .filter(Boolean)
      .join(' · ')
  );
  text('count', String(held.length));
  const svg = el('donut'),
    legend = el('legend');
  svg.replaceChildren();
  legend.replaceChildren();
  let parts = priced
    .sort((a, b) => b.marketValue! - a.marketValue!)
    .map((r) => ({ name: r.name || r.code, value: r.marketValue! }));
  if (parts.length > 5)
    parts = [...parts.slice(0, 4), { name: '其他', value: parts.slice(4).reduce((s, r) => s + r.value, 0) }];
  let offset = 0;
  const ring = (cls: string, share: number) => {
    const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    for (const [attr, v] of Object.entries({
      cx: '60',
      cy: '60',
      r: '50',
      class: cls,
      pathLength: '100',
      'stroke-dasharray': Math.max(share - 0.6, share * 0.8) + ' 100',
      'stroke-dashoffset': String(-offset)
    }))
      c.setAttribute(attr, v);
    svg.append(c);
    offset += share;
  };
  if (!parts.length) {
    ring('neutral', 100);
    legend.append(node('small', held.length ? '等待有效报价' : '暂无持仓'));
  }
  parts.forEach((p, i) => {
    const share = (p.value / total) * 100,
      cls = 'part' + i;
    ring(cls, share);
    const line = node('div'),
      name = node('span', p.name);
    name.title = p.name;
    line.append(node('i', '', cls), name, node('b', share.toFixed(1) + '%'));
    legend.append(line);
  });
}
function table() {
  const holdings = mode === 'positions',
    filter = select('filter').value,
    term = input('search').value.trim().toLowerCase();
  for (const id of ['positions', 'history']) el(id).setAttribute('aria-pressed', String(id === mode));
  const head = node('tr');
  const columns = holdings
    ? ['资产', '数量', '均价 / 现价', '持仓市值', '浮动盈亏', '已实现盈亏', '总盈亏', '操作']
    : ['日期', '资产', '类型', '数量', '价格 / 金额', '费用', '备注', '操作'];
  for (const col of columns) head.append(node('th', col));
  el('head').replaceChildren(head);
  const matched = (r: Entry) =>
    inCurrency(r) &&
    (!filter || r.kind === filter) &&
    ((names.get(key(r))?.name || r.name || '') + r.code).toLowerCase().includes(term);
  const list = holdings
    ? data.rows
        .filter(matched)
        .sort((a, b) => Number(b.quantity > 0) - Number(a.quantity > 0) || (b.marketValue || 0) - (a.marketValue || 0))
    : history.filter(matched);
  const pages = Math.ceil(list.length / limit);
  page = Math.max(0, Math.min(page, pages - 1));
  const fragment = document.createDocumentFragment();
  for (const item of list.slice(page * limit, (page + 1) * limit)) {
    const tr = node('tr'),
      asset = node('td'),
      actions = node('td'),
      title = names.get(key(item))?.name || item.code;
    const name = button(title, () => post('open', { key: key(item) }), 'name');
    name.title = title + ' · 打开详情';
    asset.append(name, node('small', codeName(item)));
    if (!('type' in item)) {
      const price = node('td', num(item.averageCost, true) + ' / ' + num(item.price, true));
      if (item.asOf) price.append(node('small', (item.cached ? '缓存 · ' : '') + item.asOf));
      const qty = node('td', item.quantity ? num(item.quantity, true) : '已清仓');
      qty.append(node('small', '成本 ' + num(item.costBasis)));
      tr.append(asset, qty, price, node('td', num(item.marketValue)));
      for (const [i, value] of [item.unrealizedPnl, item.realizedPnl, item.totalPnl].entries()) {
        const cell = node('td');
        paint(cell, value);
        if (i === 0 && value !== null && item.costBasis > 0)
          cell.append(node('small', ((value / item.costBasis) * 100).toFixed(2) + '%'));
        tr.append(cell);
      }
      actions.append(
        button('记账', () => openForm(undefined, key(item))),
        button('流水', () => {
          mode = 'history';
          input('search').value = item.code;
          page = 0;
          table();
        })
      );
    } else {
      const memo = node('td', item.note || '—', 'memo');
      memo.title = item.note || '';
      tr.append(
        node('td', item.date),
        asset,
        node('td', labels[item.type]),
        node('td', item.price || item.type === 'adjust' ? num(item.quantity, true) : '—'),
        node('td', num(item.price ?? item.amount, !!item.price)),
        node('td', num(item.type === 'fee' ? item.amount : item.fee)),
        memo
      );
      actions.append(
        button('编辑', () => openForm(item)),
        button('删除', () => post('delete', { id: item.id, revision: data.revision }), 'link danger')
      );
    }
    tr.append(actions);
    Array.from(tr.cells).forEach((cell, index) => (cell.dataset.label = columns[index]));
    fragment.append(tr);
  }
  el('grid').dataset.mode = mode;
  el('rows').replaceChildren(fragment);
  el('grid').hidden = !list.length;
  el('empty').hidden = !!list.length;
  const empty = !history.length;
  el('empty').querySelector('h2')!.textContent = empty ? '还没有交易记录' : '没有匹配的记录';
  el('empty').querySelector('p')!.textContent = empty
    ? data.entries.length
      ? '从一笔买入开始，或导入已有账本。'
      : '请先在侧栏添加自选股票或基金，也可以直接导入账本。'
    : '试试切换资产类型、币种或清空搜索。';
  el('first').hidden = !empty || !data.entries.length;
  text('result', '共 ' + list.length + (holdings ? ' 项资产' : ' 笔交易'));
  el('pager').hidden = pages < 2;
  text('page', page + 1 + ' / ' + pages);
  input('prev').disabled = page === 0;
  input('next').disabled = page + 1 >= pages;
}

let editingId: string | undefined,
  revision = 0;
function fields() {
  const v = select('type').value,
    trade = v === 'buy' || v === 'sell',
    adjust = v === 'adjust';
  for (const [id, visible] of Object.entries({ quantity: trade || adjust, price: trade, amount: !trade, fee: trade })) {
    el(id + '-wrap').hidden = !visible;
    input(id).disabled = !visible;
  }
  text('amount-label', adjust ? '持仓总成本' : '金额');
  el('form-error').hidden = true;
}
function openForm(row?: Trade, selected?: string) {
  if (!data?.entries.length) {
    notify('请先在侧栏添加自选股票或基金');
    return;
  }
  editingId = row?.id;
  revision = data.revision;
  text('form-title', row ? '编辑交易' : '记一笔');
  const asset = select('asset'),
    type = select('type');
  asset.replaceChildren(...data.entries.map((entry) => new Option(entry.name + ' · ' + codeName(entry), key(entry))));
  asset.value = row ? key(row) : selected || key(data.entries.find(inCurrency) || data.entries[0]);
  asset.disabled = type.disabled = !!row;
  el('adjust-option').hidden = row?.type !== 'adjust';
  type.value = row?.type || 'buy';
  input('date').value = row?.date || data.today;
  input('date').max = data.today;
  for (const field of ['quantity', 'price', 'amount', 'fee', 'note'] as const)
    input(field).value = String(row?.[field] ?? '');
  fields();
  input('save').disabled = false;
  dialog.showModal();
}
function formError(message: string) {
  el('form-error').hidden = false;
  text('form-error', message);
}
el('form').onsubmit = (e) => {
  e.preventDefault();
  const type = select('type').value;
  for (const id of ['quantity', 'price', 'amount']) {
    if (!input(id).disabled && type !== 'adjust' && !(input(id).valueAsNumber > 0))
      return formError('数量、价格或金额必须大于零。');
  }
  input('save').disabled = true;
  post('save', {
    revision,
    data: {
      id: editingId,
      key: select('asset').value,
      type,
      date: input('date').value,
      quantity: input('quantity').valueAsNumber,
      price: input('price').valueAsNumber,
      amount: input('amount').valueAsNumber,
      fee: input('fee').value ? input('fee').valueAsNumber : undefined,
      note: input('note').value.trim()
    }
  });
};
function switchTab(id: string) {
  mode = id;
  page = 0;
  input('search').value = '';
  select('filter').value = '';
  table();
}
for (const id of ['positions', 'history']) click(id, () => switchTab(id));
for (const id of ['close', 'cancel']) click(id, () => dialog.close());
for (const id of ['refresh', 'import', 'export']) click(id, () => post(id));
for (const id of ['add', 'first']) click(id, () => openForm());
select('type').onchange = fields;
select('currency').onchange = () => {
  currency = select('currency').value;
  page = 0;
  overview();
  table();
};
input('search').oninput = select('filter').onchange = () => {
  page = 0;
  table();
};
click('prev', () => {
  page--;
  table();
});
click('next', () => {
  page++;
  table();
});
window.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || m.token !== token) return;
  if (m.type === 'error') {
    input('save').disabled = false;
    if (dialog.open && !m.committed) formError(m.message);
    else {
      dialog.close();
      notify(m.message);
    }
    return;
  }
  if (m.type === 'saved') {
    dialog.close();
    notify('交易已保存');
    return;
  }
  if (m.type === 'notice') {
    notify(m.message);
    return;
  }
  if (m.type !== 'state') return;
  const changed = !data || m.revision !== data.revision;
  data = m;
  document.querySelector('main')!.inert = false;
  if (data.history) history = data.history;
  names = new Map(data.entries.map((entry) => [key(entry), entry]));
  const currencies = [...new Set(data.rows.map((r) => r.currency || 'CNY'))];
  if (!currencies.includes(currency)) currency = currencies[0] || 'CNY';
  const selector = select('currency');
  selector.hidden = currencies.length < 2;
  selector.replaceChildren(...currencies.map((c) => new Option(c, c)));
  selector.value = currency;
  el('warning').hidden = !data.warning;
  text('warning', data.warning);
  overview();
  if (mode === 'positions' || changed || data.intent) table();
  if (data.intent) {
    if (dialog.open) dialog.close();
    if (data.intent === 'add') openForm();
    else if (data.intent !== 'overview') {
      switchTab('history');
      if (data.intent !== 'history')
        notify(data.intent === 'edit' ? '请在流水中选择要编辑的交易' : '请在流水中选择要删除的交易');
    }
  }
});
post('ready');
