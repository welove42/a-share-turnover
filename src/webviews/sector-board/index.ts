import { sectorHeatmapWeight, selectSectorHeatmapRows, type SectorHeatmapMode } from '../../shared/sector-heatmap';
import { discussionRows } from '../shared/discussion';
import { DanmakuPlayer } from '../shared/danmaku';
import { createAttributionView } from './attribution-view';
interface Row {
  code: string;
  name: string;
  percent: number;
  volume: number | null;
  amount: number | null;
  turnover: number | null;
  marketCap: number | null;
  up: number | null;
  down: number | null;
  leader: string;
  leaderPercent: number | null;
  timestamp: number | null;
}
interface Snapshot {
  category: string;
  rows: Row[];
  total: number;
  fetchedAt: number;
  source: string;
  sourceId?: 'eastmoney' | 'sina';
  notice?: string;
}
declare function acquireVsCodeApi(): { postMessage(value: unknown): void };
const vscode = acquireVsCodeApi(),
  token = document.body.dataset.token;
const $ = (id: string) => document.getElementById(id)!;
let category = 'industry',
  direction = 'gainers',
  view = 'table',
  sort = 'percent',
  mapSort: SectorHeatmapMode = 'amount',
  page = 1,
  data: Snapshot | null = null,
  stale = false;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
const post = (action: string, value?: unknown) => vscode.postMessage({ token, action, value });
const attribution = createAttributionView(post);
let queryId = 0, configRevision = 0;
const query = () => ({ view, sort, mapSort, page, search: ($('search') as HTMLInputElement).value.trim() });
function requestPage() {
  data = null;
  clearDetail(false);
  render();
  $('status').textContent = '正在获取板块数据…';
  vscode.postMessage({ token, action: 'query', value: query(), queryId: ++queryId });
}
const n = (x: number | null) => (x == null ? '—' : x.toFixed(2));
const pct = (x: number | null) => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);
const scale = (x: number | null, unit: string) =>
  x == null
    ? '—'
    : x >= 1e8
      ? `${(x / 1e8).toFixed(2)}亿${unit}`
      : x >= 1e4
        ? `${(x / 1e4).toFixed(2)}万${unit}`
        : `${x.toFixed(0)}${unit}`;
const time = (stamp: number) => new Date(stamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
function line(row: Row) {
  return `${row.name}  ${pct(row.percent)}  ·  成交额 ${scale(row.amount, '元')}  ·  成交量 ${scale(row.volume, '手')}  ·  换手 ${row.turnover === null ? '—' : n(row.turnover) + '%'}  ·  总市值 ${scale(row.marketCap, '元')}  ·  上涨 ${row.up ?? '—'} / 下跌 ${row.down ?? '—'}  ·  领涨 ${row.leader || '—'} ${pct(row.leaderPercent)}`;
}
let selectedCode = '';
let discussionEnabled = false;
interface DiscussionItem { text: string; author: string; source: string; time: string }
let discussionPlayer: DanmakuPlayer | undefined;
// 更新插件时保留的旧页面可能只有原来的行情详情。
const hasDiscussion = ['detail-name', 'detail-quote', 'discussion-close', 'discussion-status',
  'discussion-lane', 'discussion-list', 'discussion-summary'].every(id => document.getElementById(id));
const discussionToggle = hasDiscussion ? document.getElementById('discussion-toggle') as HTMLButtonElement | null : null;
const discussionDetails = document.getElementById('discussion-details') as HTMLDetailsElement | null;
function resetDiscussion() {
  if (!discussionToggle || !discussionDetails) return;
  discussionPlayer?.reset();
  $('discussion-list').replaceChildren();
  discussionDetails.hidden = true;
  discussionDetails.open = false;
  $('discussion-status').textContent = '';
  discussionToggle.disabled = true;
}
function clearDetail(notify: boolean) {
  if (selectedCode && notify && discussionToggle) post('discussion', '');
  selectedCode = '';
  $('detail').hidden = true;
  resetDiscussion();
}
function showQuote(row: Row) {
  if (!discussionToggle || !discussionDetails) { $('detail').textContent = line(row); return; }
  $('detail-name').textContent = row.name;
  $('detail-quote').textContent = line(row).slice(row.name.length).trim();
}
function select(row: Row) {
  $('detail').hidden = false;
  showQuote(row);
  if (row.code === selectedCode) return;
  selectedCode = row.code;
  if (!discussionToggle || !discussionDetails) return;
  resetDiscussion();
  post('discussion', selectedCode);
}
function showDiscussion(message) {
  if (!selectedCode || message.symbol !== selectedCode || !discussionToggle || !discussionDetails) return;
  discussionEnabled = message.enabled === true;
  const supported = message.supported === true;
  discussionToggle.hidden = !supported;
  discussionToggle.disabled = !supported;
  discussionToggle.setAttribute('aria-checked', String(discussionEnabled));
  const items: DiscussionItem[] = supported && discussionEnabled && Array.isArray(message.items)
    ? message.items.filter((item) => typeof item?.text === 'string') : [];
  const rows = discussionRows(items);
  $('discussion-list').replaceChildren(...rows);
  discussionDetails.hidden = !rows.length;
  if (!rows.length) discussionDetails.open = false;
  $('discussion-summary').textContent = `讨论 ${rows.length} 条`;
  let hint = '';
  if (!supported) hint = '此板块暂无讨论来源';
  else if (discussionEnabled) {
    if (message.status === 'loading') hint = rows.length ? '正在获取其他来源…' : '正在获取板块讨论…';
    else if (message.status === 'error') hint = '板块讨论来源暂不可用';
    else if (message.status === 'ready' && !rows.length) hint = '暂无符合条件的纯文字短评';
    if (message.notice) hint = message.notice;
    if (Array.isArray(message.unavailable) && message.unavailable.length) {
      const failed = message.unavailable.join('、') + '暂不可用';
      hint = message.notice ? message.notice + '；' + failed :
        rows.length ? failed : '已返回的来源暂无纯文字短评，' + failed;
    }
  }
  $('discussion-status').textContent = hint;
  if (supported && discussionEnabled) {
    discussionPlayer ??= new DanmakuPlayer($('discussion-lane'));
    discussionPlayer.setItems(items);
  } else {
    discussionPlayer?.reset();
  }
}
if (discussionToggle && discussionDetails) {
  discussionToggle.addEventListener('click', () => {
    if (!selectedCode || discussionToggle.disabled) return;
    const enabled = !discussionEnabled;
    if (!enabled) showDiscussion({ symbol: selectedCode, enabled, supported: true });
    discussionToggle.disabled = true;
    post('discussion-enabled', { code: selectedCode, enabled });
  });
  $('discussion-close').addEventListener('click', () => clearDetail(true));
}
function color(percent: number) {
  const level = Math.min(1, Math.abs(percent) / 6);
  return percent > 0
    ? `rgb(${Math.round(105 + 105 * level)},${Math.round(28 + 20 * level)},${Math.round(40 + 20 * level)})`
    : percent < 0
      ? `rgb(${Math.round(16 + 12 * level)},${Math.round(82 + 55 * level)},${Math.round(55 + 25 * level)})`
      : 'rgb(70,80,92)';
}
function updateButtons() {
  const inAttribution = !!attribution?.active;
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-category]'))
    el.classList.toggle('active', el.dataset.category === category);
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-direction]'))
    el.classList.toggle('active', el.dataset.direction === direction);
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-view]')) {
    if (el.dataset.view === 'attribution') el.hidden = !attribution;
    const selected = el.dataset.view === (inAttribution ? 'attribution' : view);
    el.classList.toggle('active', selected);
    el.setAttribute('aria-pressed', String(selected));
  }
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-map-sort]'))
    el.classList.toggle('active', el.dataset.mapSort === mapSort);
  $('table-view').hidden = inAttribution || view !== 'table';
  $('heatmap-view').hidden = inAttribution || view !== 'heatmap';
  $('directions').hidden = inAttribution || view === 'heatmap';
  for (const id of ['categories', 'status', 'source-note', 'summary', 'board-footnote', 'board-intro']) {
    const element = document.getElementById(id);
    if (element) element.hidden = inAttribution;
  }
  $('map-hint').textContent = mapSort === 'amount'
    ? '面积代表板块成交额，颜色代表涨跌幅；点击方块可查看详情。'
    : mapSort === 'gainers'
      ? '仅显示上涨板块，面积越大涨幅越高；点击方块可查看详情。'
      : '仅显示下跌板块，面积越大跌幅越深；点击方块可查看详情。';
  $('map-note').textContent = (mapSort === 'amount'
    ? '红涨绿跌，颜色越鲜明涨跌幅越大；缺少成交额的板块不绘制。'
    : '最多显示50个板块，不足50个时按实际数量展示，不包含平盘或相反方向的板块。')
    + '窗口较窄时可左右滚动。';
}
function render() {
  updateButtons();
  $('source-note').textContent = data?.notice || '';
  if (!data) {
    $('rows').replaceChildren();
    $('heatmap').replaceChildren();
    $('summary').textContent = '';
    $('count').textContent = '';
    $('coverage').textContent = '';
    for (const el of document.querySelectorAll<HTMLElement>('[data-page-info]')) el.textContent = '0 / 0 页';
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-page]')) b.disabled = true;
    return;
  }
  const quoteTimes = data.rows.map((r) => r.timestamp).filter((x): x is number => x !== null);
  $('status').textContent =
    `${data.source} · 获取时间 ${time(data.fetchedAt)}（北京）${quoteTimes.length ? ` · 最早行情 ${time(Math.min(...quoteTimes) * 1000)}` : ' · 未提供行情时间'}${stale ? ' · 上次数据' : ''}`;
  const search = ($('search') as HTMLInputElement).value.trim();
  $('summary').textContent = search && view === 'table'
    ? data.sourceId === 'sina' ? `在新浪板块中找到 ${data.total} 个结果，按页显示。` : '搜索全部板块：从最多100个候选中显示最多30个板块，可能不完整。'
    : `${category === 'industry' ? '行业' : '概念'}板块共 ${data.total} 个 · 数据按当前排序获取`;
  const list = data.rows;
  const pageSize = 30, pages = Math.ceil(data.total / pageSize);
  if (view === 'table' && pages && page > pages) { page = pages; requestPage(); return; }
  page = Math.max(1, Math.min(page, pages || 1));
  const start = (page - 1) * pageSize;
  $('count').textContent = search ? `本次找到 ${data.total} 个板块` : `共 ${data.total} 个板块`;
  for (const el of document.querySelectorAll<HTMLElement>('[data-page-info]'))
    el.textContent = `${pages ? page : 0} / ${pages} 页`;
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-page]'))
    b.disabled = b.dataset.page === 'previous' ? page <= 1 : page >= pages;
  const fragment = document.createDocumentFragment();
  list.forEach((row, i) => {
    const tr = document.createElement('tr');
    tr.tabIndex = 0;
    tr.title = '点击查看板块行情和讨论';
    tr.addEventListener('click', () => select(row));
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        select(row);
      }
    });
    const cells = [
      String(start + i + 1),
      row.name,
      pct(row.percent),
      scale(row.amount, '元'),
      scale(row.volume, '手'),
      row.turnover == null ? '—' : `${n(row.turnover)}%`,
      `${row.up ?? '—'} / ${row.down ?? '—'}`,
      `${row.leader || '—'} ${row.leaderPercent === null ? '' : pct(row.leaderPercent)}`
    ];
    cells.forEach((v, k) => {
      const td = document.createElement('td');
      td.textContent = v;
      if (k === 2) td.className = row.percent > 0 ? 'up' : row.percent < 0 ? 'down' : '';
      tr.appendChild(td);
    });
    fragment.appendChild(tr);
  });
  if (!list.length) {
    const tr = document.createElement('tr'), td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'empty';
    td.textContent = '没有找到匹配的板块';
    tr.appendChild(td);
    fragment.appendChild(tr);
  }
  $('rows').replaceChildren(fragment);
  if (view === 'heatmap') renderMap(data.rows);
}
// 按当前显示依据分配面积，保持方块接近正方形。
function renderMap(rows: Row[]) {
  const list = selectSectorHeatmapRows(rows, mapSort),
    map = $('heatmap');
  map.replaceChildren();
  const ranking = mapSort === 'amount' ? '成交额' : mapSort === 'losers' ? '跌幅' : '涨幅';
  $('coverage').textContent = `${ranking}排行 · 显示 ${list.length} 个 / 全部 ${data?.total ?? rows.length} 个板块`;
  if (!list.length) {
    map.textContent = mapSort === 'amount'
      ? '暂无可用于绘制云图的成交额数据'
      : mapSort === 'gainers' ? '暂无可展示的上涨板块' : '暂无可展示的下跌板块';
    return;
  }
  const width = map.clientWidth || 900, height = map.clientHeight || 760;
  const total = list.reduce((sum, r) => sum + sectorHeatmapWeight(r, mapSort), 0);
  const remaining = list.map((row) => ({ row, area: sectorHeatmapWeight(row, mapSort) / total * width * height }));
  const worst = (items: typeof remaining, side: number) => {
    if (!items.length || side <= 0) return Infinity;
    const sum = items.reduce((n, item) => n + item.area, 0), areas = items.map((item) => item.area), square = side * side;
    return Math.max(square * Math.max(...areas) / (sum * sum), (sum * sum) / (square * Math.min(...areas)));
  };
  const tile = (r: Row, x: number, y: number, w: number, h: number) => {
      const b = document.createElement('button');
      b.className = 'tile';
      b.style.left = `${x / width * 100}%`;
      b.style.top = `${y / height * 100}%`;
      b.style.width = `${w / width * 100}%`;
      b.style.height = `${h / height * 100}%`;
      b.style.backgroundColor = color(r.percent);
      b.title = line(r);
      b.setAttribute('aria-label', line(r));
      const name = document.createElement('strong'),
        p = document.createElement('span');
      name.textContent = r.name;
      p.textContent = pct(r.percent);
      b.append(name, p);
      b.addEventListener('click', () => select(r));
      map.appendChild(b);
  };
  let x = 0, y = 0, w = width, h = height;
  while (remaining.length) {
    const group = [remaining.shift()!];
    while (remaining.length && worst([...group, remaining[0]], Math.min(w, h)) <= worst(group, Math.min(w, h)))
      group.push(remaining.shift()!);
    const area = group.reduce((sum, item) => sum + item.area, 0);
    if (w >= h) {
      const strip = area / h;
      let position = y;
      for (const item of group) { const size = item.area / strip; tile(item.row, x, position, strip, size); position += size; }
      x += strip; w -= strip;
    } else {
      const strip = area / w;
      let position = x;
      for (const item of group) { const size = item.area / strip; tile(item.row, position, y, size, strip); position += size; }
      y += strip; h -= strip;
    }
  }
}
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (!attribution?.active && view === 'heatmap' && data) renderMap(data.rows); }).observe($('heatmap'));
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-category]'))
  b.addEventListener('click', () => {
    if (b.dataset.category !== category) post('category', b.dataset.category);
  });
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-direction]'))
  b.addEventListener('click', () => {
    sort = 'percent';
    page = 1;
    if (b.dataset.direction !== direction) post('direction', b.dataset.direction);
    else requestPage();
  });
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-view]'))
  b.addEventListener('click', () => {
    const next = b.dataset.view;
    if (next === 'attribution') {
      if (!attribution || attribution.active) return;
      clearTimeout(searchTimer);
      clearDetail(true);
      attribution.open();
      updateButtons();
      return;
    }
    if (next !== 'table' && next !== 'heatmap') return;
    const returning = !!attribution?.active;
    if (returning) attribution!.close();
    if (!returning || view !== next) page = 1;
    view = next;
    requestPage();
  });
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-map-sort]'))
  b.addEventListener('click', () => {
    if (b.dataset.mapSort !== mapSort) {
      mapSort = b.dataset.mapSort as SectorHeatmapMode;
      requestPage();
    }
  });
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-sort]'))
  b.addEventListener('click', () => {
    sort = b.dataset.sort!;
    page = 1;
    requestPage();
  });
for (const b of document.querySelectorAll<HTMLButtonElement>('[data-page]'))
  b.addEventListener('click', () => {
    page += b.dataset.page === 'previous' ? -1 : 1;
    requestPage();
  });
$('refresh').addEventListener('click', () => attribution?.active ? attribution.refresh() : post('refresh'));
$('search').addEventListener('input', () => { page = 1; clearTimeout(searchTimer); searchTimer = setTimeout(requestPage, 400); });
window.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || m.token !== token) return;
  if (m.type === 'attribution') { attribution?.receive(m); return; }
  if (attribution?.active) return;
  if (m.type === 'comments') { showDiscussion(m); return; }
  if (m.type === 'discussion-error' && selectedCode === m.code) { $('discussion-status').textContent = m.message; return; }
  if (m.type === 'state') {
    if ((m.queryId !== undefined && m.queryId !== queryId) ||
        (m.configRevision !== undefined && m.configRevision < configRevision)) return;
    const configChanged = m.category !== category || m.direction !== direction;
    const resetSort = m.direction !== direction && m.query?.sort === 'percent';
    if (m.query && (m.query.view !== view || m.query.search !== query().search ||
        (!configChanged && m.query.page !== page) || (!resetSort && m.query.sort !== sort) ||
        (m.query.mapSort && m.query.mapSort !== mapSort))) return;
    if (m.configRevision !== undefined) configRevision = m.configRevision;
    if (configChanged) { clearDetail(false); page = m.query?.page ?? 1; }
    if (resetSort) sort = 'percent';
    category = m.category;
    direction = m.direction;
    data = m.data;
    stale = !!m.stale;
    const selected = selectedCode && data?.rows.find((row) => row.code === selectedCode);
    if (selected) showQuote(selected);
    else if (selectedCode) clearDetail(false);
    render();
    if (!data) $('status').textContent = '正在获取板块数据…';
  }
  if (m.type === 'loading' || m.type === 'error' || m.type === 'message') $('status').textContent = m.message;
});
updateButtons();
post('ready');
