const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const BASE_PATH = location.pathname.slice(0, location.pathname.lastIndexOf("/") + 1);
const API_BASE = `${BASE_PATH}api/rooms`;
const RUNOUT_STEP_MS = 1000;

const RANKS = { 14: "A", 13: "K", 12: "Q", 11: "J" };
const SUITS = {
  "♠": { id: "s", name: "黑桃" },
  "♥": { id: "h", name: "红桃" },
  "♦": { id: "d", name: "方块" },
  "♣": { id: "c", name: "梅花" },
};
const PHASES = {
  waiting: "等待入座", preflop: "翻牌前", flop: "翻牌", turn: "转牌",
  river: "河牌", runout: "全下 · 发完公共牌", showdown: "本局结束",
};
const TURN_CHOICES = [[15, "15 秒"], [30, "30 秒"], [60, "60 秒"], [0, "不限时"]];

const state = {
  roomCode: new URLSearchParams(location.search).get("room")?.toUpperCase() || "",
  token: "",
  game: null, // 服务器的最新局面
  view: null, // 正在显示的局面，全下发牌动画期间会落后于 game
  busy: false,
  error: "",
  online: true,
  drawerOpen: false,
  turnSeconds: 30,
  raiseTarget: 0,
  raiseText: null, // 正在手动输入的金额，null 表示用的是档位或滑块
  raiseSeq: -1,
  revealFrom: 5, // 从第几张公共牌开始播放发牌动画
  dealHand: false,
  animateUntil: 0,
  deadline: null,
  lastTick: 0,
  lastEvent: null,
  staging: false,
  leaving: false,
};
if (state.roomCode) state.token = localStorage.getItem(`night-poker:${state.roomCode}`) || "";

// ---------- 工具 ----------
const $ = (selector) => document.querySelector(selector);
const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
const rankText = (rank) => RANKS[rank] || String(rank);
const suitIcon = (suit) => `<svg class="pip" aria-hidden="true"><use href="#${SUITS[suit].id}"/></svg>`;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

let toastTimer;
function showToast(message, isError = false) {
  toast.textContent = message;
  toast.className = `show ${isError ? "is-error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = ""; }, 2200);
}

// 内容没变就不动 DOM，这样输入框不会失焦，动画也不会重播。
function patch(selector, html) {
  const element = $(selector);
  if (!element || element.lastHtml === html) return;
  element.lastHtml = html;
  element.innerHTML = html;
}

// ---------- 网络 ----------
async function api(path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    cache: "no-store",
    ...(body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  }).catch(() => { throw new Error("网络不通，请稍后重试"); });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.error || "操作失败，请重试"), { status: response.status });
  }
  return data;
}

let source = null;
function connect() {
  source?.close();
  source = new EventSource(`${API_BASE}/${state.roomCode}/stream?token=${encodeURIComponent(state.token)}`);
  source.onopen = () => setOnline(true);
  source.onmessage = (event) => {
    setOnline(true);
    acceptGame(JSON.parse(event.data));
  };
  source.onerror = () => refresh();
}

function setOnline(online) {
  if (state.online === online) return;
  state.online = online;
  render();
}

// 房间没了或已离开：清掉本机记录，回到开桌页面。
function forgetRoom(message = "") {
  source?.close();
  $("#leave-dialog").close();
  localStorage.removeItem(`night-poker:${state.roomCode}`);
  if (localStorage.getItem("night-poker:last") === state.roomCode) localStorage.removeItem("night-poker:last");
  Object.assign(state, {
    token: "", game: null, view: null, roomCode: "", error: message, drawerOpen: false, lastEvent: null, lastTick: 0, raiseSeq: -1, deadline: null,
  });
  document.body.classList.remove("drawer-open");
  document.title = "德州扑克双人版";
  history.replaceState({}, "", BASE_PATH);
  render();
}

async function leaveRoom() {
  if (state.busy) return;
  state.busy = true;
  state.leaving = true;
  source?.close();
  // 断网时也让玩家离开，服务器会按离线处理。
  await api(`/${state.roomCode}`, { op: "leave", token: state.token }).catch(() => {});
  state.busy = false;
  forgetRoom();
  state.leaving = false;
}

function askLeave() {
  const { game } = state;
  if (game.ended) return leaveRoom();
  const waiting = game.phase === "waiting";
  $("#leave-title").textContent = waiting ? "取消这个房间？" : "离开牌桌？";
  $("#leave-text").textContent = waiting ? "房间会解散，发出去的邀请链接也会失效。"
    : `${game.phase === "showdown" ? "" : "这局按弃牌算，"}游戏就此结束，积分不保留。`;
  $("#leave-dialog").showModal();
}

// 推送断开时的备用同步。
async function refresh() {
  if (!state.token || state.leaving) return;
  const { token } = state;
  try {
    const { game } = await api(`/${state.roomCode}?token=${encodeURIComponent(state.token)}`);
    if (state.token !== token || state.leaving) return;
    setOnline(true);
    acceptGame(game);
  } catch (error) {
    if (state.token !== token || state.leaving) return;
    if (error.status === 404 || error.status === 403) {
      forgetRoom(error.message);
    } else setOnline(false);
  }
}
setInterval(() => {
  if (state.token && !state.leaving && source?.readyState !== EventSource.OPEN) {
    refresh();
    if (source?.readyState === EventSource.CLOSED) connect();
  }
}, 3000);

async function send(payload, success) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    const { game } = await api(`/${state.roomCode}`, { token: state.token, ...payload });
    acceptGame(game);
    if (success) showToast(success);
  } catch (error) {
    showToast(error.message, true);
    if (error.status === 409) refresh();
  } finally {
    state.busy = false;
    render();
  }
}
const act = (action, amount) => send({ op: "action", action, amount, seq: state.game.seq });

function enterRoom(code, token) {
  state.roomCode = code;
  state.token = token;
  state.error = "";
  localStorage.setItem(`night-poker:${code}`, token);
  localStorage.setItem("night-poker:last", code);
  history.replaceState({}, "", `${BASE_PATH}?room=${code}`);
  connect();
}

async function submitName(form) {
  if (state.busy) return;
  const name = form.elements.name.value.trim();
  localStorage.setItem("night-poker:name", name);
  state.busy = true;
  form.querySelector(".gold-button").disabled = true;
  try {
    if (state.roomCode) {
      const { token } = await api(`/${state.roomCode}`, { op: "join", name });
      enterRoom(state.roomCode, token);
    } else {
      const { code, token } = await api("", { name, turnSeconds: state.turnSeconds });
      enterRoom(code, token);
    }
    state.busy = false;
  } catch (error) {
    state.busy = false;
    if (error.status === 404 || error.status === 409) return forgetRoom(error.message);
    state.error = error.message;
    render();
  }
}

async function copyInvite() {
  const url = `${location.origin}${BASE_PATH}?room=${state.roomCode}`;
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    const area = document.createElement("textarea");
    area.value = url;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  showToast("邀请链接已复制");
}

// ---------- 局面更新 ----------
function playEvents(events, seat) {
  for (const event of events) {
    if (event.type === "win") Sound.play(event.seat === seat ? "win" : "lose");
    else Sound.play(event.type, event.amount);
  }
}

function acceptGame(next) {
  const previous = state.game;
  // 请求响应和推送可能乱序到达，旧局面直接丢弃。
  if (previous && next.events.length && previous.events.length
    && next.events.at(-1).id < previous.events.at(-1).id) return;
  state.game = next;
  state.deadline = next.remainingMs === null ? null : performance.now() + next.remainingMs;

  const seen = state.lastEvent ?? Infinity;
  const fresh = next.events.filter((event) => event.id > seen);
  state.lastEvent = next.events.at(-1)?.id ?? 0;

  const runout = previous && next.result?.runout
    && (previous.handNumber !== next.handNumber || previous.phase !== "showdown");
  if (runout) {
    playEvents(fresh.filter((event) => !["win", "tie"].includes(event.type)), next.seat);
    stageRunout(previous, next, fresh.filter((event) => ["win", "tie"].includes(event.type)));
    return;
  }
  playEvents(fresh, next.seat);
  if (state.staging) return;
  show(next, previous);
}

// 同一局面会从推送和请求响应各到一次，动画标记保留一小段时间，避免第二次重绘打断动画。
function animate(revealFrom, dealHand = false) {
  state.revealFrom = revealFrom;
  state.dealHand = Boolean(dealHand);
  state.animateUntil = performance.now() + 900;
}
const animating = () => performance.now() < state.animateUntil;

function show(next, previous) {
  const newHand = previous && next.handNumber !== previous.handNumber;
  const oldLength = !previous ? 5 : newHand ? 0 : state.view?.board.length ?? 0;
  state.view = next;
  if (next.ended && localStorage.getItem("night-poker:last") === next.code) localStorage.removeItem("night-poker:last");
  if (newHand || next.board.length > oldLength) animate(oldLength, newHand);
  const myTurn = next.turn === next.seat;
  if (myTurn && previous && (previous.turn !== next.seat || newHand)) {
    setTimeout(() => {
      if (state.game?.seq === next.seq) Sound.play("turn");
    }, newHand ? 600 : 260);
  }
  render();
}

// 全下后服务器会一次算完结果，这里先亮双方底牌，再逐街翻开，最后公布输赢。
async function stageRunout(previous, next, resultEvents) {
  state.staging = true;
  const start = 5 - next.result.runout;
  const players = next.players.map((player, seat) => ({
    ...previous.players[seat], stack: next.result.stacksBefore[seat], cards: player.cards,
  }));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let shown = start;
  const frame = (count) => {
    if (count > shown) animate(shown);
    shown = count;
    state.view = {
      ...next, players, phase: "runout", result: null, turn: null, streetBets: [0, 0], hint: "",
      board: next.board.slice(0, count), history: previous.history, lastAction: "双方亮牌",
    };
    render();
  };
  frame(start);
  await wait(RUNOUT_STEP_MS);
  for (const count of [3, 4, 5].filter((value) => value > start)) {
    if (!state.game) break;
    frame(count);
    Sound.play("street", count);
    await wait(RUNOUT_STEP_MS);
  }
  state.staging = false;
  if (!state.game) return; // 发牌动画期间离开了
  if (state.game.handNumber === next.handNumber) playEvents(resultEvents, next.seat);
  show(state.game, next);
}

// ---------- 牌面 ----------
function card(item, { isNew = false, order = 0, mark = "" } = {}) {
  const motion = isNew ? `is-new" style="--order:${order}` : "";
  if (!item) return `<div class="card card-back ${motion}" role="img" aria-label="未亮的牌"></div>`;
  const suit = SUITS[item.suit];
  const rank = rankText(item.rank);
  return `
    <div class="card suit-${suit.id} ${mark} ${motion}" role="img" aria-label="${suit.name}${rank}">
      <span class="corner"><b>${rank}</b>${suitIcon(item.suit)}</span>
      ${suitIcon(item.suit)}
    </div>`;
}

const inlineCard = (item) => `<span class="inline-card suit-${SUITS[item.suit].id}">${rankText(item.rank)}${suitIcon(item.suit)}</span>`;
const sameCard = (a, b) => a.rank === b.rank && a.suit === b.suit;

function markFor(game, item, seat = null) {
  const { result } = game;
  if (!result?.best || !item) return "";
  if (result.winner !== null && seat !== null && seat !== result.winner) return "dim";
  const best = result.winner === null ? result.best.flat() : result.best[result.winner];
  return best.some((other) => sameCard(other, item)) ? "win" : "dim";
}

// ---------- 页面 ----------
function renderEntry() {
  const joining = Boolean(state.roomCode);
  const last = localStorage.getItem("night-poker:last");
  app.dataset.screen = "entry";
  app.innerHTML = `
    <main class="landing">
      <div class="hero-cards" aria-hidden="true">
        ${[["♠", 14], ["♥", 13], ["♦", 12], ["♣", 11]].map(([suit, rank]) => card({ suit, rank })).join("")}
      </div>
      <h1>${joining ? "对方在等你入座" : "两个人的牌桌"}</h1>
      <p class="lead">${joining ? `房间 ${escapeHtml(state.roomCode)}` : "开一桌，把链接发给对方。打完就散，积分只在这一桌里算。"}</p>
      <form class="entry-card" id="entry-form">
        <label for="name">你的昵称</label>
        <input id="name" name="name" maxlength="16" autocomplete="nickname" placeholder="例如：小王" value="${escapeHtml(localStorage.getItem("night-poker:name"))}" />
        ${joining ? "" : `
          <span class="field-label">每次行动的时间</span>
          <div class="segmented">${TURN_CHOICES.map(([value, label]) => `
            <button type="button" data-create-time="${value}" aria-pressed="${state.turnSeconds === value}">${label}</button>`).join("")}
          </div>`}
        <button class="gold-button">${joining ? "加入牌局" : "创建牌桌"}</button>
        ${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ""}
      </form>
      ${!joining && last ? `<a class="resume" href="${BASE_PATH}?room=${encodeURIComponent(last)}">回到上一桌 ${escapeHtml(last)}</a>` : ""}
    </main>`;
}

function seatHtml(game, seat) {
  const player = game.players[seat];
  const mine = seat === game.seat;
  if (!player) return '<div class="seat empty"><b>空座位</b><span>等待对方加入</span></div>';
  const active = game.turn === seat;
  const bubble = !active && !["waiting", "showdown"].includes(game.phase) ? game.seatActions[seat] : "";
  const handName = game.phase === "showdown" ? game.result?.handNames?.[seat] : mine ? game.hint : "";
  const won = game.phase === "showdown" && game.result?.winner === seat;
  const cards = player.cards.map((item, index) => card(item, {
    isNew: state.dealHand && animating(), order: index * 2 + (mine ? 0 : 1), mark: markFor(game, item, seat),
  })).join("");
  const bet = game.streetBets[seat] && game.phase !== "showdown"
    ? `<div class="bet"><i class="chip"></i>${game.streetBets[seat]}</div>` : '<div class="bet none"></div>';
  const info = `
    <div class="seat ${active ? "active" : ""} ${won ? "won" : ""} ${player.folded ? "folded" : ""}">
      <div class="seat-name">
        <b>${escapeHtml(player.name)}</b>
        ${game.handNumber && game.button === seat ? '<span class="tag dealer" title="庄家，交小盲">庄</span>' : ""}
        ${game.handNumber && game.blindSeat === seat ? '<span class="tag">大盲</span>' : ""}
        ${player.connected ? "" : '<span class="tag offline">离线</span>'}
      </div>
      <div class="seat-stack"><i class="chip"></i><strong>${player.stack}</strong>${bubble ? `<em>${escapeHtml(bubble)}</em>` : ""}</div>
      ${active && game.clockMs ? '<div class="clock"><i></i></div><span class="clock-text"></span>' : ""}
    </div>`;
  const hand = `<div class="hand ${mine ? "mine" : ""} ${player.folded ? "folded" : ""} ${handName ? "named" : ""}">${cards}${handName ? `<span class="hand-name">${escapeHtml(handName)}</span>` : ""}</div>`;
  return mine ? `${bet}${hand}${info}` : `${info}${hand}${bet}`;
}

function centerHtml(game) {
  const board = Array.from({ length: 5 }, (_, index) => (game.board[index]
    ? card(game.board[index], {
      isNew: index >= state.revealFrom && animating(), order: index - state.revealFrom, mark: markFor(game, game.board[index]),
    })
    : '<div class="card-slot"></div>')).join("");
  const pot = game.phase === "showdown" ? game.result?.pot ?? game.pot : game.pot;
  return `
    <div class="round">第 ${game.handNumber || 1} 局<b>${PHASES[game.phase]}</b></div>
    <div class="board">${board}</div>
    <div class="pot"><i class="chip"></i>底池 <strong>${pot}</strong></div>
    ${game.phase === "showdown" ? "" : `<p class="last-action" role="status">${escapeHtml(game.lastAction)}</p>`}`;
}

// 下注档位。底池比例按“先跟注，再加注底池的 X”计算。
function raiseChoices(game) {
  const round = (value) => Math.round(value / 10) * 10;
  const byPot = (ratio) => game.currentBet + round((game.pot + game.toCall) * ratio);
  const choices = [["最小", game.minimumRaise], ["½ 池", byPot(0.5)], ["1 池", byPot(1)], ["全下", game.maxRaise]];
  return choices
    .map(([label, value]) => [label, Math.max(game.minimumRaise, Math.min(game.maxRaise, value))])
    .filter(([label, value], index, all) => label === "全下"
      || (value < game.maxRaise && all.findIndex((other) => other[1] === value) === index));
}

function raiseLabel(game, target) {
  if (target >= game.maxRaise) return `全下 ${target}`;
  return `${game.currentBet ? "加注到" : "下注"} ${target}`;
}

function dockHtml(game) {
  const disabled = state.busy ? "disabled" : "";
  if (game.phase === "waiting") {
    return `<div class="dock-row"><div><h2>等对方入座</h2><p>把链接发过去，对方加入后自动发牌。</p></div>
      <div class="dock-buttons"><button class="plain-button" data-do="leave">取消房间</button><button class="gold-button" data-do="invite">复制邀请链接</button></div></div>`;
  }
  if (game.phase === "runout") {
    return '<div class="dock-row"><div><h2>全下</h2><p>正在发完剩余公共牌。</p></div></div>';
  }
  if (game.ended) {
    const { seat, reason: cause } = game.ended;
    const who = seat === game.seat ? "你" : escapeHtml(game.players[seat]?.name);
    const reason = seat === null ? "两人都离线太久" : cause === "left" ? `${who}离开了牌桌` : `${who}离线太久，已站起`;
    return `<div class="dock-row"><div><h2>游戏结束</h2><p>${reason}。你的最终积分 ${signed(game.players[game.seat].netScore)}</p></div>
      <button class="gold-button" data-do="leave">再开一桌</button></div>`;
  }
  if (game.phase === "showdown") {
    const broke = game.players.find((player) => player.stack === 0);
    const { winner } = game.result ?? {};
    const tone = winner === game.seat ? "good" : winner === null ? "" : "bad";
    return `<div class="dock-row"><div class="${tone}"><h2>${escapeHtml(game.result?.title)}</h2><p>${escapeHtml(game.result?.detail)}</p></div>
      ${broke
    ? (broke === game.players[game.seat]
      ? `<button class="gold-button" data-rebuy="1000" ${disabled}>补充 1000 筹码</button>`
      : '<p class="dock-note">等对方补充筹码</p>')
    : `<button class="gold-button" data-do="next" ${disabled}>下一局<span class="next-count"></span></button>`}</div>`;
  }
  if (game.turn !== game.seat) {
    const opponent = game.players[1 - game.seat];
    return `<div class="dock-row"><div><h2>等 ${escapeHtml(opponent.name)} 行动</h2>
      <p>${opponent.connected ? "对方操作后会立刻同步。" : "对方离线，太久没回来就结束游戏。"}</p></div></div>`;
  }

  const me = game.players[game.seat];
  const canRaise = game.maxRaise > game.currentBet;
  const odds = Math.ceil((game.toCall / (game.pot + game.toCall)) * 100);
  const callAmount = Math.min(game.toCall, me.stack);
  return `
    <div class="dock-tip">
      <p>${game.toCall
    ? `跟 ${callAmount} 争 ${game.pot + callAmount}，胜率高于 <b>${odds}%</b> 才划算`
    : "没有人下注，可以免费看牌"}</p>
      ${game.clockMs ? `<button class="extend" data-do="extend" ${me.timeBank ? disabled : "disabled"}>+20 秒 · 剩 ${me.timeBank} 次</button>` : ""}
    </div>
    ${canRaise ? `
      <div class="raise-row">
        ${raiseChoices(game).map(([label, value]) => `<button data-raise="${value}">${label}</button>`).join("")}
        <input id="raise-range" type="range" min="${game.minimumRaise}" max="${game.maxRaise}" step="1" aria-label="拖动选择金额" />
        <label class="raise-input"><span>${game.currentBet ? "加注到" : "下注"}</span>
          <input id="raise-input" type="text" inputmode="numeric" enterkeyhint="done" autocomplete="off" maxlength="7" aria-describedby="raise-problem" /></label>
      </div>
      <p id="raise-problem" class="raise-problem" role="status"></p>` : ""}
    <div class="actions ${canRaise ? "" : "two"}">
      ${game.toCall ? `<button class="act fold" data-act="fold" ${disabled}>弃牌</button>` : ""}
      ${game.toCall
    ? `<button class="act call" data-act="call" ${disabled}>${callAmount === me.stack ? "全下跟注" : "跟注"} ${callAmount}</button>`
    : `<button class="act call" data-act="check" ${disabled}>过牌</button>`}
      ${canRaise ? `<button class="act raise" data-act="raise" ${disabled}></button>` : ""}
    </div>`;
}

// 手动输入的金额按原样使用，不取整；超出范围时说明原因，不替玩家改数字。
function raiseProblem(game, text) {
  if (!text) return "请输入金额";
  const value = Number(text);
  if (value < game.minimumRaise) return `最少 ${game.minimumRaise}`;
  if (value > game.maxRaise) return `最多 ${game.maxRaise}`;
  return "";
}

function typeRaise(text) {
  const game = state.view;
  if (!game) return;
  state.raiseText = text.normalize("NFKC").replace(/\D/g, "");
  if (!raiseProblem(game, state.raiseText)) state.raiseTarget = Number(state.raiseText);
  syncRaise();
}

function setRaise(value) {
  const game = state.view;
  if (!game) return;
  let target = Math.round(value / 10) * 10;
  if (value >= game.maxRaise - 4) target = game.maxRaise;
  state.raiseTarget = Math.max(game.minimumRaise, Math.min(game.maxRaise, target));
  state.raiseText = null;
  syncRaise();
}

// 档位、滑块、输入框和按钮共用同一个金额。
function syncRaise() {
  const game = state.view;
  const range = $("#raise-range");
  if (!range) return;
  const target = state.raiseTarget;
  const problem = state.raiseText === null ? "" : raiseProblem(game, state.raiseText);
  if (document.activeElement !== range || Number(range.value) >= game.maxRaise - 4) range.value = target;
  const span = game.maxRaise - game.minimumRaise;
  range.style.setProperty("--fill", `${span ? ((target - game.minimumRaise) / span) * 100 : 100}%`);
  const input = $("#raise-input");
  const text = state.raiseText ?? String(target);
  if (input.value !== text) input.value = text;
  input.setAttribute("aria-invalid", Boolean(problem));
  $("#raise-problem").textContent = problem;
  const button = $(".act.raise");
  button.textContent = problem || raiseLabel(game, target);
  button.disabled = state.busy || Boolean(problem);
  document.querySelectorAll("[data-raise]").forEach((choice) => {
    choice.setAttribute("aria-pressed", !problem && Number(choice.dataset.raise) === target);
  });
}

function historyRow(item) {
  const cards = item.cards
    ? `<div class="history-cards">${item.cards.map((hand) => `<span>${hand.map(inlineCard).join("")}</span>`).join("<i>对</i>")}</div>` : "";
  const board = item.board?.length ? `<div class="history-cards board-line">${item.board.map(inlineCard).join("")}</div>` : "";
  return `<li><span>#${item.hand}</span><div><p>${escapeHtml(item.text)}</p>${cards}${board}</div></li>`;
}

function drawerHtml(game) {
  const between = !game.ended && ["waiting", "showdown"].includes(game.phase);
  const lock = !between || state.busy ? "disabled" : "";
  return `
    <header><h2>战绩与设置</h2><button class="icon-button" data-do="close" aria-label="关闭">×</button></header>
    <section>
      <h3>积分 <small>当前筹码 − 累计带入</small></h3>
      ${game.players.map((player, seat) => (player ? `
        <div class="score-row">
          <div><b>${escapeHtml(player.name)}${seat === game.seat ? "（你）" : ""}</b>
          <small>${player.hands} 局 ${player.wins} 胜，摊牌 ${player.showdowns} 次赢 ${player.showdownWins} 次</small>
          <small>带入 ${player.buyIns}，单局最多赢 ${player.biggestWin}</small></div>
          <strong class="${player.netScore < 0 ? "bad" : "good"}">${signed(player.netScore)}</strong>
        </div>` : "")).join("")}
    </section>
    <section>
      <h3>补充筹码 <small>${between ? "会计入累计带入，不影响积分" : game.ended ? "游戏已结束" : "本局结束后可用"}</small></h3>
      <form id="rebuy-form" class="rebuy">
        <button type="button" data-rebuy="500" ${lock}>+500</button>
        <button type="button" data-rebuy="1000" ${lock}>+1000</button>
        <input name="amount" type="number" inputmode="numeric" min="10" max="100000" step="10" placeholder="自定义" aria-label="自定义补充筹码" ${lock} />
        <button ${lock}>补充</button>
      </form>
    </section>
    <section>
      <h3>行动倒计时 <small>${between ? "对双方生效" : game.ended ? "游戏已结束" : "本局结束后可改"}</small></h3>
      <div class="segmented">${TURN_CHOICES.map(([value, label]) => `
        <button data-set-time="${value}" aria-pressed="${game.turnSeconds === value}" ${lock}>${label}</button>`).join("")}</div>
      <p class="note">超时后能过牌就过牌，否则弃牌。每人有 3 次延时，每 10 局补 1 次。</p>
    </section>
    <section>
      <h3>最近牌局</h3>
      ${game.history.length ? `<ol class="history">${game.history.map(historyRow).join("")}</ol>` : '<p class="note">打完第一局后会记在这里。</p>'}
    </section>`;
}

function renderGame() {
  const game = state.view;
  if (app.dataset.screen !== "game") {
    app.dataset.screen = "game";
    app.innerHTML = `
      <main class="game">
        <header class="topbar" id="r-top"></header>
        <section class="table"><div class="felt">
          <div class="side" id="r-opponent"></div>
          <div class="center" id="r-center"></div>
          <div class="side" id="r-me"></div>
        </div></section>
        <section class="dock" id="r-dock"></section>
      </main>
      <div class="backdrop" data-do="close"></div>
      <aside class="drawer" id="r-drawer" aria-label="战绩与设置"></aside>`;
  }
  const me = game.players[game.seat];
  const opponent = game.players[1 - game.seat];
  patch("#r-top", `
    <a class="logo" href="${BASE_PATH}" aria-label="德州扑克双人版，回到首页"><svg class="pip"><use href="#s"/></svg><span>德州扑克双人版</span></a>
    ${state.online ? `<div class="scoreline"><span>你 <b class="${me.netScore < 0 ? "bad" : "good"}">${signed(me.netScore)}</b></span>
      ${opponent ? `<span>${escapeHtml(opponent.name)} <b class="${opponent.netScore < 0 ? "bad" : "good"}">${signed(opponent.netScore)}</b></span>` : ""}</div>`
    : '<div class="scoreline lost">连接断开，正在重连…</div>'}
    <nav>
      <button class="top-button" data-do="sound" aria-pressed="${Sound.enabled}">${Sound.enabled ? "音效开" : "音效关"}</button>
      <button class="top-button" data-do="open">战绩</button>
      <button class="top-button" data-do="leave">离开</button>
    </nav>`);
  patch("#r-opponent", seatHtml(game, 1 - game.seat));
  patch("#r-center", centerHtml(game));
  patch("#r-me", seatHtml(game, game.seat));
  patch("#r-dock", dockHtml(game));
  patch("#r-drawer", drawerHtml(game));
  document.body.classList.toggle("drawer-open", state.drawerOpen);
  $("#r-drawer").inert = !state.drawerOpen;
  $(".table").classList.toggle("my-turn", game.turn === game.seat);

  if (game.turn === game.seat) {
    if (state.raiseSeq !== game.seq) {
      state.raiseSeq = game.seq;
      state.raiseTarget = game.minimumRaise;
      state.raiseText = null;
    }
    syncRaise();
  }
  document.title = game.turn === game.seat ? "● 轮到你了｜德州扑克双人版" : "德州扑克双人版";
  updateClock();
}

// 每 200 毫秒只更新倒计时相关的几个节点，不重绘牌桌。
function updateClock() {
  const game = state.view;
  if (!game || state.staging) return;
  const remaining = state.deadline === null ? null : Math.max(0, state.deadline - performance.now());
  const seconds = remaining === null ? null : Math.ceil(remaining / 1000);
  const next = $(".next-count");
  if (next) next.textContent = seconds === null ? "" : ` · ${seconds}`;
  const bar = $(".clock i");
  if (!bar) return;
  bar.style.transform = `scaleX(${remaining === null ? 1 : Math.min(1, remaining / game.clockMs)})`;
  $(".clock-text").textContent = seconds === null ? "" : `${seconds}`;
  const urgent = seconds !== null && seconds <= 5;
  $(".seat.active")?.classList.toggle("urgent", urgent);
  if (urgent && seconds > 0 && game.turn === game.seat && state.lastTick !== seconds) Sound.play("tick");
  state.lastTick = seconds;
}
setInterval(updateClock, 200);

function render() {
  if (state.view) renderGame();
  else if (state.token) {
    app.dataset.screen = "loading";
    app.innerHTML = `<main class="landing"><p class="lead">${state.online ? "正在回到牌桌…" : "网络不通，正在重试…"}</p></main>`;
  } else renderEntry();
}

// ---------- 交互 ----------
function toggleDrawer(open) {
  state.drawerOpen = open;
  render();
  $(open ? "#r-drawer .icon-button" : '[data-do="open"]')?.focus();
}
const commands = {
  invite: copyInvite,
  leave: askLeave,
  leaveNow: leaveRoom,
  stay: () => $("#leave-dialog").close(),
  next: () => act("next"),
  extend: () => send({ op: "extend" }),
  open: () => toggleDrawer(true),
  close: () => toggleDrawer(false),
  sound: () => {
    if (Sound.toggle()) setTimeout(() => Sound.play("turn"), 60);
    render();
  },
};

document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-do],[data-act],[data-raise],[data-rebuy],[data-set-time],[data-create-time]");
  if (!target || target.disabled) return;
  const { dataset } = target;
  if (dataset.do) commands[dataset.do]();
  else if (dataset.act) act(dataset.act, dataset.act === "raise" ? state.raiseTarget : undefined);
  else if (dataset.raise) setRaise(Number(dataset.raise));
  else if (dataset.rebuy) send({ op: "rebuy", amount: Number(dataset.rebuy) }, `已补充 ${dataset.rebuy} 筹码`);
  else if (dataset.setTime) send({ op: "settings", turnSeconds: Number(dataset.setTime) });
  else {
    state.turnSeconds = Number(dataset.createTime);
    document.querySelectorAll("[data-create-time]").forEach((button) => {
      button.setAttribute("aria-pressed", button === target);
    });
  }
});
document.addEventListener("input", (event) => {
  if (event.target.id === "raise-range") setRaise(Number(event.target.value));
  if (event.target.id === "raise-input" && !event.isComposing) typeRaise(event.target.value);
});
document.addEventListener("compositionend", (event) => {
  if (event.target.id === "raise-input") typeRaise(event.target.value);
});
document.addEventListener("focusin", (event) => {
  if (event.target.id === "raise-input") event.target.select();
});
document.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "entry-form") submitName(event.target);
  if (event.target.id === "rebuy-form") {
    const amount = Number(event.target.elements.amount.value);
    if (amount) send({ op: "rebuy", amount }, `已补充 ${amount} 筹码`);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.drawerOpen) toggleDrawer(false);
  // 回车只收起键盘，下注仍要点按钮，避免误触。
  if (event.key === "Enter" && event.target.id === "raise-input" && !event.isComposing) event.target.blur();
});
["pointerdown", "keydown"].forEach((type) => document.addEventListener(type, Sound.unlock));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

render();
if (state.token) {
  localStorage.setItem("night-poker:last", state.roomCode);
  connect();
} else if (state.roomCode) {
  api(`/${state.roomCode}`).then(({ open }) => {
    if (!open) forgetRoom("这张牌桌已经坐满，自己开一桌吧");
  }).catch((error) => {
    if (error.status === 404) forgetRoom(error.message);
  });
}
