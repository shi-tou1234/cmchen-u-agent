// 每次收到新清单只做一次小写转换，输入关键字时复用。保留全部可见项用于批量操作。
export function indexSessions(sessions) {
  return sessions.filter(s => !s.id.startsWith("sub-"))
    .map(s => ({ ...s, searchText: ((s.title || "") + "\n" + s.id).toLowerCase() }));
}

export function visibleSessions(sessions, query, running, active) {
  const q = query.trim().toLowerCase();
  const rows = sessions.filter(s => !q || s.searchText.includes(q));
  const busy = s => Number(running.has(s.id) || s.id === active);
  return rows.sort((a, b) => busy(b) - busy(a) || b.mtime - a.mtime ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function selectedCount(rows, selection) {
  let count = 0;
  for (const row of rows) if (selection.has(row.id)) count++;
  return count;
}

export function toggleVisible(rows, selection) {
  const clear = selectedCount(rows, selection) === rows.length;
  for (const { id } of rows) {
    if (clear) selection.delete(id);
    else selection.add(id);
  }
}
