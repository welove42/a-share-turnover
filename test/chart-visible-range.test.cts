'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  vm = require('node:vm');
const { visibleRange } = require('../src/webviews/chart/visible-range.ts');

const bar = (time, close, high = close, low = close) => ({ time, open: close, close, high, low, volume: 1 });

test('可见K线统计使用区间内最高最低和首尾收盘价', () => {
  const bars = [bar('2026-10-01', 10, 12, 9), bar('2026-10-02', 11, 15, 10), bar('2026-10-03', 12, 13, 8)];
  assert.deepEqual(visibleRange(bars, 'daily', ''), {
    start: '2026-10-01',
    end: '2026-10-03',
    high: { value: 15, time: '2026-10-02' },
    low: { value: 8, time: '2026-10-03' },
    change: 20
  });
  const subset = visibleRange(bars.slice(1), 'weekly', '');
  assert.equal(subset.low.value, 8);
  assert.equal(subset.start, '2026-10-02');
  assert.ok(Math.abs(subset.change - 100 / 11) < 1e-10);
});

test('分时和五日分时只统计采样价，空或无效价格不制造数值', () => {
  const bars = [bar('0930', 10, 99, 1), bar('1000', 12, 99, 1), bar('1030', 11, 99, 1)];
  const sample = visibleRange(bars, 'intraday', '2026-12-10');
  assert.deepEqual(sample.high, { value: 12, time: '2026-12-10 10:00' });
  assert.deepEqual(sample.low, { value: 10, time: '2026-12-10 09:30' });
  assert.equal(sample.change, 10);
  assert.deepEqual(visibleRange([bar('2026-12-09 14:59', 11), bar('2026-12-10 09:30', 10)], 'intraday5', ''), {
    start: '2026-12-09 14:59',
    end: '2026-12-10 09:30',
    high: { value: 11, time: '2026-12-09 14:59' },
    low: { value: 10, time: '2026-12-10 09:30' },
    change: -100 / 11
  });
  assert.equal(visibleRange([], 'daily', ''), null);
  assert.equal(visibleRange([bar('a', 10)], 'daily', '').change, null);
  assert.deepEqual(visibleRange([bar('a', 0, NaN, -1), bar('b', 10, undefined, null)], 'daily', ''), {
    start: 'a',
    end: 'b',
    high: { value: 10, time: 'b' },
    low: { value: -1, time: 'a' },
    change: null
  });
  assert.ok(Math.abs(visibleRange([bar('a', 10), bar('b', -1)], 'daily', '').change + 110) < 1e-10);
  assert.equal(visibleRange([bar('a', -1), bar('b', 10)], 'daily', '').change, null);
  assert.equal(visibleRange([bar('a', 10), bar('b', -1)], 'intraday', '').change, null);
});

function chart({ missing = [] } = {}) {
  const nodes = new Map(),
    receivers = [],
    messages = [],
    resizeCallbacks = [],
    frames = new Map();
  let nextFrame = 0;
  function node(id, dataset = {}) {
    const listeners = new Map(),
      attributes = new Map(),
      classes = new Set();
    let text = '';
    const item = {
      id,
      dataset,
      children: [],
      hidden: false,
      style: {
        setProperty(key, value) {
          this[key] = String(value);
        }
      },
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name)
      },
      setAttribute: (key, value) => attributes.set(key, String(value)),
      getAttribute: (key) => attributes.get(key) ?? null,
      removeAttribute: (key) => attributes.delete(key),
      addEventListener(event, listener) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(listener);
      },
      dispatch(event, props = {}) {
        for (const listener of listeners.get(event) || []) listener({ target: item, preventDefault() {}, ...props });
      },
      click() {
        this.dispatch('click');
      },
      append(...items) {
        this.children.push(...items);
      },
      replaceChildren(...items) {
        text = '';
        this.children = items;
      },
      getScreenCTM() {
        return { inverse: () => ({}) };
      }
    };
    Object.defineProperty(item, 'textContent', {
      get: () => text + item.children.map((child) => child.textContent || '').join(''),
      set: (value) => {
        text = String(value);
        item.children = [];
      }
    });
    nodes.set(id, item);
    return item;
  }
  const body = node('body', { token: 'test', symbol: 'sh600105' });
  const document = {
    body,
    hidden: false,
    addEventListener: (event, listener) => body.addEventListener(event, listener),
    getElementById: (id) => (missing.includes(id) ? null : nodes.get(id) || node(id)),
    createElement: (tag) => node(tag),
    createElementNS: (_, tag) => node(tag),
    createDocumentFragment: () => node('fragment'),
    querySelectorAll: () => []
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dist/webviews/chart.js'), 'utf8'), {
    document,
    window: {
      addEventListener: (event, listener) => {
        if (event === 'message') receivers.push(listener);
      }
    },
    ResizeObserver: class {
      constructor(callback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
    },
    requestAnimationFrame: (callback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ getState: () => ({ range: 30 }), setState() {}, postMessage: (m) => messages.push(m) })
  });
  return {
    nodes,
    messages,
    receive: (message) => receivers.forEach((listener) => listener({ data: { token: 'test', ...message } })),
    resize: () => resizeCallbacks.forEach((callback) => callback()),
    frameCount: () => frames.size,
    flushFrame: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((f) => f());
    }
  };
}

test('侧栏跟随可见K线缩放，本地收起并合并尺寸变化重绘，不请求行情', () => {
  const p = chart(),
    data = {
      symbol: 'sh600105',
      name: '测试股',
      mode: 'daily',
      source: '测试',
      date: '2026-04-01',
      adjustment: '前复权',
      historyComplete: true,
      bars: Array.from({ length: 90 }, (_, i) =>
        bar(new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), 100 + i, 110 + i, 90 + i)
      )
    };
  p.receive({ type: 'select-mode', mode: 'daily' });
  p.receive({ type: 'data', data });
  const panel = p.nodes.get('visible-range'),
    toggle = p.nodes.get('sidebar-toggle'),
    sidebar = p.nodes.get('chart-sidebar'),
    layout = p.nodes.get('chart-layout');
  assert.equal(panel.hidden, false);
  assert.match(panel.textContent, /日K.*2026-03-02 至 2026-03-31.*前复权/);
  assert.match(panel.textContent, /区间最高199\.00（2026-03-31）.*区间最低150\.00（2026-03-02）/);
  assert.match(panel.textContent, /首根至末根收盘价/);
  const before = p.messages.length,
    initialRange = p.nodes.get('range-info').textContent;
  toggle.click();
  assert.equal(sidebar.hidden, true);
  assert.equal(layout.classList.contains('sidebar-collapsed'), true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.textContent, '显示数据');
  toggle.click();
  assert.equal(sidebar.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.textContent, '收起数据');
  assert.equal(p.messages.length, before);
  assert.equal(p.nodes.get('range-info').textContent, initialRange);
  const svg = p.nodes.get('svg');
  const replaceChildren = svg.replaceChildren;
  let draws = 0;
  svg.replaceChildren = function (...children) {
    draws++;
    replaceChildren.apply(this, children);
  };
  p.resize();
  p.resize();
  assert.equal(p.frameCount(), 1);
  p.flushFrame();
  assert.equal(draws, 1);
  assert.equal(p.nodes.get('range-info').textContent, initialRange);
  assert.equal(p.messages.length, before);
  p.nodes.get('zoom-out').click();
  assert.match(panel.textContent, /2026-01-31 至 2026-03-31/);
  assert.match(panel.textContent, /区间最低120\.00（2026-01-31）/);
});

test('切换周期、非保留式加载或无数据会清除旧统计，缺少新节点也能绘图', () => {
  const p = chart(),
    data = {
      symbol: 'sh600105',
      name: '测试股',
      mode: 'intraday',
      source: '测试',
      date: '2026-12-10',
      previousClose: 9,
      bars: [bar('0930', 10), bar('1000', 11)]
    };
  p.receive({ type: 'data', data });
  const panel = p.nodes.get('visible-range');
  assert.match(panel.textContent, /采样最高11\.00.*非全天极值/);
  p.receive({ type: 'loading', mode: 'intraday', preserve: true });
  assert.equal(panel.hidden, false);
  p.receive({ type: 'loading', mode: 'intraday', preserve: false });
  assert.equal(panel.hidden, true);
  p.resize();
  p.flushFrame();
  assert.equal(panel.hidden, true);
  p.receive({ type: 'data', data });
  assert.equal(panel.hidden, false);
  p.receive({ type: 'select-mode', mode: 'daily' });
  assert.equal(panel.hidden, true);
  p.receive({ type: 'data', data: { ...data, mode: 'daily', bars: [] } });
  assert.equal(panel.hidden, true);
  const incomplete = chart({ missing: ['visible-range', 'chart-sidebar', 'chart-layout', 'sidebar-toggle'] });
  assert.doesNotThrow(() => incomplete.receive({ type: 'data', data }));
  assert.ok(incomplete.nodes.get('svg').children.length);
});
