import { discussionRows } from '../shared/discussion';
import { DanmakuPlayer } from '../shared/danmaku';

interface CommentItem {
  id?: string;
  text: string;
  source: string;
  author: string;
  time: string;
}

export function attachChartComments(
  token: string | undefined,
  symbol: string | undefined,
  usingWebChart: () => boolean,
  setEnabled: (enabled: boolean) => void
): boolean {
  const controls = document.getElementById('comment-controls'),
    toggle = document.getElementById('comment-toggle') as HTMLButtonElement | null,
    details = document.getElementById('comment-details') as HTMLDetailsElement | null,
    summary = document.getElementById('comment-summary'),
    list = document.getElementById('comment-list'),
    statusLine = document.getElementById('comment-status'),
    localLane = document.getElementById('local-comments'),
    webLane = document.getElementById('web-comments');
  // A retained page can have the previous version's markup during an extension update.
  if (!controls || !toggle || !details || !summary || !list || !statusLine || !localLane || !webLane) return false;

  const player = new DanmakuPlayer(usingWebChart() ? webLane : localLane);
  const show = (message) => {
    const { supported, enabled, status } = message;
    controls.hidden = !supported;
    toggle.setAttribute('aria-checked', String(enabled === true));
    toggle.disabled = !supported;
    const comments: CommentItem[] = supported && enabled && Array.isArray(message.items)
      ? message.items.filter((item) => typeof item?.text === 'string')
      : [];
    const rows = discussionRows(comments);
    list.replaceChildren(...rows);
    details.hidden = !rows.length;
    if (!rows.length) details.open = false;
    summary.textContent = `讨论 ${rows.length} 条`;
    let hint = '';
    if (supported && enabled) {
      if (status === 'error') hint = rows.length ? '更新失败，显示上次股评' : '暂时无法获取股评';
      else if (status === 'loading') hint = rows.length ? '正在获取其他来源…' : '正在获取股评…';
      else if (Array.isArray(message.unavailable) && message.unavailable.length) {
        const failed = message.unavailable.join('、') + '暂不可用';
        hint = rows.length ? failed : '已返回的来源暂无纯文字短评，' + failed;
      }
      else if (status === 'ready' && !rows.length) hint = '暂无符合条件的纯文字短评';
    }
    statusLine.textContent = hint;
    if (supported && enabled) player.setItems(comments);
    else player.reset();
  };
  toggle.addEventListener('click', () => {
    if (toggle.disabled) return;
    const enabled = toggle.getAttribute('aria-checked') !== 'true';
    if (!enabled) show({ supported: true, enabled, status: 'idle', items: [] });
    toggle.disabled = true;
    setEnabled(enabled);
  });
  window.addEventListener('message', ({ data }) => {
    if (!data || data.token !== token) return;
    if (data.type === 'comments' && data.symbol === symbol) show(data);
    if (data.type === 'select-mode') player.setContainer(usingWebChart() ? webLane : localLane);
  });
  return true;
}
