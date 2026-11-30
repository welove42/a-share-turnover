interface CommentItem {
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

  const lanes = [localLane, webLane];
  let comments: CommentItem[] = [],
    commentIndex = 0,
    webChart = usingWebChart();
  const play = () => {
    for (const lane of lanes) {
      lane.hidden = true;
      lane.replaceChildren();
    }
    const item = comments[commentIndex];
    if (!item || document.hidden) return;
    const lane = webChart ? webLane : localLane;
    const pill = document.createElement('span');
    pill.className = 'comment-item';
    pill.textContent = [item.source, item.text].filter(Boolean).join(' · ');
    pill.addEventListener(
      'animationend',
      () => {
        if (pill.parentElement !== lane) return;
        commentIndex++;
        play();
      },
      { once: true }
    );
    lane.append(pill);
    lane.hidden = false;
  };
  const show = (message) => {
    const { supported, enabled, status } = message;
    controls.hidden = !supported;
    toggle.setAttribute('aria-checked', String(enabled === true));
    toggle.disabled = !supported;
    comments = supported && enabled && Array.isArray(message.items)
      ? message.items.filter((item) => typeof item?.text === 'string')
      : [];
    commentIndex = 0;
    const rows = comments.map((item) => {
      const li = document.createElement('li');
      li.textContent = item.text;
      const byline = document.createElement('span');
      byline.className = 'comment-byline';
      byline.textContent = [item.author, item.time, item.source].filter(Boolean).join(' · ');
      li.append(byline);
      return li;
    });
    list.replaceChildren(...rows);
    details.hidden = !rows.length;
    if (!rows.length) details.open = false;
    summary.textContent = `查看 ${rows.length} 条股评`;
    let hint = '';
    if (supported && enabled) {
      if (status === 'error') hint = rows.length ? '更新失败，显示上次股评' : '暂时无法获取股评';
      else if (status === 'loading') hint = '正在获取股评…';
      else if (status === 'ready' && !rows.length) hint = '暂无符合条件的纯文字短评';
    }
    statusLine.textContent = hint;
    play();
  };
  toggle.addEventListener('click', () => {
    if (toggle.disabled) return;
    const enabled = toggle.getAttribute('aria-checked') !== 'true';
    if (!enabled) show({ supported: true, enabled, status: 'idle', items: [] });
    toggle.disabled = true;
    setEnabled(enabled);
  });
  document.addEventListener('visibilitychange', play);
  window.addEventListener('message', ({ data }) => {
    if (!data || data.token !== token) return;
    if (data.type === 'comments' && data.symbol === symbol) show(data);
    if (data.type === 'select-mode' && webChart !== usingWebChart()) {
      webChart = usingWebChart();
      play();
    }
  });
  return true;
}
