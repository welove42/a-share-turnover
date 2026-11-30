'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  https = require('node:https');
const { EventEmitter } = require('node:events');
const { requestBuffer } = require('../dist/core/network/http.js');
test('HTTP错误携带真实状态码，消费拒绝响应，不把WAF HTML当行情解析', async () => {
  const original = https.get;
  let resumed = false;
  https.get = (url, options, callback) => {
    const request = new EventEmitter(),
      response = new EventEmitter();
    response.statusCode = 501;
    response.resume = () => {
      resumed = true;
    };
    queueMicrotask(() => callback(response));
    return request;
  };
  try {
    await assert.rejects(
      requestBuffer('https://web.ifzq.gtimg.cn/test'),
      (error) => error.statusCode === 501 && error.message === '数据接口 HTTP 501'
    );
    assert.equal(resumed, true);
  } finally {
    https.get = original;
  }
});

test('只读表单才用 POST，按 UTF-8 表单编码，复用信号和响应大小上限', async (t) => {
  const signal = new AbortController().signal;
  const form = new URLSearchParams({ query: '银行 + 保险' });
  let oversized = false;
  const post = t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(options.method, 'POST');
    assert.equal(options.signal, signal);
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8');
    const req = new EventEmitter();
    req.destroy = (error) => req.emit('error', error);
    req.end = (body) => {
      assert.equal(body, form.toString());
      assert.equal(options.headers['Content-Length'], Buffer.byteLength(body));
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        callback(res);
        res.emit('data', oversized ? Buffer.alloc(2 * 1024 * 1024 + 1) : Buffer.from('ok'));
        res.emit('end');
      });
    };
    return req;
  });
  assert.equal((await requestBuffer('https://example.org/list', signal, {}, form)).toString(), 'ok');
  oversized = true;
  await assert.rejects(requestBuffer('https://example.org/list', signal, {}, form), /超过大小限制/);
  assert.equal(post.mock.callCount(), 2);
});
