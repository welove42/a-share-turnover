import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { escape } from '../temperature/view';
export function boardHtml(webview: any, context: any, token: string) {
  const asset = (name: string) =>
    escape(
      webview.asWebviewUri(
        vscode.Uri.joinPath(
          context.extensionUri,
          ...(name.endsWith('.js') ? ['dist', 'webviews', name] : ['media', name])
        )
      )
    );
  const nonce = randomBytes(18).toString('base64');
  const pagination = `<div class="pagination" role="navigation" aria-label="板块列表分页"><button type="button" data-page="previous" aria-label="上一页" disabled>上一页</button><span data-page-info aria-live="polite">0 / 0 页</span><button type="button" data-page="next" aria-label="下一页" disabled>下一页</button></div>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escape(webview.cspSource)} 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'"><link rel="stylesheet" href="${asset('sector-board.css')}"><link rel="stylesheet" href="${asset('discussion.css')}"><title>板块行情</title></head>
  <body data-token="${token}"><main><header><div><h1>板块行情</h1><p id="board-intro">点选列表或云图中的板块，查看行情和讨论。</p></div><button id="refresh" title="刷新板块数据">刷新</button></header>
  <nav aria-label="板块选择"><div class="tabs" id="categories"><button data-category="industry">行业板块</button><button data-category="concept">概念板块</button></div><div class="tabs" id="directions"><button data-direction="gainers">涨幅排行</button><button data-direction="losers">跌幅排行</button></div><div class="tabs" id="views"><button data-view="table">列表</button><button data-view="heatmap">热点云图</button><button type="button" data-view="attribution">大盘归因</button></div></nav>
  <p id="status" role="status">正在获取板块数据…</p><p id="source-note" class="note"></p><div id="summary" class="summary"></div>
  <section id="table-view"><div class="toolbar"><input id="search" placeholder="搜索全部板块名称或代码" maxlength="40" aria-label="搜索全部板块"><div class="page-tools"><span id="count"></span>${pagination}</div></div><div class="table-wrap"><table><thead><tr><th>排名</th><th>板块</th><th><button data-sort="percent">涨跌幅 ↕</button></th><th><button data-sort="amount">成交额 ↕</button></th><th><button data-sort="volume">成交量 ↕</button></th><th>换手率</th><th>上涨/下跌</th><th>领涨股</th></tr></thead><tbody id="rows"></tbody></table></div><div class="pagination-bottom">${pagination}</div></section>
  <section id="heatmap-view" hidden><div class="toolbar"><div class="map-controls"><span>显示依据</span><div class="tabs" aria-label="云图显示依据"><button type="button" data-map-sort="amount">成交额</button><button type="button" data-map-sort="gainers">涨幅</button><button type="button" data-map-sort="losers">跌幅</button></div></div><span id="coverage"></span></div><p id="map-hint" class="map-hint">面积代表板块成交额，颜色代表涨跌幅；点击方块可查看详情。</p><div class="heatmap-scroll"><div id="heatmap" class="heatmap" aria-label="板块热点云图"></div></div><p id="map-note" class="note">红涨绿跌，颜色越鲜明涨跌幅越大；缺少成交额的板块不绘制。窗口较窄时可左右滚动。</p></section>
  <section id="attribution-view" class="attribution" aria-label="大盘归因" hidden>
    <div class="attribution-tools">
      <label>归因指数 <select id="attribution-index"><option value="sh000001">上证指数</option><option value="sh000300">沪深300</option><option value="sz399001">深证成指</option><option value="sz399006">创业板指</option></select></label>
      <div class="tabs" role="group" aria-label="归因时段"><button type="button" data-period="day">当日</button><button type="button" data-period="5m" disabled>近5分钟</button><button type="button" data-period="30m" disabled>近30分钟</button></div>
      <button type="button" id="attribution-ai" disabled>AI 解读</button>
    </div>
    <p id="attribution-period-note" class="note"></p>
    <p id="attribution-status" role="status"></p>
    <div id="attribution-result" hidden>
      <section class="attribution-overview" aria-label="指数变动与样本覆盖">
        <div class="attribution-head"><div><h2 id="attribution-name"></h2><p id="attribution-time"></p></div><div class="attribution-move"><strong id="attribution-points"></strong><span id="attribution-percent"></span></div></div>
        <dl class="attribution-metrics">
          <div><dt>指数点位</dt><dd id="attribution-price"></dd></div><div><dt>权重日期</dt><dd id="attribution-weight"></dd></div>
          <div><dt>参考权重覆盖</dt><dd id="attribution-coverage"></dd></div><div><dt>已归因</dt><dd id="attribution-calculated"></dd></div><div><dt>未解释差额</dt><dd id="attribution-residual"></dd></div>
        </dl>
        <p id="attribution-source" class="note"></p><p id="attribution-note" class="note"></p>
      </section>
      <div class="attribution-breakdown"><h3>板块贡献</h3><div class="tabs" role="group" aria-label="贡献分组"><button type="button" data-attribution-group="industry">行业</button><button type="button" data-attribution-group="concept">概念</button></div></div>
      <p id="attribution-group-note" class="note"></p>
      <div id="attribution-columns" class="attribution-columns"><section><h4>推动指数</h4><div id="attribution-positive"></div></section><section><h4>拖累指数</h4><div id="attribution-negative"></div></section></div>
    </div>
  </section>
  <aside id="detail" aria-label="选中板块详情" hidden>
    <div class="discussion-heading"><strong id="detail-name"></strong><button type="button" id="discussion-close">收起详情</button></div>
    <div id="detail-quote"></div>
    <div class="discussion-panel">
      <div class="discussion-toolbar">
        <button type="button" id="discussion-toggle" class="discussion-switch" role="switch" aria-checked="false" disabled>板块弹幕<span class="discussion-track" aria-hidden="true"></span></button>
      </div>
      <details id="discussion-details" class="discussion-drawer" hidden><summary id="discussion-summary" aria-controls="discussion-list">查看讨论</summary><ul id="discussion-list" class="discussion-feed" aria-label="最近板块讨论" tabindex="0"></ul></details>
      <div id="discussion-status" class="discussion-status" role="status"></div>
    </div>
    <div id="discussion-lane" class="danmaku-stage" aria-hidden="true" hidden></div>
  </aside><p id="board-footnote" class="note">板块分类、行情及时间以数据源为准，可能延迟；板块之间可能包含相同成分股，成交额不宜直接相加。</p></main><script nonce="${nonce}" src="${asset('sector-board.js')}"></script></body></html>`;
}
