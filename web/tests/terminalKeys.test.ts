import assert from "node:assert/strict";
import { test } from "node:test";
import { handleTerminalKey } from "../src/lib/terminalKeys.ts";

function key(overrides: Partial<KeyboardEvent> = {}) {
  let prevented = false;
  const event = {
    type: "keydown", key: "Enter", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false,
    isComposing: false, preventDefault() { prevented = true; }, ...overrides,
  } as KeyboardEvent;
  return { event, prevented: () => prevented };
}

test("Shift+Enter sends one newline shortcut and suppresses xterm's submit", () => {
  const sent: string[] = [];
  for (const type of ["keydown", "keypress", "keyup"]) {
    const { event, prevented } = key({ type });
    assert.equal(handleTerminalKey(event, (data) => sent.push(data), true), false);
    assert.equal(prevented(), true);
  }
  assert.deepEqual(sent, ["\n"]);
});

test("ordinary Enter, other modifiers and composition retain native handling", () => {
  for (const overrides of [
    { shiftKey: false }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
    { isComposing: true }, { key: "a" },
  ]) {
    const { event, prevented } = key(overrides);
    assert.equal(handleTerminalKey(event, () => assert.fail("unexpected input"), true), true);
    assert.equal(prevented(), false);
  }
});

test("shell terminals retain native Shift+Enter handling", () => {
  const { event, prevented } = key();
  assert.equal(handleTerminalKey(event, () => assert.fail("unexpected input"), false), true);
  assert.equal(prevented(), false);
});
