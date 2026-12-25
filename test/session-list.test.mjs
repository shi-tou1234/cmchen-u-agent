import test from "node:test";
import assert from "node:assert/strict";
import { indexSessions, selectedCount, toggleVisible, visibleSessions } from "../public/js/session-list.js";

test("忽略子会话，按标题或编号查找，运行中和当前发送中的会话优先", () => {
  const rows = indexSessions([
    { id: "alpha", title: "阅读", mtime: 5 },
    { id: "B", title: "Web", mtime: 4 },
    { id: "c", title: "Web", mtime: 2 },
    { id: "sub-1", title: "Web", mtime: 9 },
  ]);
  const query = q => visibleSessions(rows, q, new Set(["c"]), "B").map(s => s.id);
  assert.deepEqual(query(""), ["B", "c", "alpha"]);
  assert.deepEqual(query(" web "), ["B", "c"]);
  assert.deepEqual(query("ALPHA"), ["alpha"]);
  assert.deepEqual(rows.map(s => s.id), ["alpha", "B", "c"]);
});

test("隐藏选项不能冒充当前筛选全选，取消只影响本次筛选的会话", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  const selected = new Set(["a", "other"]);
  assert.equal(selectedCount(rows, selected), 1);
  toggleVisible(rows, selected);
  assert.equal(selectedCount(rows, selected), 2);
  toggleVisible(rows, selected);
  toggleVisible([], selected);
  assert.deepEqual([...selected], ["other"]);
});

test("超过 50 条仍可全部勾选，时间相同时按编号稳定排序", () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: "s" + (500 - i), mtime: 1 }));
  const visible = visibleSessions(indexSessions(rows), "", new Set(), null);
  assert.deepEqual(visible.slice(0, 3).map(s => s.id), ["s1", "s10", "s100"]);
  const selected = new Set();
  toggleVisible(visible, selected);
  assert.equal(selected.size, 500);
});
