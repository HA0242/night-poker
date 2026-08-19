const RANK_NAMES = {
  14: "A", 13: "K", 12: "Q", 11: "J", 10: "10", 9: "9", 8: "8",
  7: "7", 6: "6", 5: "5", 4: "4", 3: "3", 2: "2",
};

const HAND_NAMES = [
  "高牌", "一对", "两对", "三条", "顺子",
  "同花", "葫芦", "四条", "同花顺",
];

const STARTING_STACK = 1000;
const BLIND = 10;

function createPlayer(name, token) {
  return {
    name, token, stack: STARTING_STACK, buyIns: STARTING_STACK,
    wins: 0, hands: 0, folds: 0, showdowns: 0, showdownWins: 0,
    biggestWin: 0, cards: [], folded: false, lastSeen: Date.now(),
  };
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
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

export function createRoom(code, name, token) {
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
    updatedAt: Date.now(),
  };
}

export function joinPlayer(state, name, token) {
  state.players[1] = createPlayer(name, token);
  state.updatedAt = Date.now();
  return state.players[1];
}

export function rebuy(state, seat, amount) {
  if (!["waiting", "showdown"].includes(state.phase)) throw new Error("只能在两局之间补充筹码");
  const chips = Math.floor(Number(amount) || 0);
  if (chips < 10 || chips > 100000 || chips % 10 !== 0) {
    throw new Error("补充金额必须是 10 到 100000 之间的整十数");
  }
  const player = state.players[seat];
  player.stack += chips;
  player.buyIns = (player.buyIns ?? STARTING_STACK) + chips;
  state.lastAction = `${player.name} 补充了 ${chips} 筹码`;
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
  state.button = state.handNumber === 1 ? 0 : state.button === 0 ? 1 : 0;
  state.phase = "preflop";
  state.result = null;
  state.startingStacks = state.players.map((player) => player.stack);

  for (const player of state.players) {
    player.cards = [state.deck.pop(), state.deck.pop()];
    player.folded = false;
  }

  const blindSeat = state.button === 0 ? 1 : 0;
  state.blindSeat = blindSeat;
  const paidBlind = pay(state, blindSeat, BLIND);
  state.currentBet = paidBlind;
  state.turn = state.button;
  state.lastAction = `第 ${state.handNumber} 局开始 · ${state.players[blindSeat].name} 交盲 ${paidBlind}`;
  state.updatedAt = Date.now();
  return state;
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
  let best = [0];
  for (let a = 0; a < cards.length - 4; a += 1)
    for (let b = a + 1; b < cards.length - 3; b += 1)
      for (let c = b + 1; c < cards.length - 2; c += 1)
        for (let d = c + 1; d < cards.length - 1; d += 1)
          for (let e = d + 1; e < cards.length; e += 1) {
            const score = evaluateFive([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (compareScore(score, best) > 0) best = score;
          }
  return best;
}

function finishByFold(state, foldedSeat) {
  const winner = foldedSeat === 0 ? 1 : 0;
  const winnerPlayer = state.players[winner];
  const foldedPlayer = state.players[foldedSeat];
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
}

function showdown(state) {
  const first = evaluateSeven([...state.players[0].cards, ...state.board]);
  const second = evaluateSeven([...state.players[1].cards, ...state.board]);
  const comparison = compareScore(first, second);
  const pot = state.pot;
  let winner = null;
  let title;
  let detail;

  if (comparison === 0) {
    const half = Math.floor(pot / 2);
    state.players[0].stack += half;
    state.players[1].stack += pot - half;
    title = "平局，平分底池";
    detail = `双方都是${HAND_NAMES[first[0]]}`;
  } else {
    winner = comparison > 0 ? 0 : 1;
    const loser = winner === 0 ? 1 : 0;
    state.players[winner].stack += pot;
    state.players[winner].wins += 1;
    state.players[winner].showdownWins = (state.players[winner].showdownWins ?? 0) + 1;
    title = `${state.players[winner].name} 赢得 ${pot} 筹码`;
    detail = `${HAND_NAMES[(winner === 0 ? first : second)[0]]} 胜过${HAND_NAMES[(loser === 0 ? first : second)[0]]}`;
  }

  for (const player of state.players) {
    player.hands = (player.hands ?? 0) + 1;
    player.showdowns = (player.showdowns ?? 0) + 1;
  }
  if (winner !== null) {
    const winnerProfit = state.players[winner].stack - state.startingStacks[winner];
    state.players[winner].biggestWin = Math.max(state.players[winner].biggestWin ?? 0, winnerProfit);
  }
  state.result = { winner, title, detail };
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
    while (state.board.length < 5) state.board.push(state.deck.pop());
    showdown(state);
  }
}

function maybeAdvance(state, actor) {
  const other = actor === 0 ? 1 : 0;
  if (
    state.streetBets[0] === state.streetBets[1]
    && state.acted[0]
    && state.acted[1]
  ) {
    revealNextStreet(state);
  } else {
    state.turn = other;
  }
}

export function applyAction(state, seat, action, amount) {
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
    finishByFold(state, seat);
  } else if (action === "check") {
    if (toCall !== 0) throw new Error("对方已经下注，需要跟注或弃牌");
    state.acted[seat] = true;
    state.lastAction = `${player.name} 过牌`;
    maybeAdvance(state, seat);
  } else if (action === "call") {
    if (toCall === 0) throw new Error("当前无需跟注，可以过牌");
    const paid = pay(state, seat, toCall);
    state.acted[seat] = true;
    state.lastAction = `${player.name} 跟注 ${paid}`;
    if (player.stack === 0 && state.streetBets[seat] < state.currentBet) {
      const refund = state.currentBet - state.streetBets[seat];
      state.players[other].stack += refund;
      state.streetBets[other] -= refund;
      state.pot -= refund;
      state.currentBet = state.streetBets[seat];
    }
    maybeAdvance(state, seat);
  } else if (action === "raise") {
    const target = Math.floor(Number(amount) || 0);
    const maxTarget = state.streetBets[seat] + player.stack;
    const minTarget = Math.max(state.currentBet + state.lastRaiseSize, BLIND);
    if (target <= state.currentBet) throw new Error("加注额必须高于当前下注");
    if (target < minTarget && target !== maxTarget) throw new Error(`最少加注到 ${minTarget}`);
    if (target > maxTarget) throw new Error("筹码不足");
    const raiseSize = target - state.currentBet;
    pay(state, seat, target - state.streetBets[seat]);
    state.currentBet = state.streetBets[seat];
    if (raiseSize >= state.lastRaiseSize) state.lastRaiseSize = raiseSize;
    state.acted[seat] = true;
    state.acted[other] = false;
    state.lastAction = `${player.name} 加注到 ${state.currentBet}`;
    state.turn = other;
  } else {
    throw new Error("未知操作");
  }

  state.updatedAt = Date.now();
  return state;
}

export function publicState(state, token) {
  const seat = state.players[0].token === token ? 0 : state.players[1]?.token === token ? 1 : -1;
  if (seat === -1) throw new Error("玩家身份无效");
  const revealAll = state.phase === "showdown" && !state.players.some((player) => player?.folded);
  const toCall = state.turn === seat ? Math.max(0, state.currentBet - state.streetBets[seat]) : 0;
  const other = seat === 0 ? 1 : 0;
  const canOpponentRespond = (state.players[other]?.stack ?? 0) > 0;
  const maxRaise = state.turn === seat && canOpponentRespond
    ? state.streetBets[seat] + state.players[seat].stack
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
    history: state.history.slice(0, 12),
    players: state.players.map((player, index) => player ? {
      name: player.name,
      stack: player.stack,
      buyIns: player.buyIns ?? STARTING_STACK,
      netScore: player.stack - (player.buyIns ?? STARTING_STACK),
      wins: player.wins ?? 0,
      hands: player.hands ?? 0,
      folds: player.folds ?? 0,
      showdowns: player.showdowns ?? 0,
      showdownWins: player.showdownWins ?? 0,
      biggestWin: player.biggestWin ?? 0,
      connected: Date.now() - (player.lastSeen || 0) < 6000,
      cards: index === seat || revealAll ? player.cards : player.cards.map(() => null),
      folded: player.folded,
    } : null),
    toCall,
    maxRaise,
    minimumRaise,
  };
}

export function cardText(card) {
  return `${RANK_NAMES[card.rank]}${card.suit}`;
}
