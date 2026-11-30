interface DiscussionPost {
  text: string;
  source: string;
  author: string;
  time: string;
}

/** 输入时间来自行情服务，统一为北京时间，与用户操作系统所在时区无关。 */
export function discussionRows(items: DiscussionPost[]) {
  const beijing = Date.now() + 8 * 3600_000;
  const today = new Date(beijing).toISOString().slice(0, 10);
  const yesterday = new Date(beijing - 86400_000).toISOString().slice(0, 10);
  return items.map(({ text, source, author, time }) => {
    const row = document.createElement('li');
    row.className = 'discussion-post';
    const body = document.createElement('p');
    body.className = 'discussion-text';
    body.textContent = text;
    const byline = document.createElement('div');
    byline.className = 'discussion-byline';
    if (source) {
      const label = document.createElement('span');
      label.className = 'discussion-source';
      label.dataset.source = source;
      label.textContent = source;
      byline.append(label);
    }
    if (author) {
      const name = document.createElement('span');
      name.textContent = author;
      byline.append(name);
    }
    if (time) {
      const published = document.createElement('time');
      const stamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::\d{2})?$/.exec(time);
      if (stamp) {
        const [, date, clock] = stamp;
        let day = date.slice(0, 4) === today.slice(0, 4) ? date.slice(5) : date;
        if (date === today) day = '今天';
        if (date === yesterday) day = '昨天';
        published.textContent = day + ' ' + clock;
        published.setAttribute('datetime', time.replace(' ', 'T') + '+08:00');
        published.title = time + '（北京时间）';
      } else {
        published.textContent = time;
      }
      byline.append(published);
    }
    row.append(body, byline);
    return row;
  });
}
