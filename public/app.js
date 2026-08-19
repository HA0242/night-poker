const app = document.querySelector("#app");
const toast = document.querySelector("#toast");

const BASE_PATH = (() => {
  const pathname = window.location.pathname;
  const lastSlash = pathname.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return pathname.substring(0, lastSlash + 1).replace(/\/+$/, '') + '/';
})();

const API_BASE = BASE_PATH + 'api/rooms';

const ranks = {
  14: "A", 13: "K", 12: "Q", 11: "J", 10: "10", 9: "9", 8: "8",
  7: "7", 6: "6", 5: "5", 4: "4", 3: "3", 2: "2",
};
const phaseNames = {
  waiting: "等待入座",
  preflop: "翻牌前",
  flop: "翻牌圈",
  turn: "转牌圈",
  river: "河牌圈",
  showdown: "本局结束",
};

const state = {
  roomCode: new URLSearchParams(location.search).get("room")?.toUpperCase() || "",
  token: "",
  game: null,
  name: "",
  busy: false,
  error: "",
  raiseTarget: 20,
  rebuyAmount: 500,
  drawerOpen: false,
  soundEnabled: true,
  revealFrom: 5,
  copied: false,
};

let audioContext = null;

if (state.roomCode) {
  state.token = localStorage.getItem(`night-poker:${state.roomCode}`) || "";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 1800);
}

function ensureAudio() {
  if (!state.soundEnabled) return null;
  if (!audioContext) {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return null;
    audioContext = new AudioContext();
  }
  if (audioContext.state === "suspended") audioContext.resume();
  return audioContext;
}

function tone(frequency, duration, delay = 0, volume = 0.035, type = "sine") {
  const context = ensureAudio();
  if (!context) return;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const start = context.currentTime + delay;
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(start);
  oscillator.stop(start + duration + 0.03);
}

function playSound(name) {
  if (!state.soundEnabled || !audioContext || audioContext.state !== "running") return;
  if (name === "deal") {
    tone(210, .07, 0, .025, "triangle");
    tone(170, .08, .09, .02, "triangle");
    tone(230, .07, .18, .018, "triangle");
  } else if (name === "chips") {
    tone(920, .045, 0, .025, "square");
    tone(1260, .05, .055, .02, "square");
  } else if (name === "turn") {
    tone(520, .12, 0, .035);
    tone(760, .18, .11, .035);
  } else if (name === "fold") {
    tone(260, .11, 0, .025, "triangle");
    tone(180, .16, .08, .02, "triangle");
  } else if (name === "result") {
    tone(440, .2, 0, .03);
    tone(554, .22, .08, .025);
    tone(660, .26, .16, .025);
  }
}

function acceptGame(nextGame, { silent = false } = {}) {
  const previous = state.game;
  if (previous) {
    const previousBoardLength = previous.board?.length || 0;
    const nextBoardLength = nextGame.board?.length || 0;
    state.revealFrom = nextBoardLength > previousBoardLength ? previousBoardLength : 5;
    if (!silent && nextBoardLength > previousBoardLength) playSound("deal");
    if (!silent && previous.turn !== nextGame.turn && nextGame.turn === nextGame.seat) playSound("turn");
    if (!silent && previous.lastAction !== nextGame.lastAction) {
      if (/加注|跟注|交盲/.test(nextGame.lastAction)) playSound("chips");
      if (/弃牌/.test(nextGame.lastAction)) playSound("fold");
    }
    if (!silent && !previous.result && nextGame.result) playSound("result");
  }
  state.game = nextGame;
}

async function api(url, options) {
  const response = await fetch(url, {
    cache: "no-store",
    ...options,
    headers: options?.body ? { "content-type": "application/json" } : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "操作失败，请重试");
  return data;
}

async function refresh(silent = false) {
  if (!state.roomCode || !state.token) return;
  try {
    const data = await api(
      `${API_BASE}/${encodeURIComponent(state.roomCode)}?token=${encodeURIComponent(state.token)}`,
    );
    const changed = JSON.stringify(data.game) !== JSON.stringify(state.game);
    acceptGame(data.game, { silent: !state.game });
    state.error = "";
    if (changed || !silent) render();
  } catch (error) {
    if (!silent) {
      state.error = error.message;
      render();
    }
  }
}

async function createRoom() {
  const input = document.querySelector("#player-name");
  state.name = input?.value.trim() || "玩家 1";
  state.busy = true;
  render();
  try {
    const data = await api(`${API_BASE}`, {
      method: "POST",
      body: JSON.stringify({ name: state.name }),
    });
    state.roomCode = data.code;
    state.token = data.token;
    localStorage.setItem(`night-poker:${data.code}`, data.token);
    history.replaceState({}, "", `${BASE_PATH}?room=${data.code}`);
    await refresh();
  } catch (error) {
    state.error = error.message;
  } finally {
    state.busy = false;
    render();
  }
}

async function joinRoom() {
  const input = document.querySelector("#join-name");
  state.name = input?.value.trim() || "玩家 2";
  state.busy = true;
  render();
  try {
    const data = await api(`${API_BASE}/${state.roomCode}`, {
      method: "POST",
      body: JSON.stringify({ op: "join", name: state.name }),
    });
    state.token = data.token;
    acceptGame(data.game);
    localStorage.setItem(`night-poker:${state.roomCode}`, data.token);
    state.error = "";
  } catch (error) {
    state.error = error.message;
  } finally {
    state.busy = false;
    render();
  }
}

async function act(action, amount) {
  if (!state.game || state.busy) return;
  state.busy = true;
  render();
  try {
    const data = await api(`${API_BASE}/${state.roomCode}`, {
      method: "POST",
      body: JSON.stringify({
        op: "action",
        token: state.token,
        action,
        amount,
      }),
    });
    acceptGame(data.game);
    state.error = "";
  } catch (error) {
    state.error = error.message;
    await refresh(true);
  } finally {
    state.busy = false;
    render();
  }
}

async function rebuy(amount) {
  if (!state.game || state.busy) return;
  state.busy = true;
  render();
  try {
    const data = await api(`${API_BASE}/${state.roomCode}`, {
      method: "POST",
      body: JSON.stringify({ op: "rebuy", token: state.token, amount }),
    });
    acceptGame(data.game);
    state.error = "";
    showToast(`已补充 ${amount} 筹码`);
  } catch (error) {
    state.error = error.message;
  } finally {
    state.busy = false;
    render();
  }
}

async function copyInvite() {
  const url = `${location.origin}${BASE_PATH}?room=${state.roomCode}`;
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(url);
      showToast("邀请链接已复制");
      return;
    } catch {}
  }
  // HTTP fallback (navigator.clipboard requires HTTPS)
  const ta = document.createElement("textarea");
  ta.value = url;
  ta.style.cssText = "position:fixed;opacity:0;left:-9999px";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
  showToast("邀请链接已复制");
}

function card(card, small = false, isNew = false) {
  if (!card) {
    return `<div class="card card-back ${small ? "small" : ""} ${isNew ? "is-new" : ""}" aria-label="隐藏的牌"><span>夜牌</span></div>`;
  }
  const red = card.suit === "♥" || card.suit === "♦";
  return `
    <div class="card ${red ? "red" : ""} ${small ? "small" : ""} ${isNew ? "is-new" : ""}" aria-label="${ranks[card.rank]}${card.suit}">
      <b>${ranks[card.rank]}</b><i>${card.suit}</i><em>${card.suit}</em>
    </div>`;
}

function cardLabel(item) {
  return item ? `${ranks[item.rank]}${item.suit}` : "";
}

function historyDetail(item) {
  if (!item.cards) return `底池 ${item.pot ?? "—"} · 未亮牌`;
  const hands = item.cards.map((cards) => cards.map(cardLabel).join(" ")).join(" vs ");
  return `底池 ${item.pot} · ${hands} · 公共牌 ${(item.board || []).map(cardLabel).join(" ")}`;
}

function playerPanel(player, seat, game, opponent = false) {
  if (!player) {
    return `
      <section class="player-panel empty-player">
        <span class="pulse"></span>
        <div><b>等待对方入座</b><small>把邀请链接发给你的对象</small></div>
      </section>`;
  }
  return `
    <section class="player-panel ${game.turn === seat ? "active" : ""}">
      <div class="player-info">
        <div class="name-line">
          <b>${escapeHtml(player.name)}</b>
          ${game.handNumber > 0 && game.button === seat ? '<span class="dealer">庄</span>' : ""}
          ${game.handNumber > 0 && game.blindSeat === seat ? '<span class="blind">盲 10</span>' : ""}
          ${game.seat === seat ? '<span class="you">你</span>' : ""}
          <span class="online ${player.connected ? "" : "offline"}">${player.connected ? "在线" : "离线"}</span>
        </div>
        <div class="stats">
          <span><strong>${player.stack}</strong> 筹码</span>
          <span><strong>${player.wins}</strong> 胜局</span>
          ${game.streetBets[seat] ? `<span class="bet">本轮已下 ${game.streetBets[seat]}</span>` : ""}
        </div>
      </div>
      <div class="hole-cards">
        ${(player.cards.length ? player.cards : [null, null]).map((item) => card(item, opponent)).join("")}
      </div>
    </section>`;
}

function renderLanding() {
  app.innerHTML = `
    <main class="landing">
      <section class="welcome">
        <div class="brand-mark">♠</div>
        <p class="eyebrow">TWO SEATS · ONE TABLE</p>
        <h1>两个人的牌桌</h1>
        <p class="lead">创建一间私人房间，把链接发给对方。单盲注 10，轮流交盲，输赢自动记账。</p>
        <form id="create-form" class="entry-card">
          <label for="player-name">你的昵称</label>
          <div class="entry-row">
            <input id="player-name" maxlength="16" autocomplete="nickname" placeholder="例如：小王" value="${escapeHtml(state.name)}" />
            <button class="gold-button" ${state.busy ? "disabled" : ""}>${state.busy ? "正在开桌…" : "创建牌桌"}</button>
          </div>
          ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        </form>
        <div class="feature-list">
          <span>✓ 2GB 内存也能运行</span>
          <span>✓ 两台设备实时同步</span>
          <span>✓ 净积分与牌局历史</span>
        </div>
      </section>
    </main>`;
  document.querySelector("#create-form").addEventListener("submit", (event) => {
    event.preventDefault();
    createRoom();
  });
}

function renderJoin() {
  app.innerHTML = `
    <main class="landing">
      <section class="join-card">
        <div class="brand-mark small-mark">♠</div>
        <p class="eyebrow">私人牌桌邀请</p>
        <h1>对方在等你入座</h1>
        <p class="room-code">房间号 <b>${escapeHtml(state.roomCode)}</b></p>
        <form id="join-form">
          <label for="join-name">你的昵称</label>
          <input id="join-name" maxlength="16" autocomplete="nickname" placeholder="今晚怎么称呼你？" value="${escapeHtml(state.name)}" />
          <button class="gold-button" ${state.busy ? "disabled" : ""}>${state.busy ? "正在入座…" : "加入牌局"}</button>
          ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        </form>
        <small class="friendly-note">友谊第一，牌运第二。</small>
      </section>
    </main>`;
  document.querySelector("#join-form").addEventListener("submit", (event) => {
    event.preventDefault();
    joinRoom();
  });
}

function actionArea(game, me, opponent) {
  if (game.phase === "waiting") {
    return `
      <section class="action-panel waiting-actions">
        <div><p class="step-label">下一步</p><h2>邀请对方加入牌桌</h2><p>复制链接发给对方，对方入座后会自动发牌。</p></div>
        <button id="copy-main" class="gold-button">复制邀请链接</button>
      </section>`;
  }
  if (game.phase === "showdown") {
    const needsChips = game.players.some((player) => player.stack === 0);
    return `
      <section class="action-panel result-actions">
        <div><p class="step-label">本局结果</p><h2>${escapeHtml(game.result?.title)}</h2><p>${escapeHtml(game.result?.detail)}${needsChips ? " · 有人需要先补充筹码" : ""}</p></div>
        <button id="next-hand" class="gold-button" ${state.busy || needsChips ? "disabled" : ""}>开始下一局</button>
      </section>`;
  }

  const myTurn = game.turn === game.seat;
  if (!myTurn) {
    return `
      <section class="action-panel wait-turn">
        <div class="wait-icon">···</div>
        <div><p class="step-label">等待行动</p><h2>${escapeHtml(opponent?.name)} 正在决定</h2><p>对方操作后会立即同步。</p></div>
      </section>`;
  }

  const minRaise = game.minimumRaise;
  const maxRaise = game.maxRaise;
  const clampedTarget = Math.max(minRaise, Math.min(maxRaise, state.raiseTarget || minRaise));
  state.raiseTarget = clampedTarget;
  const canRaise = maxRaise > game.currentBet;
  const callExplanation = game.toCall > 0
    ? `你已下注 ${game.streetBets[game.seat]}，补 ${game.toCall} 就能跟到 ${game.currentBet}`
    : "当前没有需要补齐的筹码，可以免费过牌";

  return `
    <section class="action-panel your-turn">
      <div class="action-heading">
        <div><p class="step-label">你的行动</p><h2>${game.toCall ? `需要补 ${game.toCall}` : "可以过牌或下注"}</h2><p>${callExplanation}</p></div>
        <div class="mini-ledger"><span>底池 <b>${game.pot}</b></span><span>你的筹码 <b>${me.stack}</b></span></div>
      </div>
      <div class="main-actions">
        <button class="action-card fold" data-action="fold" ${state.busy ? "disabled" : ""}>
          <b>弃牌</b><small>放弃本局</small>
        </button>
        ${game.toCall === 0 ? `
          <button class="action-card check" data-action="check" ${state.busy ? "disabled" : ""}>
            <b>过牌</b><small>免费继续</small>
          </button>` : `
          <button class="action-card call" data-action="call" ${state.busy ? "disabled" : ""}>
            <b>跟注 ${game.toCall}</b><small>补到 ${game.currentBet}</small>
          </button>`}
        <div class="raise-inline ${canRaise ? "" : "disabled"}">
          <input id="raise-input" type="number" min="${minRaise}" max="${maxRaise}" step="10" value="${clampedTarget}" ${!canRaise ? "disabled" : ""} aria-label="加注到多少筹码" />
          <button id="raise-submit" ${!canRaise || state.busy ? "disabled" : ""}>加注</button>
        </div>
      </div>
      ${state.error ? `<p class="error action-error">${escapeHtml(state.error)}</p>` : ""}
    </section>`;
}

function drawerContent(game, canRebuy, signed) {
  return `
    <div class="drawer-backdrop ${state.drawerOpen ? "open" : ""}" id="drawer-backdrop"></div>
    <aside class="stats-drawer ${state.drawerOpen ? "open" : ""}" aria-label="战绩与补充筹码">
      <div class="drawer-header">
        <div><p class="eyebrow">TABLE DETAILS</p><h2>战绩与筹码</h2></div>
        <button id="drawer-close" aria-label="关闭">×</button>
      </div>
      <section class="score-card">
        <div class="section-title"><h2>总积分</h2><span>当前筹码 − 累计带入</span></div>
        ${game.players.filter(Boolean).map((player, index) => `
          <div class="score-row ${index === game.seat ? "me" : ""}">
            <div>
              <b>${escapeHtml(player.name)}</b>
              <small>${index === game.seat ? "你" : "对手"} · 筹码 ${player.stack} · 带入 ${player.buyIns}</small>
              <small>${player.hands} 局 ${player.wins} 胜 · 摊牌 ${player.showdowns} 次 · 最大赢取 ${player.biggestWin}</small>
            </div>
            <strong class="${player.netScore < 0 ? "negative" : ""}">${signed(player.netScore)}<small>分</small></strong>
          </div>`).join("")}
      </section>
      <section class="rebuy-card ${canRebuy ? "" : "locked"}">
        <div class="section-title"><h2>补充筹码</h2><span>${canRebuy ? "两局之间可用" : "本局结束后可用"}</span></div>
        <p>补充会计入累计带入，不会直接增加积分。</p>
        <div class="rebuy-presets">
          <button data-rebuy="500" ${!canRebuy || state.busy ? "disabled" : ""}>+500</button>
          <button data-rebuy="1000" ${!canRebuy || state.busy ? "disabled" : ""}>+1000</button>
        </div>
        <div class="rebuy-custom">
          <input id="rebuy-input" type="number" min="10" max="100000" step="10" value="${state.rebuyAmount}" ${!canRebuy ? "disabled" : ""} aria-label="自定义补充筹码" />
          <button id="rebuy-submit" ${!canRebuy || state.busy ? "disabled" : ""}>确认补充</button>
        </div>
      </section>
      <section class="sound-card">
        <div><h2>牌桌音效</h2><p>发牌、下注、轮到你和结算时提醒。</p></div>
        <button id="sound-toggle" class="${state.soundEnabled ? "on" : ""}">${state.soundEnabled ? "已开启" : "已关闭"}</button>
      </section>
      <section class="history-card">
        <div class="section-title"><h2>最近牌局</h2><span>${game.history.length} 局</span></div>
        ${game.history.length ? game.history.map((item) => `
          <div class="history-row"><span>#${item.hand}</span><p>${escapeHtml(item.text)}<small>${escapeHtml(historyDetail(item))}</small></p></div>
        `).join("") : '<p class="empty">完成第一局后，详细结果会记录在这里。</p>'}
      </section>
    </aside>`;
}

function renderGame() {
  const game = state.game;
  const me = game.players[game.seat];
  const opponentSeat = game.seat === 0 ? 1 : 0;
  const opponent = game.players[opponentSeat];
  const board = Array.from({ length: 5 }, (_, index) => (
    game.board[index] ? card(game.board[index], false, index >= state.revealFrom) : '<div class="card-slot"></div>'
  )).join("");
  const canRebuy = game.phase === "waiting" || game.phase === "showdown";
  const signed = (value) => `${value > 0 ? "+" : ""}${value}`;
  const actingPlayer = game.turn === null ? null : game.players[game.turn];
  const isMyTurn = game.turn === game.seat;
  const turnTitle = game.phase === "waiting"
    ? "等待对方加入"
    : game.phase === "showdown"
      ? "本局已经结束"
      : isMyTurn ? "轮到你了" : `轮到 ${actingPlayer?.name}`;

  app.innerHTML = `
    <main class="game-page">
      <header class="topbar">
        <button id="home-button" class="logo"><span>♠</span> 对局</button>
        <div class="connection"><i></i> 已连接 · 房间 ${escapeHtml(game.code)}</div>
        <div class="top-actions">
          <button id="copy-link" class="outline-button">邀请</button>
          <button id="drawer-open" class="outline-button filled">战绩 · 补充</button>
        </div>
      </header>
      <div class="game-grid">
        <div class="play-column">
          <section class="table-wrap">
            <div class="poker-table">
              ${playerPanel(opponent, opponentSeat, game, true)}
              <div class="table-center">
                <div class="round-line"><span>第 ${game.handNumber || "—"} 局</span><b>${phaseNames[game.phase]}</b></div>
                <div class="board">${board}</div>
                <div class="table-focus">
                  <div class="pot-focus"><span>底池</span><strong>${game.pot}</strong></div>
                  <div class="turn-focus ${isMyTurn ? "mine" : ""}">
                    <b>${escapeHtml(turnTitle)}</b>
                    <span>${escapeHtml(game.lastAction)}</span>
                  </div>
                </div>
              </div>
              ${playerPanel(me, game.seat, game)}
            </div>
          </section>
          ${actionArea(game, me, opponent)}
        </div>
      </div>
      ${drawerContent(game, canRebuy, signed)}
    </main>`;
  state.revealFrom = game.board.length;

  document.querySelector("#copy-link").addEventListener("click", copyInvite);
  document.querySelector("#drawer-open").addEventListener("click", () => {
    state.drawerOpen = true;
    render();
  });
  const closeDrawer = () => {
    state.drawerOpen = false;
    render();
  };
  document.querySelector("#drawer-close").addEventListener("click", closeDrawer);
  document.querySelector("#drawer-backdrop").addEventListener("click", closeDrawer);
  document.querySelector("#sound-toggle").addEventListener("click", () => {
    state.soundEnabled = !state.soundEnabled;
    if (state.soundEnabled) {
      ensureAudio();
      playSound("turn");
    }
    render();
  });
  document.querySelector("#home-button").addEventListener("click", () => {
    location.href = BASE_PATH;
  });
  document.querySelector("#copy-main")?.addEventListener("click", copyInvite);
  document.querySelector("#next-hand")?.addEventListener("click", () => act("next"));
  document.querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", () => act(button.dataset.action));
  });
  const raiseInput = document.querySelector("#raise-input");
  raiseInput?.addEventListener("input", () => {
    state.raiseTarget = Number(raiseInput.value);
  });
  document.querySelector("#raise-submit")?.addEventListener("click", () => {
    act("raise", Number(document.querySelector("#raise-input").value));
  });
  document.querySelectorAll("[data-rebuy]").forEach((button) => {
    button.addEventListener("click", () => rebuy(Number(button.dataset.rebuy)));
  });
  const rebuyInput = document.querySelector("#rebuy-input");
  rebuyInput?.addEventListener("input", () => {
    state.rebuyAmount = Number(rebuyInput.value);
  });
  document.querySelector("#rebuy-submit")?.addEventListener("click", () => {
    rebuy(Number(document.querySelector("#rebuy-input").value));
  });
}

function render() {
  if (!state.roomCode) return renderLanding();
  if (!state.token || !state.game) return renderJoin();
  renderGame();
}

render();
if (state.roomCode && state.token) refresh();
setInterval(() => refresh(true), 1300);
document.addEventListener("pointerdown", ensureAudio, { once: true });
