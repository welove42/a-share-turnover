const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function ui(missing = '') {
  let now = 0, timerId = 0;
  const timers = new Map();
  const schedule = (fn, ms) => { timers.set(++timerId, { fn, at: now + ms }); return timerId; };
  const advance = (ms) => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  };
  class Element {
    constructor(dataset = {}) {
      const classes = new Set();
      Object.assign(this, { dataset, children: [], listeners: {}, textContent: '', value: '', hidden: false, disabled: false, style: { setProperty(key, value) { this[key] = String(value); } }, classList: {
        contains: (name) => classes.has(name),
        toggle: (name, active = !classes.has(name)) => { if (active) classes.add(name); else classes.delete(name); return active; }
      } });
    }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    fire(name) { if (!this.disabled) this.listeners[name]?.({ key: '', preventDefault() {} }); }
    appendChild(child) { this.children.push(child); return child; }
    append(...children) { children.forEach(child => { child.parentElement = this; child.insertedAt = now; }); this.children.push(...children); }
    replaceChildren(...children) { this.children.forEach(child => child.parentElement = null); this.children = children.flatMap((child) => child.fragment ? child.children : [child]); }
    getBoundingClientRect() {
      if (this.className !== 'danmaku-item') return { width: 900, left: 0, right: 900 };
      const width = this.textContent.length * 12 + 20;
      const left = 900 - (now - (this.insertedAt ?? now)) / 10;
      return { width, left, right: left + width };
    }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.parentElement = null;
    }
    setAttribute(key, value) { this[key] = String(value); }
  }
  const ids = new Map();
  const get = (id) => { if (!ids.has(id)) ids.set(id, new Element()); return ids.get(id); };
  const controls = {
    '[data-category]': ['industry', 'concept'].map((value) => new Element({ category: value })),
    '[data-direction]': ['gainers', 'losers'].map((value) => new Element({ direction: value })),
    '[data-view]': ['table', 'heatmap', 'attribution'].map((value) => new Element({ view: value })),
    '[data-period]': ['day', '5m', '30m'].map(period => new Element({ period })),
    '[data-attribution-group]': ['industry','concept'].map(attributionGroup => new Element({ attributionGroup })),
    '[data-map-sort]': ['amount', 'gainers', 'losers'].map((value) => new Element({ mapSort: value })),
    '[data-sort]': ['percent', 'amount', 'volume'].map((value) => new Element({ sort: value })),
    '[data-page]': ['previous', 'next', 'previous', 'next'].map((value) => new Element({ page: value })),
    '[data-page-info]': [new Element(), new Element()]
  };
  const messages = [], listeners = {};
  const document = { body: { dataset: { token: 'test' } }, addEventListener: (name, fn) => { listeners[name] = fn; }, getElementById: id => id === missing ? null : get(id), querySelectorAll: (s) => controls[s] || [], createElement: () => new Element(), createDocumentFragment: () => Object.assign(new Element(), { fragment: true }) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dist/webviews/sector-board.js'), 'utf8'), {
    document, window: { addEventListener: (name, fn) => { listeners[name] = fn; } }, acquireVsCodeApi: () => ({ postMessage: (message) => messages.push(message) }),
    Date: class extends Date { static now() { return now; } }, Math, Number, String, Set, setTimeout: schedule, clearTimeout: id => timers.delete(id)
  });
  const state = (count, page = 1, sort = 'percent', search = '', category = 'industry', direction = 'gainers', view = 'table', mapSort = 'amount') => listeners.message({ data: { token: 'test', type: 'state', category, direction, query: { view,page,sort,search,mapSort }, data: { source: '测试', fetchedAt: 0, total: count, rows: Array.from({ length: view === 'heatmap' ? Math.min(50,count) : Math.min(30, Math.max(0,count-(page-1)*30)) }, (_, i) => ({ code: `BK${1000 + i}`, name: `板块${i}`, percent: i, amount: 100 + i, volume: i, turnover: null, marketCap: null, up: 1, down: 0, leader: '', leaderPercent: null, timestamp: null })) } } });
  const receive = (message) => listeners.message({ data: { token: 'test', ...message } });
  return { get, controls, messages, state, receive, advance };
}
test('大盘归因独立请求，索引和时段切换拒绝迟到结果，按行业概念查看推拖与个股', () => {
  const h = ui();
  const [table, , attribution] = h.controls['[data-view]'];
  const [day, five, thirty] = h.controls['[data-period]'];
  h.state(65);
  h.get('search').value = '银行';
  h.get('search').fire('input');
  h.advance(430);
  h.state(65, 1, 'percent', '银行');
  h.controls['[data-sort]'][1].fire('click');
  h.state(65, 1, 'amount', '银行');
  h.controls['[data-page]'][1].fire('click');
  h.state(65, 2, 'amount', '银行');
  attribution.fire('click');
  const initial = h.messages.at(-1);
  assert.equal(initial.action, 'attribution');
  assert.equal(h.get('categories').hidden, true);
  assert.equal(h.get('table-view').hidden, true);
  assert.equal(five.disabled, true);
  h.get('attribution-index').value = 'sh000300';
  h.get('attribution-index').fire('change');
  const request = h.messages.at(-1).value;
  const stock = { symbol: 'sh600000', name: '测试银行', weightPercent: 2, changePercent: 1, points: 3 };
  const group = { name: '银行', points: 3, count: 1, weightPercent: 2, stocks: [stock] };
  const snapshot = { index: request.index, indexName: '沪深300', period: 'day', tradeDate: '2026-11-30',
    asOf: Date.parse('2026-11-30T10:00:00+08:00'), fromTime: null, indexPrice: 4200, indexPercent: 1,
    indexPoints: 42, calculatedPoints: 39, residualPoints: 3, weightDate: '2026-10-30', quoteSource: '报价源',
    weightSource: '权重源', estimated: true, coverageWeightPercent: 65, coverageCount: 48, totalCount: 300,
    availablePeriods: { day: true, '5m': true, '30m': false }, note: '部分覆盖', groups: [group, { ...group, name: '软件', points: -1 }],
    concepts: [{ ...group, name: '<img>概念' }] };
  const result = (rq, data) => h.receive({ type: 'attribution', ...rq, status: 'ready', data });
  result(initial.value, { ...snapshot, index: initial.value.index });
  assert.equal(h.get('attribution-result').hidden, true);
  result(request, snapshot);
  assert.match(h.get('attribution-name').textContent, /沪深300.*上涨/);
  assert.match(h.get('attribution-coverage').textContent, /65.00%.*48\/300/);
  assert.equal(h.get('attribution-residual').textContent, '+3.00 点');
  assert.equal(thirty.disabled, true);
  assert.equal(five.disabled, false);
  assert.equal(h.get('attribution-positive').children.length, 1);
  assert.equal(h.get('attribution-negative').children.length, 1);
  const bank = h.get('attribution-positive').children[0];
  assert.equal(bank.children[2].children.length, 0, '只在展开时绘制成分股');
  bank.open = true;
  bank.fire('toggle');
  bank.children[2].children[0].children[0].fire('click');
  assert.equal(h.messages.at(-1).action, 'attribution-stock');
  assert.equal(h.messages.at(-1).value, stock.symbol);
  const messages = h.messages.length;
  h.controls['[data-attribution-group]'][1].fire('click');
  assert.equal(h.messages.length, messages);
  assert.match(h.get('attribution-group-note').textContent, /不能相加/);
  assert.equal(h.get('attribution-positive').children[0].children[0].children[0].textContent, '<img>概念');
  h.get('attribution-ai').fire('click');
  assert.equal(h.messages.at(-1).action, 'attribution-ai');
  five.fire('click');
  const short = h.messages.at(-1).value;
  assert.equal(short.period, '5m');
  assert.ok(short.requestId > request.requestId);
  result(request, snapshot);
  assert.equal(h.get('attribution-result').hidden, true);
  h.receive({ type: 'attribution', ...short, status: 'error', message: '尚未积累同日行情' });
  assert.match(h.get('attribution-status').textContent, /尚未积累/);
  day.fire('click');
  h.get('refresh').fire('click');
  assert.equal(h.messages.at(-1).action, 'attribution');
  assert.equal(h.messages.at(-1).value.force, true);
  const last = h.messages.at(-1).value;
  table.fire('click');
  assert.equal(h.messages.at(-2).action, 'attribution-leave');
  assert.equal(h.messages.at(-1).value.page, 2);
  assert.equal(h.messages.at(-1).value.sort, 'amount');
  assert.equal(h.messages.at(-1).value.search, '银行');
  result(last, snapshot);
  assert.equal(h.get('attribution-view').hidden, true);
  assert.equal(h.get('table-view').hidden, false);
});

test('归因期间修改涨跌方向后，列表接受重置的排序并忽略旧查询，普通云图往返回第一页', () => {
  const h = ui();
  const [table, map, attribution] = h.controls['[data-view]'];
  h.state(65);
  h.controls['[data-sort]'][1].fire('click');
  h.state(65, 1, 'amount');
  h.controls['[data-page]'][1].fire('click');
  h.state(65, 2, 'amount');
  attribution.fire('click');
  table.fire('click');
  const query = h.messages.at(-1);
  assert.equal(query.value.page, 2);
  const state = { type: 'state', category: 'industry', direction: 'losers', configRevision: 1, queryId: query.queryId,
    query: { ...query.value, page: 1, sort: 'percent' },
    data: { fetchedAt: 0, source: '当前跌幅榜', rows: [], total: 65 } };
  h.receive(state);
  assert.match(h.get('status').textContent, /当前跌幅榜/);
  h.receive({ ...state, direction: 'gainers', configRevision: 0, data: { ...state.data, source: '旧涨幅榜' } });
  assert.match(h.get('status').textContent, /当前跌幅榜/);
  h.controls['[data-page]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.sort, 'percent');
  assert.equal(h.messages.at(-1).value.page, 2);
  h.receive({ ...state, query: { ...state.query, page: 2 } });
  assert.match(h.get('status').textContent, /正在获取/);
  h.state(65, 2, 'percent', '', 'industry', 'losers');
  map.fire('click');
  table.fire('click');
  assert.equal(h.messages.at(-1).value.page, 1);
});

test('同指数同日刷新保留已展开板块，贡献换方向时也可继续查看，保留行情时效提示', () => {
  const h = ui();
  h.controls['[data-view]'][2].fire('click');
  const request = h.messages.at(-1).value;
  const stock = { symbol: 'sh600000', name: '银行股', weightPercent: 2, changePercent: 1, points: 1 };
  const group = { name: '银行', points: 1, weightPercent: 2, count: 1, stocks: [stock] };
  const data = { ...request, indexName: '上证指数', tradeDate: '2026-12-01', asOf: 0, indexPoints: 1,
    coverageCount: 1, groups: [group], concepts: [], availablePeriods: { day: true, '5m': false, '30m': false } };
  const publish = (updates) => h.receive({ type: 'attribution', ...request, status: 'ready', data: { ...data, ...updates } });
  publish({ freshnessWarning: '目前为上一交易日收盘行情' });
  assert.match(h.get('attribution-status').textContent, /上一交易日/);
  assert.equal(h.get('attribution-status').classList.contains('freshness-warning'), true);
  h.receive({ type: 'attribution', ...request, status: 'error', message: '行情源超时。上次快照：尚未取得收盘行情。' });
  assert.match(h.get('attribution-status').textContent, /行情源超时.*尚未取得收盘行情/);
  assert.equal(h.get('attribution-status').classList.contains('freshness-warning'), true);
  h.receive({ type: 'attribution', ...request, status: 'loading', message: '正在更新' });
  assert.equal(h.get('attribution-status').textContent, '正在更新');
  assert.equal(h.get('attribution-status').classList.contains('freshness-warning'), false);
  const bank = h.get('attribution-positive').children[0];
  bank.open = true;
  bank.fire('toggle');
  const losses = [{ ...group, points: -2, stocks: [{ ...stock, points: -2 }] }];
  publish({ groups: losses });
  assert.equal(h.get('attribution-status').textContent, '');
  assert.equal(h.get('attribution-status').classList.contains('freshness-warning'), false);
  const updated = h.get('attribution-negative').children[0];
  assert.equal(updated.open, true);
  assert.equal(updated.children[2].children[0].children[1].textContent, '-2.00 点');
  publish({ groups: losses, tradeDate: '2026-12-02' });
  assert.equal(!!h.get('attribution-negative').children[0].open, false);
});

test('概念标签缺失时说明数据限制，可切回行业或等待概念行情恢复', () => {
  const h = ui();
  h.controls['[data-view]'][2].fire('click');
  const request = h.messages.at(-1).value;
  const [industry, concept] = h.controls['[data-attribution-group]'];
  const columns = h.get('attribution-columns'), note = h.get('attribution-group-note');
  const group = { name: '银行', points: 6, count: 2, weightPercent: 10, stocks: [] };
  const data = { ...request, indexName: '上证指数', tradeDate: '2026-12-01', asOf: 0, indexPoints: 6, coverageCount: 2,
    missingConceptCount: 2, groups: [group], concepts: [], availablePeriods: { day: true, '5m': false, '30m': false } };
  const publish = (updated) => h.receive({ type: 'attribution', ...request, status: 'ready', data: { ...data, ...updated } });
  publish({});
  concept.fire('click');
  assert.equal(columns.hidden, true);
  assert.match(note.textContent, /暂无可核实的概念贡献，请查看行业/);
  industry.fire('click');
  assert.equal(columns.hidden, false);
  assert.equal(h.get('attribution-positive').children[0].children[0].children[0].textContent, '银行');
  concept.fire('click');
  publish({ missingConceptCount: 1, concepts: [{ ...group, name: '科技金融' }] });
  assert.equal(columns.hidden, false);
  assert.match(h.get('attribution-negative').textContent, /暂无此方向贡献/);
  assert.equal(h.get('attribution-positive').children[0].children[0].children[0].textContent, '科技金融');
  publish({ missingConceptCount: 0, concepts: [] });
  assert.equal(columns.hidden, false);
  assert.match(h.get('attribution-positive').textContent, /暂无此方向贡献/);
});

test('归因区间跨交易时段失效后清除旧结果，只接受新请求的当日数据', () => {
  const h = ui();
  h.controls['[data-view]'][2].fire('click');
  const [day, five] = h.controls['[data-period]'];
  const ai = h.get('attribution-ai'), result = h.get('attribution-result');
  const initial = h.messages.at(-1).value;
  const available = { day: true, '5m': true, '30m': false };
  const snapshot = { index: initial.index, indexName: '上证指数', period: 'day', asOf: Date.parse('2026-12-01T11:29:00+08:00'),
    tradeDate: '2026-12-01', indexPrice: 3100, indexPoints: 10, indexPercent: 0.32, coverageCount: 10,
    coverageWeightPercent: 12, calculatedPoints: 2, residualPoints: 8, availablePeriods: available, groups: [], concepts: [] };
  const notify = (rq, status, fields = {}) => h.receive({ type: 'attribution', ...rq, status, ...fields });
  notify(initial, 'ready', { data: snapshot });
  five.fire('click');
  const short = h.messages.at(-1).value;
  const morning = { ...snapshot, period: '5m' };
  notify(short, 'ready', { data: morning });
  assert.equal(ai.disabled, false);
  notify(short, 'loading');
  assert.equal(ai.disabled, true);
  notify(short, 'ready', { data: morning });
  assert.equal(ai.disabled, false);
  notify(short, 'error', { message: '请求超时' });
  assert.equal(ai.disabled, true);
  assert.equal(result.hidden, false);
  assert.match(h.get('attribution-status').textContent, /显示上次归因结果/);
  const expired = { day: true, '5m': false, '30m': false };
  notify(short, 'error', { resetPeriod: true, availablePeriods: expired });
  const fallback = h.messages.at(-1).value;
  assert.equal(fallback.period, 'day');
  assert.ok(fallback.requestId > short.requestId);
  assert.equal(day['aria-pressed'], 'true');
  assert.equal(five.disabled, true);
  assert.equal(result.hidden, true);
  notify(short, 'ready', { data: morning });
  assert.equal(result.hidden, true);
  assert.equal(ai.disabled, true);
  notify(fallback, 'ready', { data: { ...snapshot, asOf: Date.parse('2026-12-01T13:00:00+08:00'), availablePeriods: expired } });
  assert.equal(ai.disabled, false);
  assert.equal(result.hidden, false);
  assert.match(h.get('attribution-name').textContent, /当日/);
  assert.match(h.get('attribution-time').textContent, /13:00/);
  assert.match(h.get('attribution-period-note').textContent, /近5分钟样本已过期，已切回当日/);
});

test('归因返回云图沿用原显示依据，缺少指数权重时展示具体原因', () => {
  const h = ui();
  h.state(15);
  const [, map, attribution] = h.controls['[data-view]'];
  map.fire('click');
  h.controls['[data-map-sort]'][2].fire('click');
  h.state(15, 1, 'percent', '', 'industry', 'gainers', 'heatmap', 'losers');
  attribution.fire('click');
  h.get('attribution-index').value = 'sz' + '399006';
  h.get('attribution-index').fire('change');
  const request = h.messages.at(-1).value;
  h.receive({ type: 'attribution', ...request, status: 'error', message: '创业板指缺少可核验的公开权重，暂时无法归因。' });
  assert.match(h.get('attribution-status').textContent, /缺少可核验的公开权重/);
  assert.equal(h.get('attribution-ai').disabled, true);
  assert.equal(h.get('attribution-result').hidden, true);
  map.fire('click');
  assert.equal(h.messages.at(-1).value.view, 'heatmap');
  assert.equal(h.messages.at(-1).value.mapSort, 'losers');
  assert.equal(h.get('heatmap-view').hidden, false);
});

test('旧板块页面缺少讨论控件时仍可查看列表和详情', () => {
  const h = ui('discussion-close');
  h.state(1);
  h.get('rows').children[0].fire('click');
  assert.match(h.get('detail').textContent, /板块0.*成交额/);
  assert.equal(h.messages.some(m => m.action === 'discussion'), false);
});
test('保留的旧页面缺少归因面板控件时，列表及云图仍可切换', () => {
  const h = ui('attribution-positive');
  h.state(3);
  assert.equal(h.controls['[data-view]'][2].hidden, true);
  h.controls['[data-view]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.view, 'heatmap');
});
test('快来源先展示，增量合并不打断播放，单源失败仍保留短评并列出来源', () => {
  const h = ui();
  h.state(3);
  h.get('rows').children[0].fire('click');
  const update = { type: 'comments', symbol: 'BK1000', enabled: true, supported: true };
  const fast = { text: '板块讨论一', source: '百度股市通' };
  const next = { text: '板块讨论二', source: '百度股市通' };
  const slow = { text: '板块讨论三', source: '东方财富股吧' };
  const lane = h.get('discussion-lane');
  h.receive({ ...update, status: 'loading', items: [fast, next] });
  assert.match(h.get('discussion-status').textContent, /正在获取其他来源/);
  h.advance(400);
  const [first, playing] = lane.children;
  assert.equal(playing.textContent, '百度股市通 · 板块讨论二');
  h.receive({ ...update, status: 'ready', items: [slow, fast, next] });
  assert.equal(lane.children[0], first);
  assert.equal(lane.children[1], playing, '正在滚动的第二条保持同一 DOM 节点');
  h.advance(400);
  assert.deepEqual(lane.children.map(node => node.dataset.track), ['0','1','2']);
  assert.equal(lane.children[2].textContent, '东方财富股吧 · 板块讨论三');
  for (const node of [...lane.children]) node.fire('animationend');
  assert.equal(lane.children.length, 0);
  h.receive({ ...update, status: 'ready', items: [fast, next], unavailable: ['东方财富股吧'] });
  assert.equal(lane.children.length, 0, '已播的讨论不重放');
  assert.equal(h.get('discussion-list').children.length, 2);
  assert.equal(h.get('discussion-status').textContent, '东方财富股吧暂不可用');
});
test('板块列表和云图按选中项显示专属弹幕，更新行情、切换、关闭互不干扰', () => {
  const h = ui();
  h.state(3);
  assert.equal(h.messages.some(m => m.action === 'discussion'), false);
  h.get('rows').children[0].fire('click');
  assert.equal(h.messages.at(-1).value, 'BK1000');
  assert.equal(h.get('detail-name').textContent, '板块0');
  const comment = { type: 'comments', symbol: 'BK1000', enabled: true, supported: true, status: 'ready',
    items: [{ text: '<img> 讨论', author: '股友', source: '板块股吧', time: '09:30' }, { text: '第二条', source: '板块股吧' }] };
  h.receive(comment);
  assert.equal(h.get('discussion-summary').textContent, '讨论 2 条');
  const [body, metadata] = h.get('discussion-list').children[0].children;
  assert.equal(body.textContent, '<img> 讨论');
  assert.equal(body.children.length, 0);
  assert.equal(metadata.children[0].textContent, '板块股吧');
  assert.equal(metadata.children[1].textContent, '股友');
  assert.equal(h.get('discussion-lane').children[0].textContent, '板块股吧 · <img> 讨论');
  h.advance(400);
  assert.equal(h.get('discussion-lane').children[1].textContent, '板块股吧 · 第二条');
  h.state(3);
  assert.equal(h.get('detail').hidden, false);
  assert.equal(h.messages.filter(m => m.action === 'discussion').length, 1);
  h.get('rows').children[1].fire('click');
  h.receive(comment);
  assert.equal(h.get('discussion-lane').children.length, 0);
  h.receive({ ...comment, symbol: 'BK1001' });
  h.get('discussion-toggle').fire('click');
  assert.equal(h.messages.at(-1).action, 'discussion-enabled');
  assert.equal(h.messages.at(-1).value.enabled, false);
  assert.equal(h.get('discussion-lane').children.length, 0);
  h.advance(2000);
  assert.equal(h.get('discussion-lane').children.length, 0);
  h.get('discussion-close').fire('click');
  assert.equal(h.get('detail').hidden, true);
  assert.equal(h.messages.at(-1).value, '');
  h.controls['[data-view]'][1].fire('click');
  h.state(3, 1, 'percent', '', 'industry', 'gainers', 'heatmap');
  h.get('heatmap').children[0].fire('click');
  const code = h.messages.at(-1).value;
  assert.match(code, /^BK/);
  h.receive({ ...comment, symbol: code, items: [], notice: '未找到同分类同名板块' });
  assert.equal(h.get('discussion-status').textContent, '未找到同分类同名板块');
});
test('板块列表分页、筛选和排序向后端发送正确查询，排名保持连续', () => {
  const h = ui();
  h.state(63);
  assert.equal(h.get('rows').children.length, 30);
  assert.equal(h.controls['[data-page-info]'][0].textContent, '1 / 3 页');
  assert.equal(h.controls['[data-page]'][0].disabled, true);
  h.controls['[data-page]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.page, 2);
  h.state(63, 2);
  assert.equal(h.get('rows').children.length, 30);
  assert.equal(h.get('rows').children[0].children[0].textContent, '31');
  assert.equal(h.controls['[data-page-info]'][1].textContent, '2 / 3 页');
  h.controls['[data-page]'][3].fire('click');
  h.state(63, 3);
  assert.equal(h.get('rows').children.length, 3);
  assert.equal(h.controls['[data-page]'][1].disabled, true);
  h.controls['[data-sort]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.sort, 'amount');
  h.state(31, 1, 'amount');
  assert.equal(h.controls['[data-page-info]'][0].textContent, '1 / 2 页');
  h.controls['[data-page]'][1].fire('click');
  h.get('search').value = '板块1';
  h.get('search').fire('input');
  h.advance(430);
  assert.equal(h.messages.at(-1).value.search, '板块1');
  h.state(11, 1, 'amount', '板块1');
  assert.equal(h.controls['[data-page-info]'][0].textContent, '1 / 1 页');
  assert.equal(h.get('rows').children.length, 11);
  h.get('search').value = '找不到';
  h.get('search').fire('input');
  h.advance(430);
  h.state(0, 1, 'amount', '找不到');
  assert.equal(h.controls['[data-page-info]'][0].textContent, '0 / 0 页');
  assert.equal(h.get('rows').children[0].children[0].textContent, '没有找到匹配的板块');
  assert.equal(h.messages.filter((m) => m.action === 'query').length, 6);
});
test('云图最多50个板块，方块保留名称和涨跌幅且面积反映成交额', () => {
  const h = ui();
  h.state(60);
  h.controls['[data-view]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.view, 'heatmap');
  h.state(50, 1, 'percent', '', 'industry', 'gainers', 'heatmap');
  const tiles = h.get('heatmap').children;
  assert.equal(tiles.length, 50);
  assert.ok(tiles.every((t) => t.children[0].textContent && t.children[1].textContent));
  const total = Array.from({length:50},(_,i)=>100+i).reduce((a,b)=>a+b,0);
  tiles.forEach((tile) => {
    const number = Number(tile.children[0].textContent.replace('板块',''));
    const ratio = parseFloat(tile.style.width) * parseFloat(tile.style.height) / 10000;
    assert.ok(Math.abs(ratio - (100 + number) / total) < 1e-8);
  });
  assert.match(h.get('coverage').textContent, /成交额排行/);
  h.controls['[data-map-sort]'][1].fire('click');
  assert.equal(h.messages.at(-1).value.mapSort, 'gainers');
  h.state(50, 1, 'percent', '', 'industry', 'gainers', 'heatmap', 'amount');
  assert.equal(h.get('heatmap').children.length, 0, '旧的成交额响应不能覆盖正在加载的涨幅榜');
  h.state(50, 1, 'percent', '', 'industry', 'gainers', 'heatmap', 'gainers');
  assert.match(h.get('coverage').textContent, /涨幅排行/);
  h.controls['[data-map-sort]'][2].fire('click');
  assert.equal(h.messages.at(-1).value.mapSort, 'losers');
  h.state(50, 1, 'percent', '', 'industry', 'gainers', 'heatmap', 'losers');
  assert.match(h.get('coverage').textContent, /跌幅排行/);
  assert.equal(h.get('directions').hidden, true);
});
test('备用源提示、真实单位和缺失时间正确显示，恢复主源后不残留新浪提示', () => {
  const h = ui();
  h.receive({
    type: 'state', category: 'industry', direction: 'gainers',
    data: {
      source: '新浪财经（备用）', sourceId: 'sina', notice: '新浪板块口径不同', fetchedAt: 0, total: 1,
      rows: [{
        code: 'new_blhy', name: '玻璃行业', percent: 2.11, volume: 4977853.65, amount: 7402524805,
        turnover: null, marketCap: null, up: null, down: null, leader: '亚玛顿', leaderPercent: 9.987, timestamp: null
      }]
    }
  });
  assert.match(h.get('source-note').textContent, /新浪板块口径不同/);
  assert.match(h.get('status').textContent, /新浪财经（备用）.*未提供行情时间/);
  assert.equal(h.get('rows').children[0].children[3].textContent, '74.03亿元');
  assert.equal(h.get('rows').children[0].children[4].textContent, '497.79万手');
  assert.equal(h.get('rows').children[0].children[5].textContent, '—');
  h.state(1);
  assert.equal(h.get('source-note').textContent, '');
});

test('49个板块集合相同时，切换涨幅仍改变排序、面积与说明', () => {
  const h = ui();
  const rows = Array.from({ length: 49 }, (_, i) => ({
    code: `BK${1000 + i}`, name: `板块${i}`, percent: i + 1, amount: 49 - i,
    volume: null, turnover: null, marketCap: null, up: null, down: null, leader: '', leaderPercent: null, timestamp: null
  }));
  const state = (mapSort) => h.receive({
    type: 'state', category: 'industry', direction: 'gainers',
    query: { view: 'heatmap', page: 1, sort: 'percent', search: '', mapSort },
    data: { source: '新浪财经（备用）', sourceId: 'sina', fetchedAt: 0, total: 49, rows }
  });
  const area = (tile) => parseFloat(tile.style.width) * parseFloat(tile.style.height) / 10000;
  h.controls['[data-view]'][1].fire('click');
  state('amount');
  let tiles = h.get('heatmap').children;
  const originalArea = area(tiles.find((tile) => tile.children[0].textContent === '板块48'));
  assert.equal(tiles.length, 49);
  assert.equal(tiles[0].children[0].textContent, '板块0');
  assert.match(h.get('map-hint').textContent, /面积代表板块成交额/);
  h.controls['[data-map-sort]'][1].fire('click');
  assert.equal(h.get('coverage').textContent, '', '加载中清除旧模式的数量');
  state('gainers');
  tiles = h.get('heatmap').children;
  assert.equal(tiles.length, 49);
  assert.equal(tiles[0].children[0].textContent, '板块48');
  assert.ok(Math.abs(area(tiles[0]) / originalArea - 49) < 1e-8);
  for (const tile of tiles) {
    const i = Number(tile.children[0].textContent.replace('板块', ''));
    assert.ok(Math.abs(area(tile) - (i + 1) / 1225) < 1e-8);
  }
  assert.match(h.get('map-hint').textContent, /仅显示上涨板块.*面积越大涨幅越高/);
  assert.match(h.get('coverage').textContent, /涨幅排行.*49.*49/);
  h.controls['[data-map-sort]'][2].fire('click');
  state('losers');
  assert.equal(h.get('heatmap').children.length, 0);
  assert.equal(h.get('heatmap').textContent, '暂无可展示的下跌板块');
  assert.match(h.get('coverage').textContent, /显示 0 个.*全部 49/);
  assert.match(h.get('map-hint').textContent, /仅显示下跌板块.*面积越大跌幅越深/);
});

test('涨跌云图严格区分方向，缺少成交额仍可展示，零涨跌不补足数量', () => {
  const h = ui();
  const rows = [-4, -1, 0, 2].map((percent, i) => ({
    code: `BK${1000 + i}`, name: `板块${i}`, percent, amount: null,
    volume: null, turnover: null, marketCap: null, up: null, down: null, leader: '', leaderPercent: null, timestamp: null
  }));
  const state = (mapSort, values = rows) => h.receive({
    type: 'state', category: 'industry', direction: 'gainers',
    query: { view: 'heatmap', page: 1, sort: 'percent', search: '', mapSort },
    data: { source: '测试', fetchedAt: 0, total: values.length, rows: values }
  });
  h.controls['[data-view]'][1].fire('click');
  state('amount');
  assert.equal(h.get('heatmap').children.length, 0);
  assert.match(h.get('heatmap').textContent, /暂无.*成交额/);
  h.controls['[data-map-sort]'][1].fire('click');
  state('gainers');
  assert.equal(h.get('heatmap').children.length, 1);
  assert.equal(h.get('heatmap').children[0].children[1].textContent, '+2.00%');
  state('gainers', rows.slice(0, 3));
  assert.equal(h.get('heatmap').textContent, '暂无可展示的上涨板块');
  h.controls['[data-map-sort]'][2].fire('click');
  state('losers');
  const tiles = h.get('heatmap').children;
  assert.deepEqual(tiles.map((tile) => tile.children[1].textContent), ['-4.00%', '-1.00%']);
  const areas = tiles.map((tile) => parseFloat(tile.style.width) * parseFloat(tile.style.height));
  assert.ok(Math.abs(areas[0] / areas[1] - 4) < 1e-8);
});
