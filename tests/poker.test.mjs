import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAction,
  checkAway,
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
} from "../poker.mjs";

function activeRoom() {
  const state = createRoom("TESTROOM", "甲", "token-a");
  joinPlayer(state, "乙", "token-b");
  return startHand(state);
}

test("庄家交小盲 5、对方交大盲 10，翻牌前由庄家先行动", () => {
  const state = activeRoom();
  assert.equal(state.button, 0);
  assert.equal(state.blindSeat, 1);
  assert.deepEqual(state.streetBets, [5, 10]);
  assert.equal(state.pot, 15);
  assert.equal(state.currentBet, 10);
  assert.equal(state.turn, state.button);
});

test("底牌只对本人可见", () => {
  const state = activeRoom();
  const first = publicState(state, "token-a");
  const second = publicState(state, "token-b");
  assert.equal(first.players[0].cards.filter(Boolean).length, 2);
  assert.equal(first.players[1].cards.filter(Boolean).length, 0);
  assert.equal(second.players[1].cards.filter(Boolean).length, 2);
  assert.equal(second.players[0].cards.filter(Boolean).length, 0);
});

test("完整推进到摊牌并保持筹码总数", () => {
  const state = activeRoom();
  applyAction(state, 0, "call");
  applyAction(state, 1, "check");
  assert.equal(state.phase, "flop");
  assert.equal(state.turn, state.blindSeat);
  for (let street = 0; street < 3; street += 1) {
    applyAction(state, 1, "check");
    applyAction(state, 0, "check");
  }
  assert.equal(state.phase, "showdown");
  assert.equal(state.board.length, 5);
  assert.equal(state.players[0].stack + state.players[1].stack, 2000);
  assert.equal(state.history.length, 1);
  assert.equal(state.history[0].cards.length, 2);
  assert.equal(state.history[0].board.length, 5);
});

test("弃牌会立即结算并记录胜局", () => {
  const state = activeRoom();
  applyAction(state, 0, "call");
  applyAction(state, 1, "fold");
  assert.equal(state.phase, "showdown");
  assert.equal(state.players[0].wins, 1);
  assert.equal(state.players[0].stack, 1010);
  assert.equal(state.players[1].folds, 1);
});

test("两局之间可以无限补充并按累计带入计算净积分", () => {
  const state = activeRoom();
  applyAction(state, 0, "call");
  applyAction(state, 1, "fold");
  rebuy(state, 1, 500);
  const view = publicState(state, "token-b");
  assert.equal(view.players[1].stack, 1490);
  assert.equal(view.players[1].buyIns, 1500);
  assert.equal(view.players[1].netScore, -10);
});

test("下一局轮换交盲玩家", () => {
  const state = activeRoom();
  applyAction(state, 0, "fold");
  applyAction(state, 0, "next");
  assert.equal(state.button, 1);
  assert.equal(state.blindSeat, 0);
  assert.deepEqual(state.streetBets, [10, 5]);
  assert.equal(state.players[1].stack, 1000, "庄家弃牌输掉小盲 5，对方净赢 5，再交新一局小盲");
  assert.equal(state.turn, 1);
});

function roomWithStacks(first, second) {
  const state = createRoom("TESTROOM", "甲", "token-a");
  joinPlayer(state, "乙", "token-b");
  state.players[0].stack = first;
  state.players[1].stack = second;
  return startHand(state);
}
const total = (state) => state.players[0].stack + state.players[1].stack;

test("盲注方交盲后已全下，庄家跟注就直接发完并结算", () => {
  const state = roomWithStacks(1000, 10);
  applyAction(state, 0, "call");
  assert.equal(state.phase, "showdown");
  assert.equal(state.board.length, 5);
  assert.equal(state.result.runout, 5);
  assert.equal(total(state), 1010);
});

test("对方已全下时不能再加注", () => {
  const state = roomWithStacks(1000, 10);
  assert.throws(() => applyAction(state, 0, "raise", 500), /全下/);
  assert.equal(publicState(state, "token-a").maxRaise, 10);
});

test("加注上限按双方较少的筹码计算", () => {
  const state = roomWithStacks(1000, 300);
  applyAction(state, 0, "raise", 1000);
  assert.equal(state.currentBet, 300);
  applyAction(state, 1, "call");
  assert.equal(state.phase, "showdown");
  assert.equal(total(state), 1300);
});

test("弃牌时未被跟注的部分退回，不计入赢得的底池", () => {
  const state = activeRoom();
  applyAction(state, 0, "raise", 1000);
  applyAction(state, 1, "fold");
  assert.equal(state.result.pot, 20);
  assert.equal(state.players[0].stack, 1010);
  assert.equal(total(state), 2000);
});

test("超时：需要跟注时弃牌，可以过牌时过牌", () => {
  const state = activeRoom();
  const online = [true, true];
  assert.equal(tickRoom(state, online, state.deadline), false);
  tickRoom(state, online, state.deadline + 1000);
  assert.equal(state.players[0].folded, true);
  assert.equal(state.deadline, null, "有人超时的一局结束后不自动开下一局");

  const other = activeRoom();
  applyAction(other, 0, "call");
  tickRoom(other, online, other.deadline + 1000);
  assert.equal(other.phase, "flop");
  assert.equal(other.players[1].folded, false);
});

test("两人都离线时停表，有人回来后重新计时", () => {
  const state = activeRoom();
  const late = state.deadline + 60_000;
  assert.equal(tickRoom(state, [false, false], late), true);
  assert.equal(state.deadline, null);
  assert.equal(state.phase, "preflop");
  tickRoom(state, [true, false], late);
  assert.equal(state.deadline, late + 30_000);
});

test("正常结束后倒计时自动开下一局，有人没筹码时不开", () => {
  const state = activeRoom();
  applyAction(state, 0, "fold");
  tickRoom(state, [true, true], state.deadline + 1000);
  assert.equal(state.handNumber, 2);
  state.players[1].stack = 0;
  state.phase = "showdown";
  state.deadline = null;
  assert.equal(tickRoom(state, [true, true]), false);
});

test("延时增加 20 秒并消耗次数", () => {
  const state = activeRoom();
  const before = state.deadline;
  extendTime(state, 0);
  assert.equal(state.deadline, before + 20_000);
  assert.equal(state.players[0].timeBank, 2);
  assert.throws(() => extendTime(state, 1), /还没轮到/);
  extendTime(state, 0);
  extendTime(state, 0);
  assert.throws(() => extendTime(state, 0), /次数不足/);
});

test("旧存档可以继续，且默认不限时", () => {
  const state = activeRoom();
  for (const key of ["turnSeconds", "seq", "events", "eventId", "seatActions", "deadline", "clockMs", "timedOut"]) delete state[key];
  for (const player of state.players) delete player.timeBank;
  migrateRoom(state);
  assert.equal(tickRoom(state, [true, true], Date.now() + 1e9), false);
  applyAction(state, 0, "call");
  applyAction(state, 1, "fold");
  setTurnSeconds(state, 0, 15);
  assert.equal(publicState(state, "token-a").turnSeconds, 15);
});

test("推送内容不泄露对手底牌", () => {
  const state = activeRoom();
  applyAction(state, 0, "raise", 40);
  const text = JSON.stringify(publicState(state, "token-b"));
  for (const card of state.players[0].cards) assert.equal(text.includes(JSON.stringify(card)), false);
  assert.equal(text.includes("token-a"), false);
});

test("随机打 3000 局，筹码守恒且不会卡住", () => {
  for (let game = 0; game < 3000; game += 1) {
    const stacks = [1 + Math.floor(Math.random() * 400), 1 + Math.floor(Math.random() * 400)];
    const state = roomWithStacks(...stacks);
    let steps = 0;
    while (state.phase !== "showdown") {
      assert.ok((steps += 1) < 200, "牌局没有结束");
      const seat = state.turn;
      assert.ok(state.players[seat].stack > 0, "没筹码的玩家不该再行动");
      const view = publicState(state, seat ? "token-b" : "token-a");
      const roll = Math.random();
      if (view.maxRaise > view.currentBet && roll < 0.35) {
        const span = view.maxRaise - view.minimumRaise;
        applyAction(state, seat, "raise", view.minimumRaise + Math.floor(Math.random() * (span + 1)));
      } else if (view.toCall) applyAction(state, seat, roll > 0.9 ? "fold" : "call");
      else applyAction(state, seat, "check");
      assert.ok(state.players.every((player) => player.stack >= 0));
    }
    assert.equal(total(state), stacks[0] + stacks[1]);
  }
});

test("筹码不够交盲时直接发完公共牌，多交的盲注退回", () => {
  for (const [button, big, matched] of [[3, 1000, 3], [5, 1000, 5], [1000, 4, 4], [2, 3, 2]]) {
    const state = roomWithStacks(button, big);
    assert.equal(state.phase, "showdown");
    assert.equal(state.result.pot, matched * 2);
    assert.equal(total(state), button + big);
  }
  const state = roomWithStacks(1000, 7);
  assert.equal(state.phase, "preflop");
  assert.equal(publicState(state, "token-a").toCall, 2);
});

test("离线满 60 秒站起并结束游戏，底池归在线的一方", () => {
  const state = activeRoom();
  const now = Date.now();
  state.players[0].graceUntil = 0;
  state.players[0].lastSeen = now - 59_000;
  assert.equal(checkAway(state, [false, true], now), false);
  assert.equal(checkAway(state, [false, true], now + 1000), true);
  assert.deepEqual(state.ended, { seat: 0, reason: "away", at: now + 1000 });
  assert.equal(state.phase, "showdown");
  assert.equal(state.result.winner, 1);
  assert.deepEqual(state.players.map((player) => player.stack), [995, 1005]);
  assert.equal(state.deadline, null);
  assert.equal(tickRoom(state, [true, true], now + 100_000), false);
  assert.throws(() => applyAction(state, 1, "next"), /已经结束/);
  assert.throws(() => rebuy(state, 1, 500), /已经结束/);
  assert.throws(() => setTurnSeconds(state, 1, 15), /已经结束/);
  assert.equal(checkAway(state, [false, false], now + 200_000), false);
});

test("离线一方多下的、对方没跟的筹码先退回", () => {
  const state = activeRoom();
  applyAction(state, 0, "raise", 1000);
  state.players[0].graceUntil = 0;
  state.players[0].lastSeen = 0;
  checkAway(state, [false, true]);
  assert.deepEqual(state.players.map((player) => player.stack), [990, 1010]);
});

test("两人都离线时本局作废，筹码退回且不亮底牌", () => {
  const state = activeRoom();
  applyAction(state, 0, "raise", 200);
  for (const player of state.players) player.lastSeen = 0;
  assert.equal(checkAway(state, [false, false]), true);
  assert.deepEqual(state.players.map((player) => player.stack), [1000, 1000]);
  assert.equal(state.ended.seat, null);
  assert.equal(publicState(state, "token-a").players[1].cards.some(Boolean), false);
});

test("对方入座时房主不在，有 5 分钟回来；回来过就恢复 60 秒", () => {
  const state = activeRoom();
  const now = Date.now();
  state.players[0].lastSeen = now - 600_000;
  assert.equal(checkAway(state, [false, true], now + 200_000), false);
  assert.equal(checkAway(state, [false, true], now + 301_000), true);
  const returned = activeRoom();
  checkAway(returned, [true, true], now);
  returned.players[0].lastSeen = now;
  assert.equal(checkAway(returned, [false, true], now + 60_000), true);
});

test("主动离开：本局按弃牌算，两人都走后解散", () => {
  const state = activeRoom();
  const now = Date.now();
  applyAction(state, 0, "raise", 300);
  leaveTable(state, 0, now);
  assert.equal(state.ended.reason, "left");
  assert.deepEqual(state.players.map((player) => player.stack), [990, 1010]);
  assert.equal(shouldDissolve(state, [true, true], now), false);
  assert.equal(shouldDissolve(state, [true, false], now), true);
  assert.equal(shouldDissolve(state, [true, true], now + 600_000), true);
  leaveTable(state, 1, now);
  assert.equal(shouldDissolve(state, [true, true], now), true);
});

test("等人时：房主取消立即解散，离开满 30 分钟解散，在线则一直保留", () => {
  const now = Date.now();
  const state = createRoom("TESTROOM", "甲", "token-a");
  state.players[0].lastSeen = now;
  assert.equal(checkAway(state, [false, false], now + 120_000), false);
  assert.equal(shouldDissolve(state, [false, false], now + 1_790_000), false);
  assert.equal(shouldDissolve(state, [false, false], now + 1_800_000), true);
  assert.equal(shouldDissolve(state, [true, false], now + 9_000_000), false);
  leaveTable(state, 0, now);
  assert.equal(shouldDissolve(state, [true, false], now), true);
});

test("进行中的牌局不会被解散", () => {
  assert.equal(shouldDissolve(activeRoom(), [false, false]), false);
});

test("两局之间离线也会结束，保留上一局结果", () => {
  const state = activeRoom();
  applyAction(state, 0, "fold");
  const { result } = state;
  state.players[1].lastSeen = 0;
  assert.equal(checkAway(state, [true, false]), true);
  assert.equal(state.result, result);
  assert.deepEqual(state.players.map((player) => player.stack), [995, 1005]);
});

test("可以下注非整十的金额", () => {
  const state = activeRoom();
  applyAction(state, 0, "raise", 73);
  assert.equal(state.currentBet, 73);
});
