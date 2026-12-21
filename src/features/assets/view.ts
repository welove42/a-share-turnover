import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { escape } from '../temperature/view';

export function ledgerHtml(webview: vscode.Webview, root: vscode.Uri, token: string) {
  const url = (...parts: string[]) => escape(webview.asWebviewUri(vscode.Uri.joinPath(root, ...parts)));
  const nonce = randomBytes(18).toString('base64');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escape(webview.cspSource)}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${url('media', 'asset-ledger.css')}"><title>资产账本</title></head>
<body data-token="${token}">
<main>
<header><div class="title"><h1>资产账本</h1><span class="local">本机</span><select id="currency" aria-label="报价币种" hidden></select></div>
<div class="actions">
<button id="refresh" title="重新核对持仓，读取已有行情" aria-label="刷新账本"><svg viewBox="0 0 24 24"><path d="M20 5v6h-6M20 11a8 8 0 1 0-.8 4"/></svg></button>
<button id="import">导入</button><button id="export">导出</button>
<button id="add" class="primary"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>记一笔</button>
</div></header>
<p id="warning" role="alert" hidden></p>
<div class="overview">
<section class="account">
<div class="heroes"><div><span id="mv-label">持仓市值</span><strong id="mv">—</strong></div><div><span>总盈亏</span><strong id="total">—</strong></div></div>
<div id="metrics"></div>
</section>
<section class="allocation"><div class="section-title"><h2>持仓分布</h2><small>按市值</small></div>
<div class="distribution"><div class="ring"><svg id="donut" viewBox="0 0 120 120" role="img" aria-label="各持仓市值占比"></svg><div><b id="count">0</b>项持仓</div></div>
<div id="legend"></div></div></section>
</div>
<div class="caption" id="coverage"></div>
<section class="details">
<div class="bar"><nav aria-label="账本视图"><button id="positions" class="tab" aria-pressed="true">持仓明细</button><button id="history" class="tab" aria-pressed="false">交易流水</button></nav>
<div class="filters"><select id="filter" aria-label="筛选资产类型"><option value="">全部资产</option><option value="stock">A 股</option><option value="fund">基金</option></select>
<input type="search" id="search" placeholder="搜索名称或代码" aria-label="搜索名称或代码"></div></div>
<div id="grid"><table><thead id="head"></thead><tbody id="rows"></tbody></table></div>
<div id="empty" hidden><h2></h2><p></p><button id="first" class="primary">记一笔</button></div>
<footer><span id="result"></span><div class="actions" id="pager"><button id="prev">上一页</button><span id="page"></span><button id="next">下一页</button></div></footer>
</section>
<p class="caption">股票按已有行情、基金按已公布净值计算。总盈亏包含分红，交易费用已计入成本或收益。持仓调整只校正数量与成本。</p>
</main>
<div role="status" id="notice" hidden></div>
<dialog id="dialog" aria-labelledby="form-title"><form id="form">
<div class="section-title"><h2 id="form-title">记一笔</h2><button type="button" id="close" aria-label="关闭"><svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5 5 19"/></svg></button></div>
<label>资产<select id="asset" required></select></label>
<div class="pair"><label>交易类型<select id="type"><option value="buy">买入</option><option value="sell">卖出</option><option value="dividend">分红</option><option value="fee">费用</option><option id="adjust-option" value="adjust" hidden>持仓调整</option></select></label>
<label>交易日期<input type="date" required id="date"></label></div>
<div class="pair"><label id="quantity-wrap">数量 / 份额<input id="quantity" type="number" min="0" step="any" required></label>
<label id="price-wrap">成交单价<input id="price" type="number" min="0" step="any" required></label>
<label id="amount-wrap"><span id="amount-label">金额</span><input id="amount" type="number" step="any" min="0" required></label></div>
<label id="fee-wrap">交易费用（选填）<input id="fee" type="number" step="any" min="0" placeholder="0"></label>
<label>备注（选填）<input id="note" maxlength="500" placeholder="例如交易原因"></label>
<p id="form-error" role="alert" hidden></p>
<div class="actions end"><button type="button" id="cancel">取消</button><button type="submit" class="primary" id="save">保存交易</button></div>
</form></dialog>
<script nonce="${nonce}" src="${url('dist', 'webviews', 'asset-ledger.js')}"></script></body></html>`;
}
