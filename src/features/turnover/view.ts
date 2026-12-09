import { PHASE_LABELS, timeToMinute, tradingMinute, shanghaiClock } from './market';
import { isConfirmedCloseSnapshot } from './closed-snapshot';
import { turnoverSignal } from './alerts';
import { stockStatusColor } from '../watchlist/colors';

function money(amount) {
  return `${(amount / 1e8).toFixed(2)}亿`;
}
function signedMoney(amount) {
  return `${amount >= 0 ? '+' : '-'}${money(Math.abs(amount))}`;
}

function describeChange(value, withAmount = true) {
  if (!value) return '比较待更新';
  if (value.delta === 0) return '持平 0.00%';
  const direction = value.delta > 0 ? '放量' : '缩量';
  const percent = Math.abs(value.percent).toFixed(2);
  const displayedPercent = percent === '0.00' ? '不足0.01%' : `${percent}%`;
  const difference =
    money(Math.abs(value.delta)) === '0.00亿'
      ? `${value.delta > 0 ? '增加' : '减少'}不足0.01亿`
      : signedMoney(value.delta);
  return `${direction} ${displayedPercent}${withAmount ? ` (${difference})` : ''}`;
}

function compactChange(value, withAmount = true) {
  if (!value) return '比较待更新';
  if (value.delta === 0) return '0.00%';
  const percent = Math.abs(value.percent).toFixed(2);
  const sign = value.delta > 0 ? '+' : '-';
  // Preserve the direction when a nonzero change rounds to 0.00 at displayed precision.
  const displayedPercent = percent === '0.00' ? '<0.01%' : `${percent}%`;
  const difference = money(Math.abs(value.delta)) === '0.00亿' ? `${sign}<0.01亿` : signedMoney(value.delta);
  return `${sign}${displayedPercent}${withAmount ? ` (${difference})` : ''}`;
}

function quoteClock(timestamp) {
  return `${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:${timestamp.slice(12, 14)}`;
}

function view(snapshot, state, config, clock, now = new Date()) {
  const phase = PHASE_LABELS[clock.phase];
  const mode = config.comparisonMode === 'previousDay' ? 'previousDay' : 'sameTime';
  // Do not overwrite the persisted quote: temperature and other consumers
  // still need its actual date, while the new trading day starts at zero.
  const dailyReset = Boolean(
    snapshot && snapshot.date !== clock.date && clock.phase !== 'closed' && clock.minute >= 540
  );
  const openingStarted = clock.minute >= 565;
  const displayedSnapshot = dailyReset ? null : snapshot;
  const closedSnapshot = isConfirmedCloseSnapshot(displayedSnapshot, now, config.additionalClosedDates);
  const comparison = displayedSnapshot?.[mode];
  const basis = mode === 'previousDay' ? '较昨全天 ' : '';
  let lagging = false;
  if (displayedSnapshot && clock.phase === 'trading' && displayedSnapshot.date === clock.date) {
    lagging = displayedSnapshot.markets.some(
      (market) => tradingMinute(clock.minute) - tradingMinute(timeToMinute(market.timestamp.slice(8, 12))) > 2
    );
  }
  const cached =
    !dailyReset &&
    !closedSnapshot &&
    (state.cached ||
      (displayedSnapshot && now.getTime() - Date.parse(displayedSnapshot.fetchedAt) > 90000 && clock.polling));
  const staleDay = displayedSnapshot && displayedSnapshot.date !== clock.date;
  const closeExpected =
    ['settling', 'after', 'closed'].includes(clock.phase) || (clock.phase === 'before' && clock.minute < 540);
  const unconfirmedClose = Boolean(displayedSnapshot && closeExpected && !closedSnapshot);
  const problem = (!closedSnapshot && state.error) || lagging || cached || unconfirmedClose;
  const suffix = state.paused ? '已暂停' : problem ? '行情未更新' : dailyReset ? '等待今日行情' : phase;
  const statusTag = state.paused || problem || dailyReset ? ` · ${suffix}` : '';
  const prefix =
    state.busy && !displayedSnapshot ? '$(sync~spin) ' : problem || (staleDay && !closedSnapshot) ? '$(warning) ' : '';
  const text = dailyReset
    ? `${prefix}$(graph) ${openingStarted ? '待获取' : '0.00亿'} | 比较待更新${statusTag}`
    : displayedSnapshot
      ? `${prefix}$(graph) ${money(displayedSnapshot.amount)} | ${basis}${compactChange(comparison, config.showDifferenceAmount)}${statusTag}`
      : `${prefix}$(graph) ${state.error ? '获取失败，点击重试' : state.paused ? '已暂停' : '等待行情'}`;
  const lines = [
    '**沪深 A 股成交额**',
    '',
    '范围：上证 A 股（000002）＋深证 A 指（399107），涨跌家数另加北交所北证50口径；成交额仍仅统计沪深 A 股，不含北交所及 B 股。',
    '',
    `状态：${suffix}；北京时间日期 ${clock.date}。`,
    ''
  ];
  if (dailyReset) {
    lines.push(
      openingStarted
        ? '今日成交额尚未获取；取得有效行情后自动更新。'
        : '交易日 09:00 已清零显示；0.00亿是等待今日行情的占位值，取得有效行情后自动更新。',
      '',
      `上次缓存行情：${snapshot.date}，累计 ${money(snapshot.amount)}元。`,
      ''
    );
  } else if (snapshot) {
    lines.push(
      `行情日期：**${snapshot.date}**${staleDay ? (closedSnapshot ? '（最近交易日收盘，非今日行情）' : '（非今日行情）') : ''}。`,
      '',
      `累计成交额：**${money(snapshot.amount)}元**。`,
      '',
      '| 市场 | 累计成交额 | 行情时间（北京） |',
      '| --- | ---: | --- |',
      ...snapshot.markets.map(
        (market, i) =>
          `| ${i === 0 ? '沪市 A 股' : '深市 A 股'} | ${money(market.amount)}元 | ${quoteClock(market.timestamp)} |`
      ),
      '',
      `上一交易日：${snapshot.previousDate || '待获取'}。`,
      '',
      `**较昨同刻${snapshot.comparisonTime ? ` ${snapshot.comparisonTime}` : ''}：${describeChange(snapshot.sameTime)}**。`,
      ''
    );
    if (snapshot.sameTime)
      lines.push(
        `同刻累计：本日 ${money(snapshot.sameTime.current)}元 / 上一交易日 ${money(snapshot.sameTime.previous)}元。`,
        ''
      );
    lines.push(`**较昨全天：${describeChange(snapshot.previousDay)}**。`, '');
    if (snapshot.previousDay) lines.push(`上一交易日全天：${money(snapshot.previousDay.previous)}元。`, '');
    const fetched = shanghaiClock(new Date(snapshot.fetchedAt));
    lines.push(
      '同刻比较使用两日同一分钟的累计值，精度为分钟；顶部累计额使用最新实时报价。',
      '',
      `最近成功获取：${fetched.date} ${fetched.time}（北京）。`,
      ''
    );
    if (snapshot.warning) lines.push(`提示：${snapshot.warning}。`, '');
  }
  if (state.error)
    lines.push(`请求失败：${state.error}。${dailyReset ? '今日成交额尚未获取。' : '显示内容为上次成功数据。'}`, '');
  if (lagging) lines.push('行情时间落后超过两个交易分钟，请核对行情源状态。', '');
  if (unconfirmedClose) lines.push('尚未取得可确认的最近交易日收盘行情。', '');
  if (cached) lines.push('当前显示缓存，等待新行情。', '');
  else if (closedSnapshot && (state.cached || state.error || staleDay))
    lines.push('当前显示最近交易日已确认的收盘缓存。', '');
  if (!clock.date.startsWith('2026-'))
    lines.push('本年份节假日尚未内置，请在设置中补充额外休市日期；日期异常的旧行情会明确标注。', '');
  lines.push(
    '交易日09:25获取一次开盘成交额，成功后等待09:30恢复每10秒刷新；失败每10秒重试。午休暂停，下午已请求过行情时15:01核对一次收盘数据，之后使用最近快照。',
    '',
    '点击打开刷新、暂停及比较口径菜单。'
  );
  let direction =
    config.colorMode === 'redUpGreenDown' && comparison && !problem && (!staleDay || closedSnapshot) && !state.paused
      ? comparison.delta > 0
        ? 1
        : comparison.delta < 0
          ? -1
          : 0
      : 0;
  const signal = config.turnoverAlerts?.colorize && turnoverSignal(snapshot, state, config, clock, now);
  if (signal) {
    direction = signal.direction === 'up' ? 1 : -1;
    lines.push(
      '',
      `成交额${signal.label}已超过 ${signal.threshold}% 变色阈值；颜色遵循自选配色。可在插件设置的“涨跌提醒与风险”中调整。`
    );
  }
  const color = stockStatusColor(direction, config.stockColors || { mode: 'redUpGreenDown' });
  const accessibleText = text
    .replace(/\$\([^)]+\)\s*/g, '')
    .replace(
      compactChange(comparison, config.showDifferenceAmount),
      describeChange(comparison, config.showDifferenceAmount)
    );
  const accessibility = `成交额 ${accessibleText}。统计沪深A股成交额；比较口径：${mode === 'sameTime' ? '昨日同刻' : '昨日全天'}；状态：${suffix}${dailyReset ? `；今日成交额等待更新，上次行情日期：${snapshot.date}` : snapshot ? `；行情日期：${snapshot.date}` : ''}。`;
  return { text, markdown: lines.join('\n'), color, accessibility };
}

export { money, signedMoney, describeChange, quoteClock, view };
