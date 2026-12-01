import type { AttributionGroup, AttributionIndex, AttributionPeriod, AttributionSnapshot } from '../../shared/market-attribution';

type Send = (action: string, value?: unknown) => void;
const fixed = (x: number) => Number.isFinite(x) ? x.toFixed(2) : '—';
const signed = (x: number) => (x > 0 ? '+' : '') + fixed(x);
const direction = (x: number) => x > 0 ? 'up' : x < 0 ? 'down' : '';
const windows: Record<AttributionPeriod, string> = { day: '当日', '5m': '近5分钟', '30m': '近30分钟' };
const indices = ['sh000001', 'sh000300', 'sz' + '399001', 'sz' + '399006'];
const clock = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const $ = (id: string) => document.getElementById(id)!;

function renderGroups(target: HTMLElement, groups: AttributionGroup[], maximum: number, openStock: (symbol: string) => void, expanded: ReadonlySet<string>) {
  if (!groups.length) {
    target.textContent = '当前覆盖样本暂无此方向贡献';
    return;
  }
  target.replaceChildren(...groups.map((group) => {
    const detail = document.createElement('details'), summary = document.createElement('summary');
    detail.className = 'attribution-group';
    detail.dataset.groupName = group.name;
    const name = document.createElement('strong'), value = document.createElement('span');
    name.textContent = group.name;
    value.className = direction(group.points);
    value.textContent = signed(group.points) + ' 点';
    const track = document.createElement('span'), bar = document.createElement('span');
    track.className = 'attribution-track';
    track.setAttribute('aria-hidden', 'true');
    bar.className = 'attribution-bar ' + direction(group.points);
    bar.style.width = Math.min(100, Math.abs(group.points) / maximum * 100) + '%';
    track.append(bar);
    summary.append(name, value, track);
    const detailText = document.createElement('p');
    detailText.textContent = '覆盖 ' + group.count + ' 只 · 权重 ' + fixed(group.weightPercent) + '%';
    detail.append(summary, detailText);
    const list = document.createElement('ul');
    list.className = 'attribution-stocks';
    let filled = false;
    const fillStocks = () => {
      if (!detail.open || filled) return;
      filled = true;
      const ordered = [...group.stocks].sort((a, b) => group.points > 0 ? b.points - a.points : a.points - b.points);
      for (const stock of ordered) {
        const row = document.createElement('li'), button = document.createElement('button');
        button.type = 'button';
        button.textContent = stock.name + ' ' + stock.symbol.slice(2);
        button.title = '打开' + stock.name + '个股详情';
        button.addEventListener('click', () => openStock(stock.symbol));
        const points = document.createElement('strong'), meta = document.createElement('small');
        points.textContent = signed(stock.points) + ' 点';
        points.className = direction(stock.points);
        meta.textContent = '权重 ' + fixed(stock.weightPercent) + '% · 区间涨跌 ' + signed(stock.changePercent) + '%';
        row.append(button, points, meta);
        list.append(row);
      }
    };
    detail.addEventListener('toggle', fillStocks);
    if (expanded.has(group.name)) { detail.open = true; fillStocks(); }
    detail.append(list);
    return detail;
  }));
}

export function createAttributionView(post: Send) {
  const section = document.getElementById('attribution-view');
  const selector = document.getElementById('attribution-index') as HTMLSelectElement | null;
  const ai = document.getElementById('attribution-ai') as HTMLButtonElement | null;
  if (!section || !selector || !ai) return;
  const fields = ['period-note', 'status', 'result', 'name', 'time', 'points', 'percent', 'price', 'weight',
    'coverage', 'calculated', 'residual', 'source', 'note', 'group-note', 'positive', 'negative'];
  if (!fields.every(field => document.getElementById('attribution-' + field))) return;
  const periods = [...document.querySelectorAll<HTMLButtonElement>('[data-period]')];
  const groups = [...document.querySelectorAll<HTMLButtonElement>('[data-attribution-group]')];
  let active = false, requestId = 0;
  let index: AttributionIndex = 'sh000001', period: AttributionPeriod = 'day';
  let groupType: 'industry' | 'concept' = 'industry';
  let available: Record<AttributionPeriod, boolean> = { day: true, '5m': false, '30m': false };
  let expiredPeriod: '5m' | '30m' | undefined;
  let snapshot: AttributionSnapshot | undefined;

  function setStatus(message: string, warn = false) {
    const status = $('attribution-status');
    status.textContent = message;
    status.classList.toggle('freshness-warning', warn);
  }
  function updatePeriods() {
    for (const b of periods) {
      const value = b.dataset.period as AttributionPeriod;
      b.disabled = !available[value];
      b.setAttribute('aria-pressed', String(value === period));
      b.title = b.disabled ? '当前指数尚无对应时段的同日行情样本' : '';
    }
    const missing = (['5m','30m'] as const).filter(k => !available[k]).map(k => windows[k]);
    if (expiredPeriod && available[expiredPeriod]) expiredPeriod = undefined;
    $('attribution-period-note').textContent = (expiredPeriod ? windows[expiredPeriod] + '样本已过期，已切回当日。' : '') +
      (missing.length ? missing.join('、') + '需要同一交易时段的历史行情样本。' : '');
  }
  function showGroups(data: AttributionSnapshot, preserveExpanded = false) {
    for (const b of groups) b.setAttribute('aria-pressed', String(b.dataset.attributionGroup === groupType));
    const rows = groupType === 'industry' ? data.groups : data.concepts;
    const missingConcepts = groupType === 'concept' && !rows.length && (data.missingConceptCount ?? 0) > 0;
    const columns = document.getElementById('attribution-columns');
    if (columns) columns.hidden = missingConcepts;
    if (missingConcepts) {
      $('attribution-group-note').textContent = '暂无可核实的概念贡献，请查看行业。';
      $('attribution-positive').replaceChildren();
      $('attribution-negative').replaceChildren();
      return;
    }
    $('attribution-group-note').textContent = groupType === 'concept'
      ? '同一只股票可以属于多个概念，概念贡献不能相加。' : '点开行业可查看所覆盖个股的贡献点数。';
    const maximum = Math.max(0, ...rows.map(g => Math.abs(g.points)));
    const openStock = (symbol: string) => post('attribution-stock', symbol);
    const positive = $('attribution-positive'), negative = $('attribution-negative');
    const expanded = new Set<string>();
    if (preserveExpanded) {
      for (const el of [...positive.children, ...negative.children] as HTMLDetailsElement[]) {
        if (el.open && el.dataset.groupName) expanded.add(el.dataset.groupName);
      }
    }
    renderGroups(positive, rows.filter(g => g.points > 0).sort((a,b) => b.points - a.points), maximum, openStock, expanded);
    renderGroups(negative, rows.filter(g => g.points < 0).sort((a,b) => a.points - b.points), maximum, openStock, expanded);
  }
  function showData(data: AttributionSnapshot) {
    const samePeriod = snapshot?.index === data.index && snapshot.period === data.period && snapshot.tradeDate === data.tradeDate;
    snapshot = data;
    available = data.availablePeriods;
    updatePeriods();
    const hasSample = data.coverageCount > 0;
    ai!.disabled = !hasSample;
    $('attribution-result').hidden = false;
    $('attribution-name').textContent = data.indexName + ' · ' + windows[period] + (data.indexPoints > 0 ? '上涨' : data.indexPoints < 0 ? '下跌' : '持平');
    $('attribution-time').textContent = data.tradeDate + ' ' + (data.fromTime ? clock(data.fromTime) + ' 至 ' : '截至 ') + clock(data.asOf) + '（北京时间）';
    $('attribution-points').textContent = signed(data.indexPoints) + ' 点';
    $('attribution-percent').textContent = signed(data.indexPercent) + '%';
    $('attribution-points').className = $('attribution-percent').className = direction(data.indexPoints);
    $('attribution-price').textContent = fixed(data.indexPrice);
    $('attribution-weight').textContent = data.weightDate || '未提供';
    $('attribution-coverage').textContent = (data.coverageWeightPercent === null ? '未提供' : fixed(data.coverageWeightPercent) + '%') +
      '（' + data.coverageCount + (data.totalCount ? '/' + data.totalCount : '') + '只）';
    $('attribution-calculated').textContent = hasSample ? signed(data.calculatedPoints) + ' 点' : '暂不可用';
    $('attribution-residual').textContent = hasSample ? signed(data.residualPoints) + ' 点' : '暂不可用';
    $('attribution-source').textContent = ['行情 ' + data.quoteSource, data.weightSource && '权重 ' + data.weightSource].filter(Boolean).join(' · ');
    $('attribution-note').textContent = [data.estimated && '贡献点数为估算值。', data.note].filter(Boolean).join(' ');
    showGroups(data, samePeriod);
  }
  function request(force = false) {
    if (!active) return;
    const keep = snapshot?.index === index && snapshot.period === period;
    if (!keep) { snapshot = undefined; $('attribution-result').hidden = true; }
    ai!.disabled = true;
    setStatus(keep ? '正在更新，显示上次归因结果…' : '正在获取指数行情与权重…');
    updatePeriods();
    post('attribution', { index, period, requestId: ++requestId, force });
  }
  selector.addEventListener('change', () => {
    if (!active || !indices.includes(selector.value) || selector.value === index) return;
    index = selector.value as AttributionIndex;
    period = 'day';
    expiredPeriod = undefined;
    available = { day: true, '5m': false, '30m': false };
    request();
  });
  for (const b of periods) b.addEventListener('click', () => {
    const next = b.dataset.period as AttributionPeriod;
    if (!active || !available[next] || next === period) return;
    period = next;
    expiredPeriod = undefined;
    request();
  });
  for (const b of groups) b.addEventListener('click', () => {
    if (!active || !snapshot || b.dataset.attributionGroup === groupType) return;
    groupType = b.dataset.attributionGroup === 'concept' ? 'concept' : 'industry';
    showGroups(snapshot);
  });
  ai.addEventListener('click', () => { if (active && snapshot && !ai.disabled) post('attribution-ai'); });
  return {
    get active() { return active; },
    open() { if (!active) { active = true; section.hidden = false; request(); } },
    close() { if (active) { active = false; section.hidden = true; post('attribution-leave'); } },
    refresh() { request(true); },
    receive(m) {
      if (!active || m.requestId !== requestId || m.index !== index || m.period !== period) return;
      if (m.status === 'ready' && m.data?.index === index && m.data?.period === period) {
        showData(m.data);
        setStatus(m.data.freshnessWarning || '', !!m.data.freshnessWarning);
      } else if (m.status === 'error') {
        ai.disabled = true;
        if (m.resetPeriod === true && period !== 'day') {
          expiredPeriod = period;
          available = { day: true, '5m': m.availablePeriods?.['5m'] === true, '30m': m.availablePeriods?.['30m'] === true };
          period = 'day';
          request();
          return;
        }
        setStatus((m.message || '该指数的归因数据暂不可用。') + (snapshot ? ' 显示上次归因结果。' : ''), true);
      } else if (m.status === 'loading') {
        ai.disabled = true;
        setStatus(m.message || '正在更新归因结果…');
      }
    }
  };
}
