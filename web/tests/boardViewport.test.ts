import assert from "node:assert/strict";
import { test } from "node:test";
import { readBoardViewport, saveBoardViewport } from "../src/lib/boardViewport.ts";

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

test("returning to each project restores its own pan and zoom across board mounts", () => {
  const local = storage();
  const first = { x: 120, y: -80, zoom: 0.75 };
  const second = { x: -300, y: 200, zoom: 1.3 };
  saveBoardViewport("project:first", first, local);
  saveBoardViewport("project:second", second, local);
  saveBoardViewport("all", { x: 0, y: 0, zoom: 1 }, local);
  assert.deepEqual(readBoardViewport("project:first", local), first);
  assert.deepEqual(readBoardViewport("project:second", local), second);
  assert.deepEqual(readBoardViewport("all", local), { x: 0, y: 0, zoom: 1 });
  assert.equal(readBoardViewport("project:new", local), undefined);
});

test("missing or invalid saved views allow the board to fit its nodes", () => {
  const local = storage();
  saveBoardViewport("project:test", { x: 0, y: 0, zoom: 1 }, local);
  const key = [...local.values.keys()][0];
  for (const raw of ["{", "null", "[]", "{}", '{"x":"2","y":0,"zoom":1}',
    '{"x":0,"y":0,"zoom":0}', '{"x":0,"y":0,"zoom":2}', '{"x":1e999,"y":0,"zoom":1}']) {
    local.values.set(key, raw);
    assert.equal(readBoardViewport("project:test", local), undefined);
  }
});

test("blocked browser storage does not prevent board navigation", () => {
  const blocked = {
    getItem: () => { throw new Error("Blocked"); },
    setItem: () => { throw new Error("Blocked"); },
  };
  assert.equal(readBoardViewport("project:test", blocked), undefined);
  assert.doesNotThrow(() => saveBoardViewport("project:test", { x: 0, y: 0, zoom: 1 }, blocked));
});
