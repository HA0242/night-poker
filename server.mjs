import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  applyAction,
  createRoom,
  joinPlayer,
  publicState,
  rebuy,
  startHand,
} from "./poker.mjs";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const DATA_FILE = join(DATA_DIR, "rooms.json");
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_BODY_BYTES = 16 * 1024;
const ROOM_TTL_MS = 1000 * 60 * 60 * 24 * 90;

mkdirSync(DATA_DIR, { recursive: true });

function loadRooms() {
  if (!existsSync(DATA_FILE)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8"));
    const cutoff = Date.now() - ROOM_TTL_MS;
    return new Map(
      Object.entries(parsed).filter(([, state]) => (state.updatedAt || 0) >= cutoff),
    );
  } catch {
    return new Map();
  }
}

const rooms = loadRooms();

function persistRooms() {
  const temporary = `${DATA_FILE}.tmp`;
  writeFileSync(temporary, JSON.stringify(Object.fromEntries(rooms)), "utf8");
  renameSync(temporary, DATA_FILE);
}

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
    () => alphabet[Math.floor(Math.random() * alphabet.length)],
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
  if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath) || !statSync(filePath).isFile()) {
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
      rooms.set(code, createRoom(code, cleanName(payload.name, "玩家 1"), token));
      persistRooms();
      return json(response, 201, { code, token });
    }

    if (roomMatch && request.method === "GET") {
      const code = cleanCode(roomMatch[1]);
      const state = rooms.get(code);
      if (!state) return json(response, 404, { error: "房间不存在或已经过期" });
      const token = url.searchParams.get("token") || "";
      const player = state.players.find((candidate) => candidate?.token === token);
      if (player) player.lastSeen = Date.now();
      return json(response, 200, { game: publicState(state, token) });
    }

    if (roomMatch && request.method === "POST") {
      const code = cleanCode(roomMatch[1]);
      const state = rooms.get(code);
      if (!state) return json(response, 404, { error: "房间不存在或已经过期" });
      const payload = await readBody(request);

      if (payload.op === "join") {
        if (state.players[1]) return json(response, 409, { error: "房间已经坐满" });
        const token = randomUUID();
        joinPlayer(state, cleanName(payload.name, "玩家 2"), token);
        startHand(state);
        persistRooms();
        return json(response, 200, { token, game: publicState(state, token) });
      }

      if (payload.op === "action") {
        const token = String(payload.token || "");
        const seat = state.players[0].token === token ? 0 : state.players[1]?.token === token ? 1 : -1;
        if (seat === -1) return json(response, 403, { error: "玩家身份无效" });
        state.players[seat].lastSeen = Date.now();
        applyAction(state, seat, payload.action, payload.amount);
        persistRooms();
        return json(response, 200, { game: publicState(state, token) });
      }

      if (payload.op === "rebuy") {
        const token = String(payload.token || "");
        const seat = state.players[0].token === token ? 0 : state.players[1]?.token === token ? 1 : -1;
        if (seat === -1) return json(response, 403, { error: "玩家身份无效" });
        state.players[seat].lastSeen = Date.now();
        rebuy(state, seat, payload.amount);
        persistRooms();
        return json(response, 200, { game: publicState(state, token) });
      }

      return json(response, 400, { error: "无效请求" });
    }

    if (request.method === "GET" && serveFile(response, url.pathname)) return;
    json(response, 404, { error: "页面不存在" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "服务器发生错误";
    const clientError = error instanceof SyntaxError
      || /还没|不能|需要|无需|最少|不足|未知|过大|必须/.test(message);
    json(response, clientError ? 400 : 500, { error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`夜牌轻量版已启动：http://localhost:${PORT}`);
  console.log(`当前内存占用：${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`);
});
