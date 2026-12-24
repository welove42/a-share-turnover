import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { conditionNames, type Condition } from '../../shared/price-alerts';
import { escape } from '../temperature/view';

function row(key: Condition) {
  const up = key === 'upper' || key === 'rise';
  const price = key === 'upper' || key === 'lower';
  const placeholder = price ? '输入目标价' : up ? '输入涨幅' : '输入跌幅';
  return `<div class="row ${up ? 'up' : 'down'}" id="row-${key}">
    <label for="${key}">
      <svg class="direction" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 14l5-5 3 3 6-7m-5 0h5v5"/></svg>
      <span id="label-${key}">${conditionNames[key]}</span>
    </label>
    <div class="input">
      <input id="${key}" inputmode="decimal" enterkeyhint="done" autocomplete="off" spellcheck="false" maxlength="26"
        aria-describedby="unit-${key} hint-${key}" placeholder="${placeholder}">
      <span id="unit-${key}">${price ? '元' : '%'}</span>
      <button class="erase" id="erase-${key}" type="button" aria-label="清除${conditionNames[key]}条件" title="清除这一项" hidden>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15"/></svg>
      </button>
    </div>
    <div class="presets" id="presets-${key}"></div>
    <p class="hint" id="hint-${key}" hidden></p>
  </div>`;
}
export function priceAlertHtml(view: vscode.Webview, root: vscode.Uri, token: string) {
  const url = (...parts: string[]) => escape(view.asWebviewUri(vscode.Uri.joinPath(root, ...parts)));
  const nonce = randomBytes(18).toString('base64');
  return `<!doctype html>
  <html lang="zh-CN">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escape(view.cspSource)}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
      <link rel="stylesheet" href="${url('media', 'price-alert.css')}">
      <title>价格提醒</title>
    </head>
    <body data-token="${escape(token)}">
      <main>
        <header><h1><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 8H4c0-2 2-3 2-8ZM10 20q2 2 4 0M12 2v1"/></svg>价格提醒</h1>
          <span id="status" role="status">读取中…</span>
        </header>
        <section class="quote" aria-label="已有行情">
          <div><div class="stock"><strong id="name"></strong><span id="market"></span></div><div class="meta" id="code"></div></div>
          <div class="value"><div class="price"><strong id="last">—</strong><span id="change"></span></div>
          <div class="meta" id="date"></div></div>
        </section>
        <div class="banner" id="banner" hidden><span id="reason"></span><button type="button" class="link" id="fix" hidden></button></div>
        <form id="form" novalidate>
          <p class="explain">只填需要的条件，满足任意一项就提醒。每项每个交易日最多提醒一次。</p>
          <fieldset id="fields" disabled>
            <legend class="sr">价格与涨跌幅提醒</legend>
            <section class="group" aria-labelledby="price-title">
              <div class="group-head"><h2 id="price-title">目标价</h2><span id="base"></span></div>
              ${row('upper')}${row('lower')}
            </section>
            <section class="group" aria-labelledby="percent-title">
              <div class="group-head"><h2 id="percent-title">日涨跌幅</h2><span>每天按昨收计算，跌幅填正数</span></div>
              ${row('rise')}${row('fall')}
            </section>
          </fieldset>
          <p class="footnote" id="note"></p>
          <footer>
            <p id="summary" hidden></p>
            <p id="error" role="alert" hidden></p>
            <div class="actions">
              <button type="button" id="clear" class="link" hidden>清除本股提醒</button>
              <span id="feedback" aria-live="polite"></span>
              <button id="cancel" type="button">取消</button>
              <button id="save" type="submit" disabled>保存提醒</button>
            </div>
          </footer>
        </form>
      </main>
      <dialog id="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-note">
        <h2 id="confirm-title">清除这只股票的价格提醒？</h2>
        <p id="confirm-note"></p>
        <div class="actions"><button id="keep" autofocus>保留提醒</button><button id="remove">确认清除</button></div>
      </dialog>
      <script nonce="${nonce}" src="${url('dist', 'webviews', 'price-alert.js')}"></script>
    </body>
  </html>`;
}
