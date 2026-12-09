'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { buildSnapshot, parseMinute, parseHistory } = require('../dist/features/turnover/market.js');
const { SYMBOLS, minutePayload, historyPayload } = require('./fixtures.cts');
const NOW = new Date('2026-10-26T10:30:30+08:00');
const snapshot = () =>
  buildSnapshot(
    SYMBOLS.map((s) => parseMinute(minutePayload(s), s)),
    SYMBOLS.map((s) => parseHistory(historyPayload(s), s)),
    NOW
  );
function openingSnapshot(at = '2026-10-26T09:25:00+08:00') {
  const value = snapshot();
  value.date = at.slice(0, 10);
  value.fetchedAt = new Date(at).toISOString();
  value.sameTime = null;
  value.previousDay = null;
  value.previousDate = null;
  value.comparisonTime = null;
  value.amount = 1e8;
  value.markets.forEach((market) => {
    market.amount = 0.5e8;
    market.timestamp = value.date.replaceAll('-', '') + '092500';
  });
  return value;
}
function temperatureSnapshot(at) {
  const value = snapshot();
  const date = at.slice(0, 10);
  const time = at.slice(11, 19);
  value.date = date;
  value.fetchedAt = new Date(at).toISOString();
  value.comparisonTime = time.slice(0, 5);
  value.sameTime.percent = 20;
  value.markets.forEach((market, i) => {
    market.timestamp = date.replaceAll('-', '') + time.replaceAll(':', '');
    market.breadth = { advancing: 550, unchanged: 100, declining: 350 };
    market.percent = i + 1;
  });
  return value;
}
let configurationListener;
const configValues = {};
const turnoverNotifications = [];
function trackedStatusBarItem() {
  const values = {};
  const item = {
    writes: {},
    showCalls: 0,
    hideCalls: 0,
    show() {
      this.visible = true;
      this.showCalls++;
    },
    hide() {
      this.visible = false;
      this.hideCalls++;
    },
    dispose() {}
  };
  for (const property of ['text', 'tooltip', 'color', 'accessibilityInformation']) {
    item.writes[property] = 0;
    Object.defineProperty(item, property, {
      get: () => values[property],
      set: (value) => {
        values[property] = value;
        item.writes[property]++;
      }
    });
  }
  return item;
}
const vscode = {
  StatusBarAlignment: { Right: 2 },
  ConfigurationTarget: { Global: 1 },
  MarkdownString: class {
    constructor(value) {
      this.value = value;
    }
  },
  ThemeColor: class {
    constructor(id) {
      this.id = id;
    }
  },
  window: {
    showWarningMessage: async (text) => {
      turnoverNotifications.push(text);
    },
    createOutputChannel: () => ({ appendLine() {}, show() {}, hide() {}, dispose() {} }),
    createStatusBarItem: trackedStatusBarItem
  },
  workspace: {
    getConfiguration: () => ({ get: (key, fallback) => configValues[key] ?? fallback }),
    onDidChangeConfiguration: (listener) => {
      configurationListener = listener;
      return { dispose() {} };
    }
  }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const { TurnoverController } = require('../dist/features/turnover/controller.js');
Module._load = originalLoad;

function setup(load) {
  let now = NOW;
  const store = new Map();
  const context = {
    globalState: {
      get: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
      update: async (key, value) => {
        store.set(key, value);
      }
    }
  };
  const controller = new TurnoverController(context, { load }, () => now);
  controller.lastPhase = 'trading';
  return {
    controller,
    store,
    setNow: (value) => {
      now = new Date(value);
    }
  };
}

test('交易中10秒一次，不重叠；失败保留数据并在下个周期重试', async () => {
  let calls = 0,
    fail = false;
  const { controller: c, setNow } = setup(async () => {
    calls++;
    if (fail) throw new Error('断网');
    return snapshot();
  });
  try {
    await c.refresh();
    assert.equal(calls, 1);
    setNow('2026-10-26T10:30:39+08:00');
    await c.tick();
    assert.equal(calls, 1);
    setNow('2026-10-26T10:30:40+08:00');
    await c.tick();
    assert.equal(calls, 2);
    fail = true;
    setNow('2026-10-26T10:30:50+08:00');
    await c.tick();
    assert.equal(c.snapshot.amount, 400e8);
    assert.match(c.item.text, /行情未更新/);
    fail = false;
    setNow('2026-10-26T10:31:00+08:00');
    await c.tick();
    assert.equal(calls, 4);
    assert.equal(c.state.error, '');
  } finally {
    c.dispose();
  }
});

test('午休请求一次边界值后停止，13点恢复', async () => {
  let calls = 0;
  const { controller: c, setNow } = setup(async () => {
    calls++;
    return snapshot();
  });
  try {
    setNow('2026-10-26T11:30:00+08:00');
    await c.tick();
    assert.equal(calls, 1);
    setNow('2026-10-26T12:00:00+08:00');
    await c.tick();
    assert.equal(calls, 1);
    setNow('2026-10-26T13:00:00+08:00');
    await c.tick();
    assert.equal(calls, 2);
  } finally {
    c.dispose();
  }
});

test('午休重启展示当天缓存温度和时间，失败仍保留，新行情恢复实时且不影响AI', async () => {
  let calls = 0,
    fail = false;
  const { controller: c, setNow } = setup(async () => {
    calls++;
    if (fail) throw new Error('断网');
    const result = temperatureSnapshot(calls === 1 ? '2026-10-26T11:29:09+08:00' : '2026-10-26T13:00:00+08:00');
    if (calls !== 1) result.sameTime.percent = 0;
    return result;
  });
  let restored;
  try {
    setNow('2026-10-26T11:29:09+08:00');
    await c.refresh();
    assert.match(c.temperatureItem.text, /65℃/);
    assert.doesNotMatch(c.temperatureItem.text, /缓存/);
    setNow('2026-10-26T12:15:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 1, '午休重启不能自动请求');
    assert.match(restored.temperatureItem.text, /65℃.*缓存/);
    assert.match(restored.temperatureItem.text + restored.temperatureItem.tooltip.value, /11:29:09/);
    assert.equal(restored.temperatureResult.score, null, 'AI不能把缓存当成实时温度');
    assert.equal(restored.temperatureChartData().current.score, 65);
    assert.match(restored.temperatureChartData().current.reason, /缓存.*11:29:09/);
    let details = '';
    restored.temperatureOutput.clear = () => {};
    restored.temperatureOutput.appendLine = (value) => {
      details = value;
    };
    restored.showTemperatureDetails();
    assert.match(details, /65\/100.*缓存：2026-10-26 11:29:09/);
    fail = true;
    await restored.refresh(true);
    assert.equal(calls, 2);
    assert.match(restored.temperatureItem.text, /65℃.*缓存/);
    assert.match(restored.temperatureItem.tooltip.value, /11:29:09/);
    assert.equal(restored.temperatureResult.score, null);
    await restored.togglePause();
    assert.equal(restored.temperatureItem.text, '温度 · 已暂停');
    assert.equal(restored.temperatureChartData().current.score, null);
    await restored.togglePause();
    assert.equal(calls, 2, '午休恢复自动刷新不能发起请求');
    assert.match(restored.temperatureItem.text, /65℃.*缓存/);
    fail = false;
    setNow('2026-10-26T13:00:00+08:00');
    await restored.tick();
    assert.equal(calls, 3);
    assert.match(restored.temperatureItem.text, /62℃/);
    assert.doesNotMatch(restored.temperatureItem.text, /缓存/);
    assert.equal(restored.temperatureResult.score, 62);
    assert.equal(restored.temperatureChartData().current.score, 62);
    assert.doesNotMatch(restored.temperatureChartData().current.reason, /缓存/);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('收盘缓存重启及手动失败不报未更新，悬浮保留时间和错误且盘外不请求', async () => {
  let calls = 0;
  const {
    controller: original,
    store,
    setNow
  } = setup(async () => {
    calls++;
    throw new Error('网络断开');
  });
  const closing = temperatureSnapshot('2026-12-09T17:16:37+08:00');
  closing.comparisonTime = '15:00';
  closing.sameTime.current = closing.amount;
  closing.markets[0].timestamp = '20261209161427';
  closing.markets[1].timestamp = '20261209161451';
  store.set('snapshot', closing);
  store.set('temperatureLastValidSnapshot', closing);
  let restored;
  try {
    setNow('2026-12-09T18:00:00+08:00');
    restored = new TurnoverController(original.context, original.provider, original.now);
    restored.start();
    assert.equal(calls, 0);
    assert.equal(restored.state.cached, true);
    assert.doesNotMatch(restored.item.text, /warning|行情未更新/);
    assert.match(restored.item.tooltip.value, /收盘缓存/);
    assert.match(restored.item.tooltip.value, /17:16:37/);
    assert.equal(restored.temperatureItem.text, '65℃ 偏热');
    assert.match(restored.temperatureItem.tooltip.value, /缓存：2026-12-09 17:16:37/);
    assert.doesNotMatch(restored.temperatureItem.tooltip.value, /当前温度未更新/);
    assert.equal(restored.temperatureResult.score, null, '缓存不能供AI冒充实时温度');
    assert.match(restored.temperatureChartData().current.reason, /缓存：2026-12-09 17:16:37/);

    await restored.refresh(true);
    assert.equal(calls, 1);
    assert.equal(restored.state.error, '网络断开');
    assert.doesNotMatch(restored.item.text, /warning|行情未更新/);
    assert.match(restored.item.tooltip.value, /请求失败：网络断开/);
    assert.equal(restored.temperatureItem.text, '65℃ 偏热');
    assert.match(restored.temperatureItem.tooltip.value, /最近一次请求失败：网络断开/);
    assert.doesNotMatch(restored.temperatureItem.tooltip.value, /当前温度未更新/);

    restored.config.temperature.statusBarMode = 'breadth';
    restored.render();
    assert.equal(restored.temperatureItem.text, '涨1100 跌700');
    assert.match(restored.temperatureItem.tooltip.value, /收盘缓存/);
    assert.match(restored.temperatureItem.tooltip.value, /网络断开/);

    setNow('2026-12-10T08:59:59+08:00');
    await restored.tick();
    assert.equal(calls, 1);
    assert.doesNotMatch(restored.item.text, /warning|行情未更新/);
    assert.equal(restored.temperatureItem.text, '涨1100 跌700');
    setNow('2026-12-10T09:00:00+08:00');
    await restored.tick();
    assert.equal(calls, 1);
    assert.match(restored.item.text, /0\.00亿/);
    assert.match(restored.temperatureItem.text, /缓存/);
  } finally {
    restored?.dispose();
    original.dispose();
  }
});

test('盘后可从仅存的温度曲线恢复缓存，跨日与未来记录不冒充当天温度', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    return temperatureSnapshot('2026-10-26T11:29:09+08:00');
  });
  let restored;
  try {
    setNow('2026-10-26T11:29:09+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    store.delete('snapshot');
    store.delete('temperatureLastValidSnapshot');
    setNow('2026-10-26T15:20:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 1, '盘后重启不能自动请求');
    assert.match(restored.temperatureItem.text, /65℃.*缓存/);
    assert.match(restored.temperatureItem.text + restored.temperatureItem.tooltip.value, /11:29:09/);
    assert.equal(restored.temperatureResult.score, null);
    assert.doesNotMatch(restored.temperatureItem.tooltip.value, /涨跌家数 \| 60% \|/);
    restored.dispose();
    setNow('2026-10-26T10:00:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.render();
    assert.doesNotMatch(restored.temperatureItem.text, /65℃/);
    restored.dispose();
    setNow('2026-10-27T08:30:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 1, '次日盘前不能自动请求');
    assert.doesNotMatch(restored.temperatureItem.text, /65℃/);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('同一分钟内最新有效温度独立保存，后续无效行情和重启不会回退到旧的曲线采样', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    const times = ['10:30:00', '10:30:40', '10:30:50'];
    const value = temperatureSnapshot(`2026-10-26T${times[calls - 1]}+08:00`);
    if (calls === 2) value.sameTime.percent = 0;
    if (calls === 3) value.markets[0].breadth = null;
    return value;
  });
  let restored;
  try {
    for (const time of ['10:30:00', '10:30:40', '10:30:50']) {
      setNow(`2026-10-26T${time}+08:00`);
      await c.refresh();
    }
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('temperatureHistory').points.length, 1);
    assert.equal(store.get('temperatureHistory').points[0].score, 65);
    assert.equal(store.get('temperatureHistory').points[0].time, '10:30:00');
    assert.equal(store.get('snapshot').markets[0].breadth, null);
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:40.000Z');
    assert.match(c.temperatureItem.text, /62℃.*缓存 10:30:40/);

    c.dispose();
    setNow('2026-10-26T12:00:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 3, '午休重启不能自动请求');
    assert.equal(restored.temperatureItem.text, '62℃ 偏热 · 缓存 10:30:40');
    assert.match(restored.temperatureItem.tooltip.value, /成交额较昨日同刻.*0\.00%/);
    assert.equal(restored.temperatureResult.score, null);
    assert.equal(restored.temperatureChartData().current.score, 62);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('11:30边界的有效温度可在无效行情覆盖原快照后跨重启恢复', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    const times = ['11:29:09', '11:30:00', '11:30:30'];
    const value = temperatureSnapshot(`2026-10-26T${times[calls - 1]}+08:00`);
    if (calls === 2) value.sameTime.percent = 0;
    if (calls === 3) value.markets[0].breadth = null;
    return value;
  });
  let restored;
  try {
    setNow('2026-10-26T11:29:09+08:00');
    await c.refresh();
    setNow('2026-10-26T11:30:00+08:00');
    await c.tick();
    setNow('2026-10-26T11:30:30+08:00');
    await c.refresh(true);
    await c.temperatureSnapshotWrite;
    assert.equal(calls, 3);
    assert.equal(store.get('temperatureHistory').points.at(-1).time, '11:29:09');
    assert.equal(store.get('snapshot').markets[0].breadth, null);
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T03:30:00.000Z');

    c.dispose();
    setNow('2026-10-26T12:15:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 3, '午休重启不能自动请求');
    assert.equal(restored.temperatureItem.text, '62℃ 偏热 · 缓存 11:30:00');
    assert.equal(restored.temperatureResult.score, null);
    assert.equal(restored.temperatureChartData().current.score, 62);
    await restored.tick();
    assert.equal(calls, 3, '午休定时检查不能自动请求');
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('系统时钟回拨不会用更早的有效温度覆盖较新的采样', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    const times = ['10:30:40', '10:30:30', '10:30:50'];
    const value = temperatureSnapshot(`2026-10-26T${times[calls - 1]}+08:00`);
    if (calls === 1) value.sameTime.percent = 0;
    if (calls === 3) value.markets[0].breadth = null;
    return value;
  });
  try {
    for (const time of ['10:30:40', '10:30:30', '10:30:50']) {
      setNow(`2026-10-26T${time}+08:00`);
      await c.refresh();
    }
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:40.000Z');
    assert.equal(c.temperatureItem.text, '62℃ 偏热 · 缓存 10:30:40');
    assert.equal(c.temperatureResult.score, null);
  } finally {
    c.dispose();
  }
});

test('系统日期从明天校正回今天时，未来快照不能阻止保存并恢复今天的有效温度', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    const times = ['2026-10-27T10:30:40+08:00', '2026-10-26T10:30:40+08:00', '2026-10-26T10:30:50+08:00'];
    const value = temperatureSnapshot(times[calls - 1]);
    if (calls === 2) value.sameTime.percent = 0;
    if (calls === 3) value.markets[0].breadth = null;
    return value;
  });
  let restored;
  try {
    setNow('2026-10-27T10:30:40+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('temperatureLastValidSnapshot').date, '2026-10-27');
    setNow('2026-10-26T10:30:40+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('temperatureLastValidSnapshot').date, '2026-10-26');
    assert.equal(c.temperatureResult.score, 62);
    setNow('2026-10-26T10:30:50+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('snapshot').markets[0].breadth, null);
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:40.000Z');
    c.dispose();

    setNow('2026-10-26T12:00:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 3, '午休重启不能自动请求');
    assert.equal(restored.temperatureItem.text, '62℃ 偏热 · 缓存 10:30:40');
    assert.equal(restored.temperatureResult.score, null);
    assert.equal(restored.temperatureChartData().current.score, 62);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('报价时钟领先一秒仍保存有效实时温度，之后按原采集时间恢复', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    const times = ['10:30:40', '10:30:39', '10:30:50'];
    const value = temperatureSnapshot(`2026-10-26T${times[calls - 1]}+08:00`);
    if (calls === 1) value.markets.forEach((market) => (market.timestamp = '20261026103041'));
    if (calls === 2) value.sameTime.percent = 0;
    if (calls === 3) value.markets[0].breadth = null;
    return value;
  });
  let restored;
  try {
    setNow('2026-10-26T10:30:40+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.equal(c.temperatureResult.score, 65);
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:40.000Z');
    setNow('2026-10-26T10:30:39+08:00');
    await c.refresh();
    setNow('2026-10-26T10:30:50+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:40.000Z');
    c.dispose();
    setNow('2026-10-26T12:00:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(calls, 3);
    assert.equal(restored.temperatureItem.text, '65℃ 偏热 · 缓存 10:30:40');
    assert.match(restored.temperatureItem.tooltip.value, /沪深报价：10:30:41 \/ 10:30:41/);
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('温度缓存写入失败或缓慢不阻塞行情，完成后按采样顺序保存最新值', async () => {
  let calls = 0,
    writes = 0,
    release;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    return temperatureSnapshot(`2026-10-26T10:30:${String(calls * 10).padStart(2, '0')}+08:00`);
  });
  const update = c.context.globalState.update;
  const messages = [];
  c.output.appendLine = (message) => messages.push(message);
  c.context.globalState.update = async (key, value) => {
    if (key === 'temperatureLastValidSnapshot') {
      writes++;
      if (writes === 1) throw new Error('存储不可用');
      if (writes === 2)
        await new Promise((resolve) => {
          release = resolve;
        });
    }
    return update(key, value);
  };
  try {
    setNow('2026-10-26T10:30:10+08:00');
    await c.refresh();
    await c.temperatureSnapshotWrite;
    assert.match(messages.join('\n'), /温度缓存保存失败：存储不可用/);
    assert.equal(c.temperatureResult.score, 65);
    assert.equal(store.get('snapshot').fetchedAt, '2026-10-26T02:30:10.000Z');

    setNow('2026-10-26T10:30:20+08:00');
    await c.refresh();
    assert.equal(typeof release, 'function');
    assert.equal(c.temperatureResult.score, 65);
    setNow('2026-10-26T10:30:30+08:00');
    await c.refresh();
    assert.equal(calls, 3, '缓存写入尚未完成时行情仍能更新');
    assert.equal(store.get('snapshot').fetchedAt, '2026-10-26T02:30:30.000Z');
    release();
    await c.temperatureSnapshotWrite;
    assert.equal(writes, 3);
    assert.equal(store.get('temperatureLastValidSnapshot').fetchedAt, '2026-10-26T02:30:30.000Z');
  } finally {
    release?.();
    c.dispose();
  }
});

test('成交额和市场温度只确认一次收盘，跨日和盘外恢复显示不再请求', async () => {
  let calls = 0;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    if (calls === 2) throw new Error('收盘确认失败');
    return calls === 3 ? openingSnapshot('2026-10-27T09:25:00+08:00') : snapshot();
  });
  let restored;
  try {
    setNow('2026-10-26T14:59:55+08:00');
    await c.refresh();
    const saved = store.get('snapshot');
    for (const [time, expected] of [
      ['2026-10-26T15:00:00+08:00', 1],
      ['2026-10-26T15:01:00+08:00', 2],
      ['2026-10-26T15:01:10+08:00', 2],
      ['2026-10-26T15:10:00+08:00', 2],
      ['2026-10-27T00:00:00+08:00', 2],
      ['2026-10-27T09:24:59+08:00', 2]
    ]) {
      setNow(time);
      await c.tick();
      assert.equal(calls, expected, time);
    }
    assert.equal(store.get('snapshot'), saved);
    c.setHidden(true);
    c.setHidden(false);
    await c.togglePause();
    await c.togglePause();
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(restored.snapshot, saved);
    assert.equal(calls, 2);
    restored.dispose();
    setNow('2026-10-27T09:25:00+08:00');
    await c.tick();
    assert.equal(calls, 3);
    assert.equal(c.snapshot.date, '2026-10-27');
  } finally {
    c.dispose();
    restored?.dispose();
  }
});

test('交易日9点清零旧成交额，09:25后失败和重启显示待获取，成功后恢复', async () => {
  let calls = 0,
    fail = true;
  const {
    controller: c,
    setNow,
    store
  } = setup(async () => {
    calls++;
    if (calls === 1) return snapshot();
    if (fail) throw new Error('开盘行情暂不可用');
    return openingSnapshot(calls === 4 ? '2026-10-27T09:25:10+08:00' : '2026-10-27T09:30:00+08:00');
  });
  let restored;
  try {
    setNow('2026-10-26T14:59:55+08:00');
    await c.refresh();
    const saved = store.get('snapshot');
    assert.equal(saved.date, '2026-10-26');

    setNow('2026-10-27T08:59:59+08:00');
    await c.tick();
    assert.match(c.item.text, /\$\(graph\) 400\.00亿/);
    assert.equal(calls, 1);

    setNow('2026-10-27T09:00:00+08:00');
    await c.tick();
    assert.match(c.item.text, /\$\(graph\) 0\.00亿/);
    assert.match(c.item.text, /比较待更新/);
    assert.doesNotMatch(c.item.text, /400\.00亿|[+-]<?\d+\.\d+%/);
    assert.equal(calls, 1, '清零只改变本地显示，不请求行情');
    assert.equal(c.snapshot, saved, '不能伪造新的行情快照');
    assert.equal(store.get('snapshot'), saved, '不能覆盖持久化的昨日真实快照');

    c.setHidden(true);
    assert.equal(c.item.visible, false);
    c.setHidden(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(c.item.text, /\$\(graph\) 0\.00亿/);
    await c.togglePause();
    assert.match(c.item.text, /\$\(graph\) 0\.00亿/);
    assert.match(c.item.text, /已暂停/);
    await c.togglePause();
    assert.equal(calls, 1, '老板键和恢复自动刷新均不能导致盘外请求');

    setNow('2026-10-27T09:01:00+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    assert.equal(restored.snapshot, saved);
    assert.match(restored.item.text, /\$\(graph\) 0\.00亿/);
    assert.equal(calls, 1, '重启时显示清零，但不请求或改写缓存');
    assert.equal(store.get('snapshot'), saved);
    restored.dispose();

    setNow('2026-10-27T09:24:59+08:00');
    await c.tick();
    assert.equal(calls, 1);
    setNow('2026-10-27T09:25:00+08:00');
    await c.tick();
    assert.equal(calls, 2);
    assert.match(c.item.text, /\$\(graph\) 待获取/);
    assert.match(c.item.text, /比较待更新/);
    assert.doesNotMatch(c.item.text, /\$\(graph\) (?:400\.00|0\.00)亿/);
    assert.match(c.item.text, /行情未更新/);
    assert.equal(store.get('snapshot'), saved, '失败保留原始缓存，不能显示其为今天成交额');

    setNow('2026-10-27T09:25:05+08:00');
    restored = new TurnoverController(c.context, c.provider, c.now);
    restored.start();
    await restored.inflight;
    assert.equal(calls, 3, '开盘后重启可重新请求当日行情');
    assert.match(restored.item.text, /\$\(graph\) 待获取/);
    assert.match(restored.item.text, /比较待更新/);
    assert.match(restored.item.text, /行情未更新/);
    assert.doesNotMatch(restored.item.text, /\$\(graph\) (?:400\.00|0\.00)亿/);
    assert.equal(store.get('snapshot'), saved);
    restored.dispose();

    setNow('2026-10-27T09:25:09+08:00');
    await c.tick();
    assert.equal(calls, 3);
    assert.match(c.item.text, /\$\(graph\) 待获取/);
    fail = false;
    setNow('2026-10-27T09:25:10+08:00');
    await c.tick();
    assert.equal(calls, 4);
    assert.match(c.item.text, /\$\(graph\) 1\.00亿/);
    assert.doesNotMatch(c.item.text, /行情未更新|等待今日行情/);
    assert.equal(store.get('snapshot').date, '2026-10-27');
    setNow('2026-10-27T09:29:59+08:00');
    await c.tick();
    assert.equal(calls, 4, '有效开盘行情只获取一次');
    setNow('2026-10-27T09:30:00+08:00');
    await c.tick();
    assert.equal(calls, 5);
    setNow('2026-10-27T09:30:10+08:00');
    await c.tick();
    assert.equal(calls, 6, '09:30后恢复每10秒刷新');
  } finally {
    restored?.dispose();
    c.dispose();
  }
});

test('周末和自定义休市日的9点保留旧成交额且不自动请求', async () => {
  let calls = 0;
  configValues.additionalClosedDates = ['2026-10-27'];
  const { controller: c, setNow } = setup(async () => {
    calls++;
    return snapshot();
  });
  try {
    c.snapshot = snapshot();
    for (const time of ['2026-10-27T09:00:00+08:00', '2026-10-31T09:00:00+08:00']) {
      setNow(time);
      await c.tick();
      assert.match(c.item.text, /\$\(graph\) 400\.00亿/, time);
      assert.equal(calls, 0, time);
    }
  } finally {
    delete configValues.additionalClosedDates;
    c.dispose();
  }
});

test('09:25取得一次有效成交额后停止请求，09:30恢复每10秒刷新', async () => {
  let calls = 0;
  const { controller: c, setNow } = setup(async () => {
    calls++;
    return openingSnapshot();
  });
  try {
    c.lastPhase = 'before';
    setNow('2026-10-26T09:24:59+08:00');
    await c.tick();
    assert.equal(calls, 0);
    setNow('2026-10-26T09:25:00+08:00');
    await c.tick();
    assert.equal(calls, 1);
    assert.match(c.item.text, /\$\(graph\) 1.00亿/);
    for (const time of ['09:25:09', '09:25:10', '09:26:00', '09:28:00', '09:29:59']) {
      setNow(`2026-10-26T${time}+08:00`);
      await c.tick();
      assert.equal(calls, 1, time);
      assert.match(c.item.text, /\$\(graph\) 1.00亿/);
      assert.doesNotMatch(c.item.text, /行情未更新/);
    }
    setNow('2026-10-26T09:30:00+08:00');
    await c.tick();
    assert.equal(calls, 2);
    setNow('2026-10-26T09:30:09+08:00');
    await c.tick();
    assert.equal(calls, 2);
    setNow('2026-10-26T09:30:10+08:00');
    await c.tick();
    assert.equal(calls, 3);
    c.state.paused = true;
    setNow('2026-10-26T09:30:20+08:00');
    await c.tick();
    assert.equal(calls, 3);
  } finally {
    c.dispose();
  }
});

test('09:25请求失败按10秒重试，取得当日有效数据后立即停止重试', async () => {
  let calls = 0;
  const { controller: c, setNow } = setup(async () => {
    calls++;
    if (calls < 3) throw new Error('开盘数据未就绪');
    return openingSnapshot('2026-10-26T09:25:20+08:00');
  });
  try {
    c.lastPhase = 'before';
    for (const [time, count] of [
      ['09:25:00', 1],
      ['09:25:09', 1],
      ['09:25:10', 2],
      ['09:25:19', 2],
      ['09:25:20', 3],
      ['09:25:30', 3],
      ['09:29:59', 3]
    ]) {
      setNow(`2026-10-26T${time}+08:00`);
      await c.tick();
      assert.equal(calls, count, time);
    }
    assert.equal(c.state.error, '');
    assert.match(c.item.text, /\$\(graph\) 1.00亿/);
  } finally {
    c.dispose();
  }
});

test('当日开盘快照重载后不重复自动请求，手动可重取，次日重新采集', async () => {
  let calls = 0,
    at = '2026-10-26T09:25:00+08:00';
  const load = async () => {
    calls++;
    return openingSnapshot(at);
  };
  const { controller: c, setNow } = setup(load);
  let restored;
  try {
    c.lastPhase = 'before';
    setNow(at);
    await c.tick();
    await c.refresh();
    assert.equal(calls, 1);
    await c.refresh(true);
    assert.equal(calls, 2, '主动手动刷新仍可重取');
    at = '2026-10-26T09:25:40+08:00';
    restored = new TurnoverController(c.context, { load }, () => new Date(at));
    restored.start();
    await restored.inflight;
    assert.equal(calls, 2, '重载复用已持久化的当日有效快照');
    assert.equal(restored.state.cached, false);
    assert.doesNotMatch(restored.item.text, /行情未更新/);
    at = '2026-10-27T09:25:00+08:00';
    await restored.tick();
    assert.equal(calls, 3, '昨日快照不能跳过今日请求');
    assert.equal(restored.snapshot.date, '2026-10-27');
    at = '2026-10-27T09:25:10+08:00';
    await restored.tick();
    assert.equal(calls, 3);
  } finally {
    c.dispose();
    restored?.dispose();
  }
});

test('进行中的请求合并；暂停和释放会取消请求', async () => {
  let resolve,
    signal,
    calls = 0;
  const { controller: c } = setup((s) => {
    calls++;
    signal = s;
    return new Promise((r) => {
      resolve = r;
    });
  });
  try {
    const first = c.refresh();
    const second = c.refresh();
    assert.equal(first, second);
    assert.equal(calls, 1);
    await c.togglePause();
    assert.equal(signal.aborted, true);
    resolve(snapshot());
    await first;
    assert.equal(c.snapshot, null);
    await c.tick();
    assert.equal(calls, 1);
  } finally {
    c.dispose();
  }
});

test('禁用后隐藏状态栏，释放后不再更新UI', async () => {
  const { controller: c } = setup(async () => snapshot());
  try {
    await c.refresh();
    assert.equal(c.item.visible, true);
    configValues.enabled = false;
    configurationListener({ affectsConfiguration: () => true });
    assert.equal(c.item.visible, false);
    const oldText = c.item.text;
    c.dispose();
    c.render();
    assert.equal(c.item.text, oldText);
  } finally {
    delete configValues.enabled;
    c.dispose();
  }
});

test('未来日期异常时拒绝覆盖成功快照', async () => {
  const { controller: c } = setup(async () => {
    const s = snapshot();
    s.date = '2026-10-27';
    return s;
  });
  try {
    await c.refresh();
    assert.equal(c.snapshot, null);
    assert.match(c.state.error, /晚于北京时间/);
  } finally {
    c.dispose();
  }
});

test('成交额弹窗只使用成功的新行情，变色及去重与刷新、暂停、老板键一致', async () => {
  turnoverNotifications.length = 0;
  let resolve;
  const { controller: c, store } = setup(async () => snapshot());
  try {
    c.snapshot = snapshot();
    c.state.cached = true;
    c.render();
    assert.equal(turnoverNotifications.length, 0);
    assert.equal(c.item.color, undefined);
    await c.refresh();
    await c.turnoverAlerts.write;
    assert.equal(turnoverNotifications.length, 1);
    assert.equal(c.item.color.id, 'charts.red');
    assert.equal(store.get('turnoverAlertDays').up, '2026-10-26');
    await c.refresh();
    c.render();
    assert.equal(turnoverNotifications.length, 1);
    configValues['turnoverAlerts.enabled'] = false;
    configurationListener({ affectsConfiguration: () => true });
    assert.equal(c.item.color.id, 'charts.red');
    configValues['turnoverAlerts.colorize'] = false;
    configurationListener({ affectsConfiguration: () => true });
    assert.equal(c.item.color, undefined);
    configValues['turnoverAlerts.colorize'] = true;
    configValues['turnoverAlerts.enabled'] = true;
    configurationListener({ affectsConfiguration: () => true });
    const down = snapshot();
    down.sameTime = { previous: 600e8, current: 398e8, delta: -202e8, percent: (-202 / 600) * 100 };
    c.provider.load = () =>
      new Promise((r) => {
        resolve = r;
      });
    const pending = c.refresh();
    // Hiding while a request is pending must never emit a late popup.
    c.hidden = true;
    resolve(down);
    await pending;
    assert.equal(turnoverNotifications.length, 1);
    assert.equal(c.item.visible, false);
    c.hidden = false;
    c.provider.load = async () => down;
    await c.refresh();
    assert.equal(turnoverNotifications.length, 2);
    assert.equal(c.item.color.id, 'charts.green');
    await c.togglePause();
    assert.equal(c.item.color, undefined);
    c.provider.load = async () => {
      throw new Error('网络失败');
    };
    await c.refresh();
    assert.equal(turnoverNotifications.length, 2);
    assert.equal(c.item.color, undefined);
  } finally {
    for (const key of Object.keys(configValues)) if (key.startsWith('turnoverAlerts.')) delete configValues[key];
    c.dispose();
  }
});

test('关闭再启用时等待取消中的请求，随后重新获取', async () => {
  let resolve,
    calls = 0;
  const { controller: c } = setup(() => {
    calls++;
    return calls === 1
      ? new Promise((r) => {
          resolve = r;
        })
      : Promise.resolve(snapshot());
  });
  try {
    const first = c.refresh();
    configValues.enabled = false;
    configurationListener({ affectsConfiguration: () => true });
    configValues.enabled = true;
    configurationListener({ affectsConfiguration: () => true });
    resolve(snapshot());
    await first;
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 2);
    assert.equal(c.snapshot.amount, 400e8);
  } finally {
    delete configValues.enabled;
    c.dispose();
  }
});

test('行情未变化时每秒时钟检查不重新写入状态栏或悬浮内容', async () => {
  const { controller: c, setNow } = setup(async () => snapshot());
  try {
    await c.refresh();
    const writes = { ...c.item.writes };
    const tooltip = c.item.tooltip;
    const showCalls = c.item.showCalls;
    for (let second = 31; second <= 39; second++) {
      setNow(`2026-10-26T10:30:${second}+08:00`);
      await c.tick();
    }
    assert.deepEqual(c.item.writes, writes);
    assert.equal(c.item.tooltip, tooltip);
    assert.equal(c.item.showCalls, showCalls);
  } finally {
    c.dispose();
  }
});

test('已有行情时开始刷新和重复返回相同数据不会重建悬浮提示', async () => {
  const { controller: c } = setup(async () => snapshot());
  try {
    await c.refresh();
    const writes = { ...c.item.writes };
    const tooltip = c.item.tooltip;
    await c.refresh();
    assert.deepEqual(c.item.writes, writes);
    assert.equal(c.item.tooltip, tooltip);
  } finally {
    c.dispose();
  }
});

test('新成交额、暂停及过期状态仍会及时更新，随后停止重复写入', async () => {
  const { controller: c, setNow } = setup(async () => snapshot());
  try {
    await c.refresh();
    const initial = c.item.tooltip;
    c.snapshot = { ...c.snapshot, amount: 500e8 };
    c.render();
    assert.match(c.item.text, /500\.00亿/);
    assert.notEqual(c.item.tooltip, initial);
    const updated = c.item.tooltip;
    c.render();
    assert.equal(c.item.tooltip, updated);
    setNow('2026-10-26T10:33:31+08:00');
    c.render();
    assert.match(c.item.text, /行情未更新/);
    const stale = c.item.tooltip;
    c.render();
    assert.equal(c.item.tooltip, stale);
    await c.togglePause();
    assert.match(c.item.text, /已暂停/);
    assert.notEqual(c.item.tooltip, stale);
  } finally {
    c.dispose();
  }
});

test('状态栏只在显示状态切换时调用show或hide', async () => {
  const { controller: c } = setup(async () => snapshot());
  try {
    await c.refresh();
    assert.equal(c.item.showCalls, 1);
    c.render();
    assert.equal(c.item.showCalls, 1);
    configValues.enabled = false;
    configurationListener({ affectsConfiguration: () => true });
    c.render();
    c.render();
    assert.equal(c.item.hideCalls, 1);
    configValues.enabled = true;
    configurationListener({ affectsConfiguration: () => true });
    await new Promise((r) => setImmediate(r));
    assert.equal(c.item.showCalls, 2);
  } finally {
    delete configValues.enabled;
    c.dispose();
  }
});
