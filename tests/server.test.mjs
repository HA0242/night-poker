import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("轻量服务器可创建并加入房间", async (context) => {
  const dataDir = await mkdtemp(join(tmpdir(), "night-poker-"));
  const port = 13210;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: "ignore",
  });
  context.after(async () => {
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
  });

  let healthy = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      healthy = response.ok;
      if (healthy) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(healthy, true);

  const createdResponse = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "甲" }),
  });
  const created = await createdResponse.json();
  assert.equal(createdResponse.status, 201);
  assert.equal(created.code.length, 8);

  const joinedResponse = await fetch(`http://127.0.0.1:${port}/api/rooms/${created.code}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "join", name: "乙" }),
  });
  const joined = await joinedResponse.json();
  assert.equal(joinedResponse.status, 200);
  assert.equal(joined.game.phase, "preflop");
  assert.equal(joined.game.players.length, 2);
  assert.equal(joined.game.pot, 15);

  const callResponse = await fetch(`http://127.0.0.1:${port}/api/rooms/${created.code}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "action", token: created.token, action: "call" }),
  });
  assert.equal(callResponse.status, 200);

  const foldResponse = await fetch(`http://127.0.0.1:${port}/api/rooms/${created.code}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "action", token: joined.token, action: "fold" }),
  });
  assert.equal(foldResponse.status, 200);

  const rebuyResponse = await fetch(`http://127.0.0.1:${port}/api/rooms/${created.code}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: "rebuy", token: joined.token, amount: 500 }),
  });
  const rebuys = await rebuyResponse.json();
  assert.equal(rebuyResponse.status, 200);
  assert.equal(rebuys.game.players[1].buyIns, 1500);
  assert.equal(rebuys.game.players[1].netScore, -10);

  const url = `http://127.0.0.1:${port}/api/rooms/${created.code}`;
  const post = (body) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const denied = await fetch(`${url}/stream?token=wrong`);
  assert.equal(denied.status, 403);

  const controller = new AbortController();
  const stream = await fetch(`${url}/stream?token=${created.token}`, { signal: controller.signal });
  assert.match(stream.headers.get("content-type"), /event-stream/);
  const reader = stream.body.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(), /"phase":"showdown"/);

  const { seq } = rebuys.game;
  assert.equal((await post({ op: "action", token: joined.token, action: "next", seq })).status, 200);
  let pushed = "";
  while (!pushed.includes('"handNumber":2')) pushed += await read();
  controller.abort();

  // 另一方晚一步点“下一局”不报错，也不会多开一局；其他过期操作会被拒绝。
  const late = await post({ op: "action", token: created.token, action: "next", seq });
  assert.equal(late.status, 200);
  assert.equal((await late.json()).game.handNumber, 2);
  assert.equal((await post({ op: "action", token: joined.token, action: "fold", seq })).status, 409);

  // 两人都离开后房间解散，存档里也不再保留。
  assert.deepEqual(await (await fetch(url)).json(), { open: false });
  assert.equal((await post({ op: "leave", token: created.token })).status, 200);
  const after = await (await fetch(`${url}?token=${joined.token}`)).json();
  assert.equal(after.game.ended.reason, "left");
  assert.equal((await post({ op: "leave", token: joined.token })).status, 200);
  assert.equal((await fetch(url)).status, 404);
  assert.equal(await readFile(join(dataDir, "rooms.json"), "utf8"), "{}");
});
