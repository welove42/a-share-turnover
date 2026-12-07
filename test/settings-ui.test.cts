'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  vm = require('node:vm'),
  fs = require('node:fs'),
  path = require('node:path');
function page() {
  const nodes = new Map(),
    sent = [],
    timers = new Map();
  let receive,
    timerId = 0;
  function element(tag) {
    const handlers = {},
      attributes = {};
    return {
      tag,
      children: [],
      dataset: {},
      value: '',
      textContent: '',
      hidden: false,
      disabled: false,
      append(...children) {
        for (const child of children) {
          if (child.parentElement)
            child.parentElement.children = child.parentElement.children.filter((n) => n !== child);
          child.parentElement = this;
          this.children.push(child);
        }
      },
      replaceChildren(...children) {
        this.children.forEach((child) => (child.parentElement = null));
        this.children = [];
        this.append(...children);
      },
      setAttribute(k, v) {
        attributes[k] = v;
      },
      getAttribute(k) {
        return attributes[k];
      },
      removeAttribute(k) {
        delete attributes[k];
      },
      contains(child) {
        return this === child || this.children.some((n) => n.contains(child));
      },
      focus() {
        document.activeElement = this;
      },
      scrollIntoView() {},
      addEventListener(k, f) {
        (handlers[k] ||= []).push(f);
      },
      dispatch(k, event = {}) {
        for (const handler of handlers[k] || [])
          handler({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
      }
    };
  }
  const document = {
    ...element('document'),
    body: { dataset: { token: 'test' } },
    activeElement: null,
    createElement: element,
    getElementById: (id) => {
      if (!nodes.has(id)) nodes.set(id, element(id));
      return nodes.get(id);
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dist/webviews/settings.js'), 'utf8'), {
    document,
    setInterval: (fn) => {
      timers.set(++timerId, fn);
      return timerId;
    },
    clearInterval: (id) => timers.delete(id),
    window: {
      addEventListener: (_, fn) => {
        receive = fn;
      }
    },
    acquireVsCodeApi: () => ({ postMessage: (m) => sent.push(m) })
  });
  return { nodes, sent, timers, document, receive: (message) => receive({ data: { token: 'test', ...message } }) };
}
const descendants = (node) => [node, ...node.children.flatMap(descendants)];
const model = () => [
  {
    id: 'stocks',
    title: '自选与图表',
    actions: [],
    fields: [
      {
        key: 'stocks.symbols',
        label: 'A 股自选',
        help: '',
        type: 'list',
        addLabel: '添加 A 股',
        value: ['sh600105'],
        items: [{ id: 'sh600105', name: '永鼎股份' }]
      }
    ]
  }
];
const aiModel = () => [
  {
    id: 'ai',
    title: 'AI 分析',
    actions: [
      { id: 'ai.save', label: '保存配置' },
      { id: 'ai.test', label: '测试连接' }
    ],
    fields: [
      { key: 'ai.baseUrl', label: 'API 地址', type: 'string', value: 'https://example.com/v1' },
      { key: 'ai.apiKey', label: 'API Key', type: 'secret', configured: true, endpoint: 'https://example.com/v1' },
      { key: 'ai.model', label: '模型名称', type: 'string', value: 'test' }
    ]
  }
];

test('模型列表页内获取、搜索选择和手填，不覆盖当前模型或Key、不自动保存', () => {
  const p = page(),
    groups = aiModel();
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const model = all().find((n) => n.id === 'field-ai.model'),
    key = all().find((n) => n.id === 'field-ai.apiKey');
  key.value = 'fixture-key';
  key.dispatch('input');
  all()
    .find((n) => n.textContent === '获取列表')
    .dispatch('click');
  const request = p.sent.at(-1);
  assert.equal(request.operation, 'models');
  assert.equal(request.key, 'fixture-key');
  assert.equal(model.disabled, true);
  p.receive({
    type: 'aiResult',
    id: request.id,
    operation: 'models',
    ok: true,
    saved: false,
    models: ['alpha', 'model-b', 'test'],
    note: '已获取3个模型'
  });
  assert.equal(model.disabled, false);
  assert.equal(model.value, 'test');
  assert.equal(key.value, 'fixture-key');
  assert.equal(model.getAttribute('aria-expanded'), 'true');
  model.value = 'model';
  model.dispatch('input');
  const options = all().filter((n) => n.getAttribute('role') === 'option');
  assert.deepEqual(
    options.map((n) => n.textContent),
    ['model-b']
  );
  const sentCount = p.sent.length;
  options[0].dispatch('click');
  assert.equal(model.value, 'model-b');
  assert.equal(p.sent.length, sentCount);
  p.receive({ type: 'state', groups });
  assert.equal(model.value, 'model-b');
  model.value = 'custom/provider-model';
  model.dispatch('input');
  assert.match(all().find((n) => n.className === 'model-empty').textContent, /直接输入/);
  all()
    .find((n) => n.textContent === '保存配置')
    .dispatch('click');
  assert.equal(p.sent.at(-1).model, 'custom/provider-model');
  assert.equal(p.sent.at(-1).key, 'fixture-key');
  const testButton = all().find((n) => n.textContent === '测试连接');
  assert.equal(testButton.parentElement.className, 'model-actions');
});
test('模型列表键盘、输入法、焦点离开及API地址变化的处理', () => {
  const p = page();
  p.receive({ type: 'state', groups: aiModel() });
  const all = () => descendants(p.nodes.get('sections'));
  const model = all().find((n) => n.id === 'field-ai.model'),
    url = all().find((n) => n.id === 'field-ai.baseUrl');
  all()
    .find((n) => n.textContent === '获取列表')
    .dispatch('click');
  p.receive({
    type: 'aiResult',
    id: p.sent.at(-1).id,
    operation: 'models',
    ok: true,
    models: ['a', 'b'],
    note: '已获取'
  });
  model.dispatch('keydown', { key: 'Enter', isComposing: true });
  assert.equal(model.value, 'test');
  model.dispatch('keydown', { key: 'ArrowDown' });
  model.dispatch('keydown', { key: 'Enter' });
  assert.equal(model.value, 'b');
  model.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(model.getAttribute('aria-expanded'), 'true');
  model.dispatch('keydown', { key: 'Escape' });
  assert.equal(model.getAttribute('aria-expanded'), 'false');
  model.dispatch('keydown', { key: 'ArrowDown' });
  p.document.dispatch('pointerdown');
  assert.equal(model.getAttribute('aria-expanded'), 'false');
  url.value = 'https://new.example/v1';
  url.dispatch('input');
  model.dispatch('keydown', { key: 'ArrowDown' });
  assert.match(all().find((n) => n.className === 'model-empty').textContent, /先点击/);
});
test('模型获取失败或取消保留手填内容，旧请求结果不能覆盖新候选', () => {
  const p = page();
  p.receive({ type: 'state', groups: aiModel() });
  const all = () => descendants(p.nodes.get('sections')),
    button = all().find((n) => n.textContent === '获取列表');
  const model = all().find((n) => n.id === 'field-ai.model');
  model.value = 'my-model';
  model.dispatch('input');
  button.dispatch('click');
  const first = p.sent.at(-1);
  all()
    .find((n) => n.textContent === '取消获取')
    .dispatch('click');
  assert.equal(p.sent.at(-1).type, 'aiCancel');
  p.receive({ type: 'aiResult', id: first.id, operation: 'models', ok: false, cancelled: true, error: '已取消' });
  assert.equal(button.disabled, false);
  assert.equal(model.value, 'my-model');
  button.dispatch('click');
  const second = p.sent.at(-1);
  p.receive({ type: 'aiResult', id: first.id, operation: 'models', ok: true, models: ['stale'] });
  assert.equal(button.disabled, true);
  p.receive({ type: 'aiResult', id: second.id, operation: 'models', ok: false, error: 'HTTP 404：不支持' });
  assert.equal(model.value, 'my-model');
  assert.equal(model.disabled, false);
  assert.match(all().find((n) => n.className === 'ai-result').textContent, /获取失败.*404/);
});
test('自定义颜色按模式展示，选色和 HEX 输入均保存，非法输入不会提交且可重试', () => {
  const p = page(),
    groups = [
      {
        id: 'stocks',
        title: '自选与图表',
        actions: [],
        fields: [
          {
            key: 'stocks.colorMode',
            label: '自选配色',
            type: 'select',
            value: 'neutral',
            options: ['neutral', 'custom'].map((value) => ({ value, label: value }))
          },
          {
            key: 'stocks.upColor',
            label: '上涨颜色',
            type: 'color',
            value: '#f14c4c',
            visibleWhen: { key: 'stocks.colorMode', value: 'custom' }
          }
        ]
      }
    ];
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const input = all().find((n) => n.id === 'field-stocks.upColor'),
    picker = all().find((n) => n.type === 'color');
  const article = all().find((n) => n.tag === 'article' && descendants(n).includes(input));
  assert.equal(article.hidden, true);
  groups[0].fields[0].value = 'custom';
  p.receive({ type: 'state', groups });
  assert.equal(article.hidden, false);
  picker.value = '#123456';
  picker.dispatch('input');
  assert.equal(input.value, '#123456');
  picker.dispatch('change');
  assert.equal(p.sent.at(-1).value, '#123456');
  assert.equal(input.disabled, true);
  p.receive({ type: 'result', key: 'stocks.upColor', ok: true });
  const count = p.sent.length;
  input.value = '#xyz';
  input.dispatch('change');
  assert.equal(p.sent.length, count);
  assert.equal(input.disabled, false);
  input.value = '#AABBCC';
  input.dispatch('change');
  assert.equal(p.sent.at(-1).value, '#aabbcc');
  assert.equal(picker.value, '#aabbcc');
  p.receive({ type: 'result', key: 'stocks.upColor', ok: false, error: '保存失败' });
  assert.equal(input.disabled, false);
  descendants(article)
    .find((n) => n.textContent === '恢复默认')
    .dispatch('click');
  assert.equal(p.sent.at(-1).type, 'reset');
  p.receive({ type: 'result', key: 'stocks.upColor', ok: true });
  groups[0].fields[0].value = 'neutral';
  p.receive({ type: 'state', groups });
  assert.equal(article.hidden, true);
});

test('状态栏轮播按模式展示分组，分组改名或删除后动态更新选项', () => {
  const p = page();
  const groups = [
    {
      id: 'stocks',
      title: '自选与图表',
      actions: [],
      fields: [
        {
          key: 'stocks.statusBarRotation',
          label: '底部 A 股行情轮播',
          type: 'select',
          value: 'off',
          options: ['off', 'all', 'group'].map((value) => ({ value, label: value }))
        },
        {
          key: 'stocks.statusBarRotationGroup',
          label: '轮播分组',
          type: 'select',
          value: 'ungrouped',
          visibleWhen: { key: 'stocks.statusBarRotation', value: 'group' },
          options: [{ value: 'ungrouped', label: '未分组（2 只）' }]
        }
      ]
    }
  ];
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const mode = all().find((n) => n.id === 'field-stocks.statusBarRotation');
  const group = all().find((n) => n.id === 'field-stocks.statusBarRotationGroup');
  const article = all().find((n) => n.tag === 'article' && descendants(n).includes(group));
  assert.equal(article.hidden, true);
  mode.value = 'group';
  mode.dispatch('change');
  assert.equal(p.sent.at(-1).key, 'stocks.statusBarRotation');
  assert.equal(p.sent.at(-1).value, 'group');
  groups[0].fields[0].value = 'group';
  p.receive({ type: 'result', key: 'stocks.statusBarRotation', ok: true });
  p.receive({ type: 'state', groups });
  assert.equal(article.hidden, false);
  groups[0].fields[1].options = [
    { value: 'watch', label: '观察（1 只）' },
    { value: 'ungrouped', label: '未分组（1 只）' }
  ];
  p.receive({ type: 'state', groups });
  assert.deepEqual(
    group.children.map((o) => o.textContent),
    ['观察（1 只）', '未分组（1 只）']
  );
  group.value = 'watch';
  group.dispatch('change');
  assert.equal(p.sent.at(-1).key, 'stocks.statusBarRotationGroup');
  assert.equal(p.sent.at(-1).value, 'watch');
  p.receive({ type: 'result', key: 'stocks.statusBarRotationGroup', ok: true });
  groups[0].fields[1].value = 'watch';
  groups[0].fields[1].options[0].label = '重点观察（1 只）';
  p.receive({ type: 'state', groups });
  assert.equal(group.value, 'watch');
  assert.equal(group.children[0].textContent, '重点观察（1 只）');
  groups[0].fields[1].options = [
    { value: 'ungrouped', label: '未分组（2 只）' },
    { value: 'watch', label: '分组已删除，请重新选择' }
  ];
  p.receive({ type: 'state', groups });
  assert.equal(group.value, 'watch');
  assert.equal(group.children[1].textContent, '分组已删除，请重新选择');
  group.value = 'ungrouped';
  group.dispatch('change');
  assert.equal(p.sent.at(-1).value, 'ungrouped');
});

test('移除自选总开关后风险提示不再要求开启自选，成交额依赖仍正常提示', () => {
  const p = page();
  const groups = [
    {
      id: 'market',
      title: '市场',
      actions: [],
      fields: [
        { key: 'enabled', label: '显示成交额', type: 'boolean', value: true },
        { key: 'temperature.enabled', label: '温度', type: 'boolean', value: true },
        { key: 'risk.enabled', label: '风险提示', type: 'boolean', value: true }
      ]
    }
  ];
  p.receive({ type: 'state', groups });
  assert.equal(p.nodes.get('dependencies').textContent, '');
  groups[0].fields[0].value = false;
  p.receive({ type: 'state', groups });
  assert.match(p.nodes.get('dependencies').textContent, /显示成交额/);
  assert.doesNotMatch(p.nodes.get('dependencies').textContent, /启用自选行情/);
  groups[0].fields[0].value = true;
  p.receive({ type: 'state', groups });
  assert.equal(p.nodes.get('dependencies').textContent, '');
});

test('港美显示开关和轮播方式按分类显示，隐藏时仍可配置轮播', () => {
  const p = page();
  const visibilityFields = ['hk', 'us'].map((market) => ({
    key: `stocks.${market}StatusBarVisibleUI`,
    label: `显示${market}`,
    type: 'boolean',
    value: false
  }));
  const fields = ['hk', 'us'].flatMap((market) => {
    const mode = `stocks.${market}StatusBarMode`;
    return [
      {
        key: mode,
        label: `${market}模式`,
        type: 'select',
        value: 'fixed',
        options: ['fixed', 'all', 'group'].map((value) => ({ value, label: value }))
      },
      {
        key: `stocks.${market}StatusBarSymbol`,
        label: `${market}固定`,
        type: 'select',
        value: '',
        options: [{ value: '', label: '自动' }],
        visibleWhen: { key: mode, value: 'fixed' }
      },
      {
        key: `stocks.${market}StatusBarGroup`,
        label: `${market}分组`,
        type: 'select',
        value: 'ungrouped',
        options: [{ value: 'ungrouped', label: '未分组' }],
        visibleWhen: { key: mode, value: 'group' }
      },
      {
        key: `stocks.${market}StatusBarIntervalSeconds`,
        label: `${market}间隔`,
        type: 'integer',
        value: 5,
        min: 1,
        max: 300,
        visibleWhen: { key: mode, value: ['all', 'group'] }
      }
    ];
  });
  const groups = [
    { id: 'market', title: '状态栏与市场', actions: [], fields: visibilityFields },
    { id: 'stocks', title: '自选与图表', actions: [], fields }
  ];
  p.receive({ type: 'state', groups });
  const article = (key) => {
    const all = descendants(p.nodes.get('sections'));
    const input = all.find((n) => n.id === `field-stocks.${key}`);
    return all.find((n) => n.tag === 'article' && descendants(n).includes(input));
  };
  const setMode = (market, mode) => {
    fields.find((f) => f.key === `stocks.${market}StatusBarMode`).value = mode;
    p.receive({ type: 'state', groups });
  };
  for (const market of ['hk', 'us']) {
    for (const [mode, symbolVisible, groupVisible, intervalVisible] of [
      ['fixed', true, false, false],
      ['all', false, false, true],
      ['group', false, true, true]
    ]) {
      setMode(market, mode);
      assert.equal(article(`${market}StatusBarSymbol`).hidden, !symbolVisible);
      assert.equal(article(`${market}StatusBarGroup`).hidden, !groupVisible);
      assert.equal(article(`${market}StatusBarIntervalSeconds`).hidden, !intervalVisible);
    }
    setMode(market, 'fixed');
  }
  p.nodes.get('categories').children.find((n) => n.dataset.id === 'market').dispatch('click');
  assert.equal(article('hkStatusBarVisibleUI').hidden, false);
  assert.equal(article('hkStatusBarMode').hidden, true);
  const checkbox = descendants(p.nodes.get('sections')).find((n) => n.id === 'field-stocks.hkStatusBarVisibleUI');
  checkbox.checked = true;
  checkbox.dispatch('change');
  assert.equal(p.sent.at(-1).type, 'save');
  assert.equal(p.sent.at(-1).key, 'stocks.hkStatusBarVisibleUI');
  assert.equal(p.sent.at(-1).value, true);
  p.nodes.get('categories').children.find((n) => n.dataset.id === 'stocks').dispatch('click');
  assert.equal(article('hkStatusBarVisibleUI').hidden, true);
  assert.equal(article('hkStatusBarMode').hidden, false);
});

test('提交轮播分组时分组被删除，保存失败后恢复当前值和最新选项', () => {
  const p = page();
  const groups = [
    {
      id: 'stocks',
      title: '自选与图表',
      actions: [],
      fields: [
        {
          key: 'stocks.statusBarRotation',
          label: '底部 A 股行情轮播',
          type: 'select',
          value: 'group',
          options: [{ value: 'group', label: '轮播指定分组' }]
        },
        {
          key: 'stocks.statusBarRotationGroup',
          label: '轮播分组',
          type: 'select',
          value: 'ungrouped',
          visibleWhen: { key: 'stocks.statusBarRotation', value: 'group' },
          options: [
            { value: 'watch', label: '观察（1 只）' },
            { value: 'ungrouped', label: '未分组（1 只）' }
          ]
        }
      ]
    }
  ];
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const group = all().find((n) => n.id === 'field-stocks.statusBarRotationGroup');
  group.value = 'watch';
  group.dispatch('change');
  assert.equal(group.disabled, true);
  groups[0].fields[1].options = [{ value: 'ungrouped', label: '未分组（2 只）' }];
  p.receive({ type: 'state', groups });
  p.receive({ type: 'result', key: 'stocks.statusBarRotationGroup', ok: false, error: '分组已不存在' });
  assert.equal(group.disabled, false);
  assert.equal(group.value, 'ungrouped');
  assert.deepEqual(
    group.children.map((o) => o.textContent),
    ['未分组（2 只）']
  );
  assert.ok(all().some((n) => n.className === 'error' && n.textContent === '分组已不存在'));
});

test('Key直接在密码框输入，保存后清空草稿并遮挡；旧密钥不会作为表单值返回', () => {
  const p = page(),
    groups = aiModel();
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections')),
    input = all().find((n) => n.id === 'field-ai.apiKey');
  assert.equal(input.type, 'password');
  assert.equal(input.value, '');
  assert.match(input.placeholder, /已保存/);
  input.value = 'new-test-secret';
  input.dispatch('input');
  const toggle = all().find((n) => n.getAttribute('aria-label') === '显示本次输入的 API Key');
  toggle.dispatch('click');
  assert.equal(input.type, 'text');
  all()
    .find((n) => n.textContent === '保存配置')
    .dispatch('click');
  const request = p.sent.at(-1);
  assert.equal(request.type, 'aiConfigure');
  assert.equal(request.key, 'new-test-secret');
  assert.equal(request.operation, 'save');
  assert.equal(input.disabled, true);
  p.receive({ type: 'aiResult', id: request.id, operation: 'save', saved: true, ok: true, note: '配置已保存。' });
  assert.equal(input.value, '');
  assert.equal(input.type, 'password');
  assert.equal(input.disabled, false);
  assert.equal(p.timers.size, 0);
  assert.ok(all().some((n) => /✓ 配置已保存/.test(n.textContent)));
});

test('连接测试原位反馈、禁止重复点击，成功和失败不会被行情刷新覆盖', () => {
  const p = page(),
    groups = aiModel();
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const b = all().find((n) => n.textContent === '测试连接'),
    input = all().find((n) => n.id === 'field-ai.apiKey');
  b.dispatch('click');
  const request = p.sent.at(-1),
    count = p.sent.length;
  assert.equal(b.textContent, '测试中…');
  assert.equal(b.disabled, true);
  assert.equal(input.disabled, true);
  assert.ok(all().some((n) => /正在保存配置.*0 秒/.test(n.textContent)));
  b.dispatch('click');
  assert.equal(p.sent.length, count);
  p.receive({ type: 'aiProgress', id: request.id, note: '等待模型回复' });
  assert.ok(all().some((n) => /等待模型回复/.test(n.textContent)));
  p.receive({
    type: 'aiResult',
    id: request.id,
    ok: true,
    saved: true,
    operation: 'test',
    elapsedMs: 1450,
    note: '连接成功，可以开始分析。'
  });
  p.receive({ type: 'state', groups });
  const result = all().find((n) => n.className === 'ai-result');
  assert.match(result.textContent, /连接成功.*1.4 秒/);
  assert.equal(result.dataset.kind, 'success');
  b.dispatch('click');
  const retry = p.sent.at(-1);
  p.receive({
    type: 'aiResult',
    id: retry.id,
    ok: false,
    saved: true,
    operation: 'test',
    error: 'AI 接口 HTTP 401：Key 无效'
  });
  p.receive({ type: 'state', groups });
  assert.match(result.textContent, /401/);
  assert.equal(result.dataset.kind, 'error');
  assert.equal(b.disabled, false);
  assert.equal(p.timers.size, 0);
  assert.equal(input.value, '');
});

test('测试可取消，过期测试结果不能覆盖新测试，表单草稿不会被自动刷新清除', () => {
  const p = page(),
    groups = aiModel();
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const url = all().find((n) => n.id === 'field-ai.baseUrl'),
    key = all().find((n) => n.id === 'field-ai.apiKey');
  url.value = 'https://new.example/v1';
  url.dispatch('input');
  key.value = 'draft';
  key.dispatch('input');
  p.receive({ type: 'state', groups });
  assert.equal(url.value, 'https://new.example/v1');
  assert.equal(key.value, 'draft');
  assert.doesNotMatch(key.placeholder, /已保存/);
  const b = all().find((n) => n.textContent === '测试连接');
  b.dispatch('click');
  const first = p.sent.at(-1);
  all()
    .find((n) => n.textContent === '取消测试')
    .dispatch('click');
  assert.equal(p.sent.at(-1).type, 'aiCancel');
  p.receive({ type: 'aiResult', id: first.id, ok: false, cancelled: true, error: '测试已取消。' });
  b.dispatch('click');
  p.receive({ type: 'aiResult', id: first.id, ok: true, note: '连接成功' });
  assert.equal(b.disabled, true);
  assert.doesNotMatch(all().find((n) => n.className === 'ai-result').textContent, /连接成功/);
});
test('名单原位添加和移除使用当前分组与代码，错误后可重试', () => {
  const p = page();
  p.receive({ type: 'state', groups: model() });
  const all = () => descendants(p.nodes.get('sections'));
  assert.ok(all().some((n) => n.textContent === '永鼎股份'));
  assert.ok(all().some((n) => n.textContent === 'sh600105'));
  const remove = all().find((n) => n.getAttribute('aria-label') === '移除 永鼎股份 sh600105');
  remove.dispatch('click');
  assert.equal(remove.disabled, true);
  assert.equal(p.sent.at(-1).operation, 'remove');
  assert.equal(p.sent.at(-1).id, 'sh600105');
  p.receive({ type: 'result', key: 'stocks.symbols', ok: false, error: '保存失败' });
  assert.equal(remove.disabled, false);
  const add = all().find((n) => n.textContent === '+ 添加 A 股');
  add.dispatch('click');
  assert.equal(p.sent.at(-1).operation, 'add');
  assert.equal(p.sent.at(-1).key, 'stocks.symbols');
});
test('长名单筛选名称或代码，删除成功只更新列表不丢失筛选词', () => {
  const p = page(),
    groups = model(),
    field = groups[0].fields[0];
  field.items = Array.from({ length: 10 }, (_, i) => ({ id: 'sh60010' + i, name: i === 5 ? '永鼎股份' : '股票' + i }));
  field.value = field.items.map((i) => i.id);
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  const filter = all().find((n) => n.getAttribute('aria-label') === '筛选A 股自选');
  assert.equal(filter.hidden, false);
  filter.value = '永鼎';
  filter.dispatch('input');
  assert.equal(all().filter((n) => n.tag === 'li').length, 1);
  all()
    .find((n) => n.getAttribute('aria-label') === '移除 永鼎股份 sh600105')
    .dispatch('click');
  field.items = field.items.filter((i) => i.id !== 'sh600105');
  field.value = field.items.map((i) => i.id);
  p.receive({ type: 'result', key: field.key, ok: true });
  p.receive({ type: 'state', groups });
  assert.equal(filter.value, '永鼎');
  assert.equal(all().filter((n) => n.tag === 'li').length, 0);
  assert.ok(all().some((n) => n.textContent === '没有匹配的名称或代码'));
});

test('A股分组原位管理、移动失败恢复原分组，折叠和筛选保留', () => {
  const p = page(),
    groups = model(),
    field = groups[0].fields[0];
  field.stockGroups = [
    { id: 'watch', name: '观察', custom: true, symbols: ['sh600105'] },
    { id: 'ungrouped', name: '未分组', custom: false, symbols: [] }
  ];
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  assert.ok(all().some((n) => n.textContent === '观察 (1)'));
  assert.ok(all().some((n) => n.textContent === '未分组 (0)'));
  all()
    .find((n) => n.textContent === '+ 新建分组')
    .dispatch('click');
  assert.equal(p.sent.at(-1).type, 'stockGroup');
  assert.equal(p.sent.at(-1).operation, 'create');
  p.receive({ type: 'result', key: field.key, ok: true });
  all()
    .find((n) => n.getAttribute('aria-label') === '重命名分组：观察')
    .dispatch('click');
  assert.equal(p.sent.at(-1).groupId, 'watch');
  assert.equal(p.sent.at(-1).operation, 'rename');
  p.receive({ type: 'result', key: field.key, ok: true });
  const select = all().find((n) => n.getAttribute('aria-label') === '移动 永鼎股份 到分组');
  select.value = 'ungrouped';
  select.dispatch('change');
  assert.equal(p.sent.at(-1).id, 'sh600105');
  assert.equal(p.sent.at(-1).groupId, 'ungrouped');
  p.receive({ type: 'result', key: field.key, ok: false, error: '保存失败' });
  assert.equal(all().find((n) => n.getAttribute('aria-label') === '移动 永鼎股份 到分组').value, 'watch');
  const details = all().find((n) => n.tag === 'details');
  details.open = false;
  details.dispatch('toggle');
  field.stockGroups[0].name = '重点观察';
  p.receive({ type: 'state', groups });
  assert.equal(all().find((n) => n.tag === 'details').open, false);
  const filter = all().find((n) => n.getAttribute('aria-label') === '筛选A 股自选');
  filter.value = '重点观察';
  filter.dispatch('input');
  assert.ok(all().some((n) => n.textContent === '永鼎股份'));
  assert.equal(all().filter((n) => n.tag === 'details').length, 1);
});

test('港股和美股同名分组按钮与移动控件发送各自市场，不误用 A 股入口', () => {
  const p = page(),
    groups = [
      {
        id: 'stocks',
        title: '自选与图表',
        actions: [],
        fields: ['hk', 'us'].map((market) => ({
          key: `stocks.${market}Symbols`,
          label: market === 'hk' ? '港股自选' : '美股自选',
          help: '',
          type: 'list',
          addLabel: market === 'hk' ? '添加港股' : '添加美股',
          items: [{ id: market === 'hk' ? 'hk00700' : 'usAAPL', name: market === 'hk' ? '腾讯控股' : '苹果' }],
          value: [market === 'hk' ? 'hk00700' : 'usAAPL'],
          stockGroups: [
            { id: 'watch', name: '观察', custom: true, symbols: [] },
            { id: 'ungrouped', name: '未分组', custom: false, symbols: [market === 'hk' ? 'hk00700' : 'usAAPL'] }
          ]
        }))
      }
    ];
  p.receive({ type: 'state', groups });
  const all = () => descendants(p.nodes.get('sections'));
  for (const [market, label, name] of [
    ['hk', '港股', '腾讯控股'],
    ['us', '美股', '苹果']
  ]) {
    all()
      .find((n) => n.getAttribute('aria-label') === `添加${label}：观察`)
      .dispatch('click');
    assert.equal(p.sent.at(-1).key, `stocks.${market}Symbols`);
    assert.equal(p.sent.at(-1).operation, 'add');
    assert.equal(p.sent.at(-1).groupId, 'watch');
    p.receive({ type: 'result', key: `stocks.${market}Symbols`, ok: true });
    const select = all().find((n) => n.getAttribute('aria-label') === `移动 ${name} 到分组`);
    select.value = 'watch';
    select.dispatch('change');
    assert.equal(p.sent.at(-1).key, `stocks.${market}Symbols`);
    assert.equal(p.sent.at(-1).operation, 'move');
    p.receive({ type: 'result', key: `stocks.${market}Symbols`, ok: true });
  }
});
