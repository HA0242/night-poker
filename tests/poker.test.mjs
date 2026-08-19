import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAction,
  createRoom,
  joinPlayer,
  publicState,
  rebuy,
  startHand,
} from "../poker.mjs";

function activeRoom() {
  const state = createRoom("TESTROOM", "甲", "token-a");
  joinPlayer(state, "乙", "token-b");
  return startHand(state);
}

test("盲注位交 10，但翻牌前由庄位先行动", () => {
  const state = activeRoom();
  assert.equal(state.button, 0);
  assert.equal(state.blindSeat, 1);
  assert.deepEqual(state.streetBets, [0, 10]);
  assert.equal(state.pot, 10);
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
  assert.deepEqual(state.streetBets, [10, 0]);
  assert.equal(state.turn, 1);
});
