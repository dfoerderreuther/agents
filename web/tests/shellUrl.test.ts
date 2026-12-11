import assert from "node:assert/strict";
import { test } from "node:test";
import { shellUrl, startWithShellUrl } from "../src/lib/shellUrl.ts";

test("manual start reserves a tab during the click and navigates after success", async () => {
  const events: string[] = [];
  const tab = {
    opener: {} as unknown,
    closed: false,
    location: { replace: (url: string) => { events.push(url); } },
    close: () => { events.push("close"); },
  };
  let started!: () => void;
  const request = new Promise<void>((resolve) => { started = resolve; });
  const result = startWithShellUrl(
    { kind: "shell", open_url: "http://localhost:3000" },
    () => { events.push("start"); return request; },
    () => { events.push("open"); return tab; },
  );
  assert.deepEqual(events, ["open", "start"]);
  assert.equal(tab.opener, null);
  started();
  assert.equal(await result, undefined);
  assert.deepEqual(events, ["open", "start", "http://localhost:3000/"]);
});

test("a failed start closes the reserved tab without visiting the URL", async () => {
  const events: string[] = [];
  const tab = {
    opener: null,
    closed: false,
    location: { replace: () => { events.push("navigate"); } },
    close: () => { events.push("close"); },
  };
  await assert.rejects(startWithShellUrl(
    { kind: "shell", open_url: "https://example.test" },
    async () => { throw new Error("Cannot start shell"); },
    () => tab,
  ), /Cannot start shell/);
  assert.deepEqual(events, ["close"]);
});

test("blocked popups still start the shell and return a fallback link", async () => {
  let started = false;
  const fallback = await startWithShellUrl(
    { kind: "shell", open_url: "http://127.0.0.1:8080/app" },
    async () => { started = true; },
    () => null,
  );
  assert.equal(started, true);
  assert.equal(fallback, "http://127.0.0.1:8080/app");
});

test("unconfigured shells, other node types and unsafe URLs never open tabs", async () => {
  for (const node of [
    { kind: "shell" },
    { kind: "shell", open_url: " " },
    { kind: "agent", open_url: "https://example.test" },
    { kind: "shell", open_url: "javascript:alert(1)" },
    { kind: "shell", open_url: "file:///tmp/test" },
    { kind: "shell", open_url: "/relative" },
  ]) {
    let started = false;
    assert.equal(shellUrl(node), undefined);
    await startWithShellUrl(node, async () => { started = true; }, () => {
      assert.fail("Should not open a tab");
    });
    assert.equal(started, true);
  }
});
