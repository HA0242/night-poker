import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
  assert.equal(joined.game.pot, 10);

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
});
