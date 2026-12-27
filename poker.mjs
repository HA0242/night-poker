import { randomInt } from "node:crypto";

const RANK_NAMES = {
  14: "A", 13: "K", 12: "Q", 11: "J", 10: "10", 9: "9", 8: "8",
  7: "7", 6: "6", 5: "5", 4: "4", 3: "3", 2: "2",
};

const STARTING_STACK = 1000;
const SMALL_BLIND = 5; // 庄家交
const BLIND = 10; // 大盲，非庄家交，也是最小下注额
const DEFAULT_TURN_SECONDS = 30;
export const TURN_OPTIONS = [0, 15, 30, 60];
const EXTEND_MS = 20_000;
const MAX_TIME_BANK = 3;
const TIME_BANK_REFILL_HANDS = 10;
const NEXT_HAND_MS = 9_000;
const RUNOUT_CARD_MS = 1_100;
const TIMEOUT_GRACE_MS = 400;
export const AWAY_LIMIT_MS = 60_000; // 离线这么久就站起，游戏结束
export const HOST_GRACE_MS = 5 * 60_000; // 对方入座时房主可能还在别的 App 里发链接，多给些时间回来
export const WAITING_LIMIT_MS = 30 * 60_000; // 没人入座且房主不在，这么久后解散
export const ENDED_LIMIT_MS = 10 * 60_000; // 游戏结束后最多保留这么久

function createPlayer(name, token) {
  return {
    name, token, stack: STARTING_STACK, buyIns: STARTING_STACK,
    wins: 0, hands: 0, folds: 0, showdowns: 0, showdownWins: 0,
    biggestWin: 0, cards: [], folded: false, timeBank: MAX_TIME_BANK, lastSeen: Date.now(),
  };
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function createDeck() {
  const deck = [];
  for (const suit of ["♠", "♥", "♦", "♣"]) {
    for (let rank = 2; rank <= 14; rank += 1) deck.push({ rank, suit });
  }
  return shuffle(deck);
}

export function cleanTurnSeconds(value) {
  const seconds = Number(value);
  return TURN_OPTIONS.includes(seconds) ? seconds : DEFAULT_TURN_SECONDS;
}

// 补齐旧版存档缺少的字段。旧房间建立时没有倒计时，保持不限时，可在两局之间手动开启。
export function migrateRoom(state) {
  state.turnSeconds ??= 0;
  state.seq ??= 0;
  state.eventId ??= 0;
  state.events ??= [];
  state.seatActions ??= ["", ""];
  state.timedOut ??= false;
  state.ended ??= null;
  state.deadline = null;
  state.clockMs = 0;
  for (const player of state.players) if (player) player.timeBank ??= MAX_TIME_BANK;
  return state;
}

function emit(state, type, seat = null, amount = 0) {
  state.eventId += 1;
  state.events.push({ id: state.eventId, type, seat, amount });
  if (state.events.length > 24) state.events.splice(0, state.events.length - 24);
}

function setClock(state, ms, now = Date.now()) {
  state.clockMs = ms;
  state.deadline = ms ? now + ms : null;
}

function isPlaying(state) {
  return state.phase !== "waiting" && state.phase !== "showdown";
}

function armClock(state, now = Date.now()) {
  if (state.ended) {
    setClock(state, 0, now);
  } else if (isPlaying(state)) {
    setClock(state, state.turnSeconds * 1000, now);
  } else if (
    state.phase === "showdown" && state.turnSeconds && !state.timedOut
    && state.players.every((player) => player.stack > 0)
  ) {
    setClock(state, NEXT_HAND_MS + (state.result?.runout ?? 0) * RUNOUT_CARD_MS, now);
  } else {
    setClock(state, 0, now);
  }
}

// 由服务器定时调用。两人都离线时停表，有人回来后重新计时。返回状态是否有变化。
export function tickRoom(state, connected, now = Date.now()) {
  if (!state.players[1] || !state.turnSeconds || state.ended) return false;
  const holding = isPlaying(state)
    ? !connected.some(Boolean)
    : !connected.every(Boolean);
  if (holding) {
    if (state.deadline === null) return false;
    setClock(state, 0);
    return true;
  }
  if (state.deadline === null) {
    armClock(state, now);
    return state.deadline !== null;
  }
  if (now < state.deadline + TIMEOUT_GRACE_MS) return false;
  if (state.phase === "showdown") {
    startHand(state);
    return true;
  }
  const seat = state.turn;
  const free = state.currentBet <= state.streetBets[seat];
  state.timedOut = true;
  emit(state, "timeout", seat);
  applyAction(state, seat, free ? "check" : "fold");
  if (isPlaying(state)) state.lastAction = `${state.players[seat].name} 超时，自动过牌`;
  else if (state.result && !free) state.result.detail = `${state.players[seat].name} 超时，自动弃牌`;
  return true;
}

function assertOpen(state) {
  if (state.ended) throw new Error("游戏已经结束，不能再操作");
}

// 有人站起，游戏结束。award 为 true 时没打完的这局归对方，否则作废退回。
function standUp(state, seat, reason, award, now) {
  const other = seat === 0 ? 1 : 0;
  if (isPlaying(state) && award) {
    // 对方还没跟的那部分先退回，只输掉已经对等投入的筹码。
    const uncalled = Math.max(0, state.streetBets[seat] - state.streetBets[other]);
    state.players[seat].stack += uncalled;
    state.streetBets[seat] -= uncalled;
    state.pot -= uncalled;
    state.players[seat].folded = true;
    finishByFold(state, seat);
    state.result.detail = `${state.players[seat].name} ${reason === "left" ? "离开" : "离线"}，本局按弃牌算`;
  } else if (isPlaying(state)) {
    state.players.forEach((player, index) => { player.stack = state.startingStacks[index]; });
    state.pot = 0;
    state.streetBets = [0, 0];
    state.currentBet = 0;
    state.phase = "showdown";
    state.turn = null;
    state.result = { winner: null, void: true, title: "本局作废", detail: "两人都离线，筹码已退回", pot: 0 };
  }
  state.ended = { seat: award ? seat : null, reason, at: now };
  state.lastAction = "游戏结束";
  state.seq += 1;
  emit(state, "leave", seat);
  armClock(state, now);
  state.updatedAt = now;
}

// 由服务器定时调用。有人离线太久就站起，返回状态是否有变化。
export function checkAway(state, connected, now = Date.now()) {
  if (!state.players[1] || state.ended) return false;
  state.players.forEach((player, seat) => { if (connected[seat]) player.graceUntil = 0; });
  const gone = state.players.findIndex((player, seat) => !connected[seat]
    && now >= Math.max((player.lastSeen || 0) + AWAY_LIMIT_MS, player.graceUntil || 0));
  if (gone === -1) return false;
  standUp(state, gone, "away", connected[gone === 0 ? 1 : 0], now);
  return true;
}

// 主动离开。还没人入座时由服务器直接解散房间。
export function leaveTable(state, seat, now = Date.now()) {
  if (state.players[1] && !state.ended) standUp(state, seat, "left", true, now);
  state.players[seat].left = true;
  return state;
}

// 房间是否该解散：等人太久且房主不在、游戏结束后两人都走了，或结束太久。
export function shouldDissolve(state, connected, now = Date.now()) {
  const [host] = state.players;
  if (!state.players[1]) return host.left || (!connected[0] && now - (host.lastSeen || 0) >= WAITING_LIMIT_MS);
  if (!state.ended) return false;
  return now - state.ended.at >= ENDED_LIMIT_MS
    || state.players.every((player, seat) => player.left || !connected[seat]);
}

export function extendTime(state, seat, now = Date.now()) {
  if (!isPlaying(state) || state.turn !== seat) throw new Error("还没轮到你");
  if (state.deadline === null) throw new Error("本桌不限时，无需延时");
  const player = state.players[seat];
  if (player.timeBank <= 0) throw new Error("延时次数不足");
  player.timeBank -= 1;
  state.deadline = Math.max(state.deadline, now) + EXTEND_MS;
  state.clockMs = Math.max(state.clockMs, state.deadline - now);
  emit(state, "extend", seat);
  return state;
}

export function setTurnSeconds(state, seat, value) {
  assertOpen(state);
  if (isPlaying(state)) throw new Error("只能在两局之间修改倒计时");
  if (!TURN_OPTIONS.includes(value)) throw new Error("倒计时选项必须是 0、15、30 或 60 秒");
  state.turnSeconds = value;
  state.lastAction = `${state.players[seat].name} 把倒计时改为${value ? ` ${value} 秒` : "不限时"}`;
  armClock(state);
  state.updatedAt = Date.now();
  return state;
}

export function createRoom(code, name, token, turnSeconds = DEFAULT_TURN_SECONDS) {
  return {
    code,
    players: [
      createPlayer(name, token),
      null,
    ],
    deck: [],
    board: [],
    pot: 0,
    button: 0,
    blindSeat: null,
    turn: null,
    phase: "waiting",
    currentBet: 0,
    lastRaiseSize: BLIND,
    streetBets: [0, 0],
    acted: [false, false],
    startingStacks: [STARTING_STACK, STARTING_STACK],
    handNumber: 0,
    lastAction: "等待另一位玩家加入",
    result: null,
    history: [],
    turnSeconds,
    deadline: null,
    clockMs: 0,
    seq: 0,
    eventId: 0,
    events: [],
    seatActions: ["", ""],
    timedOut: false,
    ended: null,
    updatedAt: Date.now(),
  };
}

export function joinPlayer(state, name, token) {
  state.players[1] = createPlayer(name, token);
  state.players[0].graceUntil = Date.now() + HOST_GRACE_MS;
  state.updatedAt = Date.now();
  return state.players[1];
}

export function rebuy(state, seat, amount) {
  assertOpen(state);
  if (!["waiting", "showdown"].includes(state.phase)) throw new Error("只能在两局之间补充筹码");
  const chips = Math.floor(Number(amount) || 0);
  if (chips < 10 || chips > 100000 || chips % 10 !== 0) {
    throw new Error("补充金额必须是 10 到 100000 之间的整十数");
  }
  const player = state.players[seat];
  player.stack += chips;
  player.buyIns = (player.buyIns ?? STARTING_STACK) + chips;
  state.lastAction = `${player.name} 补充了 ${chips} 筹码`;
  emit(state, "rebuy", seat, chips);
  if (state.phase === "showdown") armClock(state);
  state.updatedAt = Date.now();
  return state;
}

function pay(state, seat, chips) {
  const player = state.players[seat];
  const paid = Math.min(player.stack, Math.max(0, chips));
  player.stack -= paid;
  state.streetBets[seat] += paid;
  state.pot += paid;
  return paid;
}

export function startHand(state) {
  if (!state.players[1]) return state;
  if (state.players[0].stack === 0 || state.players[1].stack === 0) {
    throw new Error("有玩家筹码不足，请先补充筹码");
  }

  state.deck = createDeck();
  state.board = [];
  state.pot = 0;
  state.currentBet = 0;
  state.lastRaiseSize = BLIND;
  state.streetBets = [0, 0];
  state.acted = [false, false];
  state.handNumber += 1;
  state.seq += 1;
  state.seatActions = ["", ""];
  state.timedOut = false;
  state.button = state.handNumber === 1 ? 0 : state.button === 0 ? 1 : 0;
  state.phase = "preflop";
  state.result = null;
  state.startingStacks = state.players.map((player) => player.stack);

  for (const player of state.players) {
    player.cards = [state.deck.pop(), state.deck.pop()];
    player.folded = false;
    if (state.handNumber > 1 && state.handNumber % TIME_BANK_REFILL_HANDS === 1) {
      player.timeBank = Math.min(MAX_TIME_BANK, player.timeBank + 1);
    }
  }

  const blindSeat = state.button === 0 ? 1 : 0;
  state.blindSeat = blindSeat;
  const paidSmall = pay(state, state.button, SMALL_BLIND);
  const paidBlind = pay(state, blindSeat, BLIND);
  state.currentBet = Math.max(paidSmall, paidBlind);
  state.turn = state.button;
  state.lastAction = `第 ${state.handNumber} 局开始 · 小盲 ${paidSmall}，大盲 ${paidBlind}`;
  state.seatActions[state.button] = `小盲 ${paidSmall}`;
  state.seatActions[blindSeat] = `大盲 ${paidBlind}`;
  emit(state, "hand", blindSeat, paidBlind);
  settleShortBlind(state);
  armClock(state);
  state.updatedAt = Date.now();
  return state;
}

// 筹码不够交盲时，发牌就等于全下。对方不需要再行动的话，退回多交的部分并直接发完公共牌。
function settleShortBlind(state) {
  const matched = Math.min(...state.streetBets);
  const covered = state.players.some((player, seat) => player.stack === 0 && state.streetBets[seat] === matched);
  if (!covered) return;
  state.players.forEach((player, seat) => {
    const refund = state.streetBets[seat] - matched;
    player.stack += refund;
    state.pot -= refund;
    state.streetBets[seat] = matched;
  });
  revealNextStreet(state);
}

function straightHigh(ranks) {
  const unique = [...new Set(ranks)].sort((a, b) => b - a);
  if (unique.includes(14)) unique.push(1);
  for (let i = 0; i <= unique.length - 5; i += 1) {
    if (unique[i] - unique[i + 4] === 4) return unique[i];
  }
  return 0;
}

function evaluateFive(cards) {
  const ranks = cards.map((card) => card.rank).sort((a, b) => b - a);
  const counts = new Map();
  ranks.forEach((rank) => counts.set(rank, (counts.get(rank) ?? 0) + 1));
  const groups = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || b[0] - a[0],
  );
  const flush = cards.every((card) => card.suit === cards[0].suit);
  const straight = straightHigh(ranks);

  if (flush && straight) return [8, straight];
  if (groups[0][1] === 4) {
    return [7, groups[0][0], groups.find((group) => group[1] === 1)[0]];
  }
  if (groups[0][1] === 3 && groups[1][1] === 2) {
    return [6, groups[0][0], groups[1][0]];
  }
  if (flush) return [5, ...ranks];
  if (straight) return [4, straight];
  if (groups[0][1] === 3) {
    return [
      3,
      groups[0][0],
      ...groups.filter((group) => group[1] === 1).map((group) => group[0]).sort((a, b) => b - a),
    ];
  }
  const pairs = groups.filter((group) => group[1] === 2).map((group) => group[0]).sort((a, b) => b - a);
  if (pairs.length >= 2) {
    return [2, pairs[0], pairs[1], groups.find((group) => group[1] === 1)[0]];
  }
  if (pairs.length === 1) {
    return [
      1,
      pairs[0],
      ...groups.filter((group) => group[1] === 1).map((group) => group[0]).sort((a, b) => b - a),
    ];
  }
  return [0, ...ranks];
}

function compareScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  }
  return 0;
}

function evaluateSeven(cards) {
  let best = { score: [-1], cards: [] };
  for (let a = 0; a < cards.length - 4; a += 1)
    for (let b = a + 1; b < cards.length - 3; b += 1)
      for (let c = b + 1; c < cards.length - 2; c += 1)
        for (let d = c + 1; d < cards.length - 1; d += 1)
          for (let e = d + 1; e < cards.length; e += 1) {
            const five = [cards[a], cards[b], cards[c], cards[d], cards[e]];
            const score = evaluateFive(five);
            if (compareScore(score, best.score) > 0) best = { score, cards: five };
          }
  return best;
}

export function describeScore(score) {
  const [kind, a, b] = score;
  const first = RANK_NAMES[a];
  const second = RANK_NAMES[b];
  return [
    `高牌 ${first}`, `一对 ${first}`, `两对 ${first} 和 ${second}`, `三条 ${first}`,
    `顺子，${first} 高`, `同花，${first} 高`, `葫芦 ${first} 带 ${second}`,
    `四条 ${first}`, a === 14 ? "皇家同花顺" : `同花顺，${first} 高`,
  ][kind];
}

// 只根据玩家自己能看到的牌给出牌型，不涉及对手底牌。
function handHint(cards, board) {
  if (cards.length !== 2) return "";
  if (board.length >= 3) return describeScore(evaluateSeven([...cards, ...board]).score);
  const [high, low] = [...cards].sort((x, y) => y.rank - x.rank);
  const names = `${RANK_NAMES[high.rank]}${RANK_NAMES[low.rank]}`;
  if (high.rank === low.rank) return `口袋对 ${RANK_NAMES[high.rank]}`;
  const gap = high.rank === 14 && low.rank <= 5 ? low.rank - 1 : high.rank - low.rank;
  return `${names} ${high.suit === low.suit ? "同花" : "杂色"}${gap === 1 ? "连牌" : ""}`;
}

function finishByFold(state, foldedSeat) {
  const winner = foldedSeat === 0 ? 1 : 0;
  const winnerPlayer = state.players[winner];
  const foldedPlayer = state.players[foldedSeat];
  // 对方没有跟的那部分下注先退回，不算进赢得的底池。
  const uncalled = Math.max(0, state.streetBets[winner] - state.streetBets[foldedSeat]);
  winnerPlayer.stack += uncalled;
  state.pot -= uncalled;
  const pot = state.pot;
  winnerPlayer.stack += pot;
  winnerPlayer.wins += 1;
  winnerPlayer.hands = (winnerPlayer.hands ?? 0) + 1;
  foldedPlayer.hands = (foldedPlayer.hands ?? 0) + 1;
  foldedPlayer.folds = (foldedPlayer.folds ?? 0) + 1;
  const winnerProfit = winnerPlayer.stack - state.startingStacks[winner];
  winnerPlayer.biggestWin = Math.max(winnerPlayer.biggestWin ?? 0, winnerProfit);
  state.result = {
    winner,
    title: `${winnerPlayer.name} 赢得 ${pot} 筹码`,
    detail: `${foldedPlayer.name} 弃牌`,
    pot,
  };
  state.history.unshift({
    hand: state.handNumber,
    text: `${winnerPlayer.name} +${winnerProfit} · ${foldedPlayer.name} ${state.players[foldedSeat].stack - state.startingStacks[foldedSeat]}（弃牌）`,
    pot, winner, detail: state.result.detail, board: [...state.board], cards: null,
    at: new Date().toISOString(),
  });
  state.history = state.history.slice(0, 30);
  state.phase = "showdown";
  state.turn = null;
  state.lastAction = state.result.title;
  emit(state, "win", winner, winnerProfit);
}

function showdown(state, runout = 0) {
  const hands = state.players.map((player) => evaluateSeven([...player.cards, ...state.board]));
  const [first, second] = hands.map((hand) => hand.score);
  const stacksBefore = state.players.map((player) => player.stack);
  const comparison = compareScore(first, second);
  const pot = state.pot;
  let winner = null;
  let title;
  let detail;

  if (comparison === 0) {
    // 除不尽的一枚给盲注位（翻牌后先行动的一方）。
    const half = Math.floor(pot / 2);
    state.players[state.button].stack += half;
    state.players[state.blindSeat].stack += pot - half;
    title = "平局，平分底池";
    detail = `双方都是${describeScore(first)}`;
  } else {
    winner = comparison > 0 ? 0 : 1;
    const loser = winner === 0 ? 1 : 0;
    state.players[winner].stack += pot;
    state.players[winner].wins += 1;
    state.players[winner].showdownWins = (state.players[winner].showdownWins ?? 0) + 1;
    title = `${state.players[winner].name} 赢得 ${pot} 筹码`;
    const winning = describeScore(hands[winner].score);
    const losing = describeScore(hands[loser].score);
    detail = winning === losing ? `双方都是${winning}，踢脚牌更大` : `${winning} 胜过 ${losing}`;
  }

  for (const player of state.players) {
    player.hands = (player.hands ?? 0) + 1;
    player.showdowns = (player.showdowns ?? 0) + 1;
  }
  if (winner !== null) {
    const winnerProfit = state.players[winner].stack - state.startingStacks[winner];
    state.players[winner].biggestWin = Math.max(state.players[winner].biggestWin ?? 0, winnerProfit);
  }
  state.result = {
    winner, title, detail, pot, runout, stacksBefore,
    best: hands.map((hand) => hand.cards),
    handNames: hands.map((hand) => describeScore(hand.score)),
  };
  const winnerProfit = winner === null ? 0 : state.players[winner].stack - state.startingStacks[winner];
  const changes = state.players.map((player, seat) => player.stack - state.startingStacks[seat]);
  state.history.unshift({
    hand: state.handNumber,
    text: winner === null
      ? `平局 · ${detail}`
      : `${state.players[winner].name} +${winnerProfit} · ${state.players[winner === 0 ? 1 : 0].name} ${changes[winner === 0 ? 1 : 0]} · ${detail}`,
    pot, winner, detail, board: [...state.board],
    cards: state.players.map((player) => [...player.cards]),
    at: new Date().toISOString(),
  });
  state.history = state.history.slice(0, 30);
  state.phase = "showdown";
  state.turn = null;
  state.lastAction = title;
  emit(state, winner === null ? "tie" : "win", winner, winnerProfit);
}

function revealNextStreet(state) {
  state.streetBets = [0, 0];
  state.currentBet = 0;
  state.lastRaiseSize = BLIND;
  state.acted = [false, false];
  state.turn = state.button === 0 ? 1 : 0;

  if (state.phase === "preflop") {
    state.board.push(state.deck.pop(), state.deck.pop(), state.deck.pop());
    state.phase = "flop";
    state.lastAction = "翻牌已发出";
  } else if (state.phase === "flop") {
    state.board.push(state.deck.pop());
    state.phase = "turn";
    state.lastAction = "转牌已发出";
  } else if (state.phase === "turn") {
    state.board.push(state.deck.pop());
    state.phase = "river";
    state.lastAction = "河牌已发出";
  } else {
    showdown(state);
    return;
  }

  if (state.players[0].stack === 0 || state.players[1].stack === 0) {
    const before = { flop: 0, turn: 3, river: 4 }[state.phase];
    while (state.board.length < 5) state.board.push(state.deck.pop());
    showdown(state, 5 - before);
    return;
  }
  emit(state, "street", null, state.board.length);
}

function maybeAdvance(state, actor) {
  const other = actor === 0 ? 1 : 0;
  if (
    state.streetBets[0] === state.streetBets[1]
    // 有人已全下时，下注补齐就直接发完公共牌，不再让没筹码的一方行动。
    && (state.acted.every(Boolean) || state.players.some((player) => player.stack === 0))
  ) {
    revealNextStreet(state);
  } else {
    state.turn = other;
  }
}

export function applyAction(state, seat, action, amount) {
  assertOpen(state);
  if (action === "next") {
    if (state.phase !== "showdown") throw new Error("本局还没有结束");
    return startHand(state);
  }
  if (state.phase === "waiting" || state.phase === "showdown") {
    throw new Error("当前不能进行这个操作");
  }
  if (state.turn !== seat) throw new Error("还没轮到你");

  const player = state.players[seat];
  const other = seat === 0 ? 1 : 0;
  const toCall = Math.max(0, state.currentBet - state.streetBets[seat]);

  if (action === "fold") {
    player.folded = true;
    state.seatActions[seat] = "弃牌";
    emit(state, "fold", seat);
    finishByFold(state, seat);
  } else if (action === "check") {
    if (toCall !== 0) throw new Error("对方已经下注，需要跟注或弃牌");
    state.acted[seat] = true;
    state.lastAction = `${player.name} 过牌`;
    state.seatActions[seat] = "过牌";
    emit(state, "check", seat);
    maybeAdvance(state, seat);
  } else if (action === "call") {
    if (toCall === 0) throw new Error("当前无需跟注，可以过牌");
    const paid = pay(state, seat, toCall);
    state.acted[seat] = true;
    state.lastAction = `${player.name} 跟注 ${paid}`;
    state.seatActions[seat] = player.stack === 0 ? `全下跟注 ${paid}` : `跟注 ${paid}`;
    emit(state, player.stack === 0 ? "allin" : "call", seat, paid);
    if (player.stack === 0 && state.streetBets[seat] < state.currentBet) {
      const refund = state.currentBet - state.streetBets[seat];
      state.players[other].stack += refund;
      state.streetBets[other] -= refund;
      state.pot -= refund;
      state.currentBet = state.streetBets[seat];
    }
    maybeAdvance(state, seat);
  } else if (action === "raise") {
    if (state.players[other].stack === 0) throw new Error("对方已全下，不能再加注");
    const requested = Math.floor(Number(amount) || 0);
    const ownTotal = state.streetBets[seat] + player.stack;
    if (requested > ownTotal) throw new Error("筹码不足");
    // 超过对方全部筹码的部分没有意义，直接按对方能跟的上限算。
    const maxTarget = Math.min(ownTotal, state.streetBets[other] + state.players[other].stack);
    const target = Math.min(requested, maxTarget);
    const minTarget = Math.max(state.currentBet + state.lastRaiseSize, BLIND);
    if (target <= state.currentBet) throw new Error("加注额必须高于当前下注");
    if (target < minTarget && target !== maxTarget) throw new Error(`最少加注到 ${minTarget}`);
    const opening = state.currentBet === 0;
    const raiseSize = target - state.currentBet;
    pay(state, seat, target - state.streetBets[seat]);
    state.currentBet = state.streetBets[seat];
    if (raiseSize >= state.lastRaiseSize) state.lastRaiseSize = raiseSize;
    state.acted[seat] = true;
    state.acted[other] = false;
    const allIn = target === maxTarget;
    const label = `${allIn ? "全下" : opening ? "下注" : "加注到"} ${target}`;
    state.lastAction = `${player.name} ${label}`;
    state.seatActions[seat] = label;
    emit(state, allIn ? "allin" : "raise", seat, target);
    state.turn = other;
  } else {
    throw new Error("未知操作");
  }

  state.seq += 1;
  armClock(state);
  state.updatedAt = Date.now();
  return state;
}

export function publicState(state, token, connected = [false, false], now = Date.now()) {
  const seat = state.players[0].token === token ? 0 : state.players[1]?.token === token ? 1 : -1;
  if (seat === -1) throw new Error("玩家身份无效");
  const revealAll = state.phase === "showdown" && !state.result?.void && !state.players.some((player) => player?.folded);
  const toCall = state.turn === seat ? Math.max(0, state.currentBet - state.streetBets[seat]) : 0;
  const other = seat === 0 ? 1 : 0;
  const canOpponentRespond = (state.players[other]?.stack ?? 0) > 0;
  const maxRaise = state.turn === seat && canOpponentRespond
    ? Math.min(
      state.streetBets[seat] + state.players[seat].stack,
      state.streetBets[other] + state.players[other].stack,
    )
    : state.currentBet;
  const minimumRaise = Math.min(maxRaise, Math.max(state.currentBet + (state.lastRaiseSize || BLIND), BLIND));

  return {
    code: state.code,
    seat,
    phase: state.phase,
    board: state.board,
    pot: state.pot,
    button: state.button,
    blindSeat: state.blindSeat,
    turn: state.turn,
    currentBet: state.currentBet,
    streetBets: state.streetBets,
    handNumber: state.handNumber,
    lastAction: state.lastAction,
    result: state.result,
    ended: state.ended,
    history: state.history.slice(0, 12),
    seq: state.seq,
    events: state.events,
    seatActions: state.seatActions,
    turnSeconds: state.turnSeconds,
    clockMs: state.clockMs,
    remainingMs: state.deadline === null ? null : Math.max(0, state.deadline - now),
    hint: handHint(state.players[seat].cards, state.board),
    players: state.players.map((player, index) => player ? {
      name: player.name,
      stack: player.stack,
      buyIns: player.buyIns ?? STARTING_STACK,
      // 局中按开局时的筹码算，已下注但还没分出胜负的部分不算输。
      netScore: (isPlaying(state) ? state.startingStacks[index] : player.stack)
        - (player.buyIns ?? STARTING_STACK),
      wins: player.wins ?? 0,
      hands: player.hands ?? 0,
      folds: player.folds ?? 0,
      showdowns: player.showdowns ?? 0,
      showdownWins: player.showdownWins ?? 0,
      biggestWin: player.biggestWin ?? 0,
      connected: connected[index],
      timeBank: player.timeBank,
      cards: index === seat || revealAll ? player.cards : player.cards.map(() => null),
      folded: player.folded,
    } : null),
    toCall,
    maxRaise,
    minimumRaise,
  };
}
