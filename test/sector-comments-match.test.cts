const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSinaCommentBoard } = require('../dist/features/sectors/comment-board-match');

test('新浪概念和行业只匹配唯一、同类、同名的东财板块', async () => {
  const name = '人工智能';
  const signal = new AbortController().signal;
  const row = {
    Name: name,
    Code: 'BK0800',
    Classify: 'BK',
    MktNum: '90',
    TypeUS: '3',
    JYS: '3',
    QuoteID: '90.BK0800'
  };
  const lookup = (code, matches) =>
    resolveSinaCommentBoard(code, name, signal, async (url, forwardedSignal) => {
      assert.equal(new URL(url).searchParams.get('input'), name);
      assert.equal(forwardedSignal, signal);
      return { QuotationCodeTable: { Status: 0, Data: matches } };
    });
  assert.equal(await lookup('gn_rgzn', [row, row, { ...row, Name: name + 'ETF' }]), row.Code);
  assert.equal(await lookup('new_rgzn', [row]), undefined);
  assert.equal(await lookup('gn_rgzn', [row, { ...row, Code: 'BK9999', QuoteID: '90.BK9999' }]), undefined);
  assert.equal(
    await lookup('gn_rgzn', [
      { ...row, Classify: 'A' },
      { ...row, QuoteID: '1.BK0800' }
    ]),
    undefined
  );
  assert.equal(await lookup('gn_rgzn', []), undefined);
  await assert.rejects(
    resolveSinaCommentBoard('gn_rgzn', name, signal, async () => ({})),
    /暂不可用/
  );
});
