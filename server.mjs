import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomInt, randomUUID } from "node:crypto";
import {
  applyAction,
  checkAway,
  cleanTurnSeconds,
  createRoom,
  extendTime,
  joinPlayer,
  leaveTable,
  migrateRoom,
  publicState,
  rebuy,
  setTurnSeconds,
  shouldDissolve,
  startHand,
  tickRoom,
} from "./poker.mjs";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const DATA_FILE = join(DATA_DIR, "rooms.json");
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_BYTES = 16 * 1024;
const POLL_ONLINE_MS = 6000;
const DISSOLVED = "房间已解散，重新开一桌吧";

mkdirSync(DATA_DIR, { recursive: true });

function loadRooms() {
  if (!existsSync(DATA_FILE)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8"));
    // 重启期间的断线不算离线，从现在重新计时。
    const now = Date.now();
    return new Map(Object.entries(parsed).map(([code, state]) => {
      for (const player of state.players) if (player) player.lastSeen = now;
      return [code, migrateRoom(state)];
    }));
  } catch (error) {
    // 存档读不出来时先留底，避免下一次保存把它覆盖掉。
    const backup = `${DATA_FILE}.broken-${Date.now()}`;
    renameSync(DATA_FILE, backup);
    console.error(`存档读取失败，已另存为 ${backup}：${error.message}`);
    return new Map();
  }
}

const rooms = loadRooms();

function persistRooms() {
  const temporary = `${DATA_FILE}.tmp`;
  writeFileSync(temporary, JSON.stringify(Object.fromEntries(rooms)), "utf8");
  renameSync(temporary, DATA_FILE);
}

// ---------- 实时推送 ----------
const streams = new Map(); // code -> Set<{ response, token, seat }>

function seatOf(state, token) {
  return token ? state.players.findIndex((player) => player?.token === token) : -1;
}

function connections(code, state) {
  const online = [...(streams.get(code) ?? [])].map((stream) => stream.seat);
  return state.players.map((player, seat) => Boolean(player)
    && (online.includes(seat) || Date.now() - (player.lastSeen || 0) < POLL_ONLINE_MS));
}

function view(code, state, token) {
  return publicState(state, token, connections(code, state));
}

function broadcast(code, state) {
  for (const { response, token } of streams.get(code) ?? []) {
    response.write(`data: ${JSON.stringify(view(code, state, token))}\n\n`);
  }
}

function openStream(request, response, code, state, token) {
  const seat = seatOf(state, token);
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
  const stream = { response, token, seat };
  if (!streams.has(code)) streams.set(code, new Set());
  streams.get(code).add(stream);
  response.write(`retry: 1500\ndata: ${JSON.stringify(view(code, state, token))}\n\n`);
  request.on("close", () => {
    const set = streams.get(code);
    set?.delete(stream);
    if (set && !set.size) streams.delete(code);
    state.players[seat].lastSeen = Date.now();
  });
}

const lastConnections = new Map();

function dissolve(code) {
  rooms.delete(code);
  lastConnections.delete(code);
  for (const { response } of streams.get(code) ?? []) response.end();
  streams.delete(code);
  persistRooms();
}

setInterval(() => {
  for (const [code, state] of rooms) {
    try {
      const connected = connections(code, state);
      const changed = checkAway(state, connected) || tickRoom(state, connected);
      if (shouldDissolve(state, connected)) {
        dissolve(code);
        continue;
      }
      if (changed) persistRooms();
      const key = connected.join();
      if (changed || lastConnections.get(code) !== key) broadcast(code, state);
      lastConnections.set(code, key);
    } catch (error) {
      console.error(`房间 ${code} 计时出错：`, error);
    }
  }
}, 250);

setInterval(() => {
  for (const set of streams.values()) for (const { response } of set) response.write(": ping\n\n");
}, 15_000);

function json(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

function cleanName(value, fallback) {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, 16) || fallback;
}

function cleanCode(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
}

function roomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(
    { length: 8 },
    () => alphabet[randomInt(alphabet.length)],
  ).join("");
}

async function readBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("请求内容过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function serveFile(response, path) {
  const filePath = path === "/" ? join(PUBLIC_DIR, "index.html") : join(PUBLIC_DIR, path.slice(1));
  if (!filePath.startsWith(PUBLIC_DIR + sep) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    return false;
  }
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };
  const extension = extname(filePath);
  response.writeHead(200, {
    "content-type": types[extension] || "application/octet-stream",
    "cache-control": [".html", ".css", ".js"].includes(extension)
      ? "no-cache"
      : "public, max-age=86400",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
  });
  response.end(readFileSync(filePath));
  return true;
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const streamMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/stream$/i);
    const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)$/i);

    if (request.method === "GET" && url.pathname === "/health") {
      return json(response, 200, {
        ok: true,
        rooms: rooms.size,
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      });
    }

    if (request.method === "POST" && url.pathname === "/api/rooms") {
      const payload = await readBody(request);
      let code;
      do code = roomCode(); while (rooms.has(code));
      const token = randomUUID();
      rooms.set(code, createRoom(code, cleanName(payload.name, "玩家 1"), token, cleanTurnSeconds(payload.turnSeconds)));
      persistRooms();
      return json(response, 201, { code, token });
    }

    if (streamMatch && request.method === "GET") {
      const code = cleanCode(streamMatch[1]);
      const state = rooms.get(code);
      const token = url.searchParams.get("token") || "";
      if (!state) return json(response, 404, { error: DISSOLVED });
      if (seatOf(state, token) === -1) return json(response, 403, { error: "玩家身份无效" });
      return openStream(request, response, code, state, token);
    }

    if (roomMatch && request.method === "GET") {
      const code = cleanCode(roomMatch[1]);
      const state = rooms.get(code);
      if (!state) return json(response, 404, { error: DISSOLVED });
      const token = url.searchParams.get("token") || "";
      // 还没入座的人打开邀请链接时，先看看房间能不能进。
      if (!token) return json(response, 200, { open: !state.players[1] });
      const seat = seatOf(state, token);
      if (seat === -1) return json(response, 403, { error: "玩家身份无效" });
      state.players[seat].lastSeen = Date.now();
      return json(response, 200, { game: view(code, state, token) });
    }

    if (roomMatch && request.method === "POST") {
      const code = cleanCode(roomMatch[1]);
      const state = rooms.get(code);
      if (!state) return json(response, 404, { error: DISSOLVED });
      const payload = await readBody(request);

      if (payload.op === "join") {
        if (state.players[1]) return json(response, 409, { error: "房间已经坐满" });
        const token = randomUUID();
        joinPlayer(state, cleanName(payload.name, "玩家 2"), token);
        startHand(state);
        persistRooms();
        broadcast(code, state);
        return json(response, 200, { token, game: view(code, state, token) });
      }

      const token = String(payload.token || "");
      const seat = seatOf(state, token);
      if (seat === -1) return json(response, 403, { error: "玩家身份无效" });
      state.players[seat].lastSeen = Date.now();
      if (payload.op === "leave") {
        leaveTable(state, seat);
        if (shouldDissolve(state, connections(code, state))) dissolve(code);
        else {
          persistRooms();
          broadcast(code, state);
        }
        return json(response, 200, { left: true });
      }
      const operations = {
        action: () => applyAction(state, seat, payload.action, payload.amount),
        rebuy: () => rebuy(state, seat, payload.amount),
        extend: () => extendTime(state, seat),
        settings: () => setTurnSeconds(state, seat, payload.turnSeconds),
      };
      if (Object.hasOwn(operations, payload.op)) {
        // 客户端带上它看到的局面序号。双击、超时或两人同时点下一局时，过期的操作不会落到新局面上。
        if (payload.op === "action" && payload.seq !== undefined && payload.seq !== state.seq) {
          if (payload.action === "next") return json(response, 200, { game: view(code, state, token) });
          return json(response, 409, { error: "局面已更新，请重新选择" });
        }
        operations[payload.op]();
        persistRooms();
        broadcast(code, state);
        return json(response, 200, { game: view(code, state, token) });
      }

      return json(response, 400, { error: "无效请求" });
    }

    if (request.method === "GET" && serveFile(response, url.pathname)) return;
    json(response, 404, { error: "页面不存在" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "服务器发生错误";
    const clientError = error instanceof SyntaxError
      || /还没|不能|只能|需要|无需|最少|不足|未知|过大|必须/.test(message);
    json(response, clientError ? 400 : 500, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`德州扑克双人版已启动：http://localhost:${PORT}`);
  console.log(`当前内存占用：${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`);
});
