import assert from "node:assert";
import {
  createRoomState, addPlayer, applyAction, viewFor, judge, startError, sha256Hex
} from "../src/worker.js";

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log("ok -", name);
}

function makeRoom(n = 6, hostPlays = true) {
  const state = createRoomState({
    code: "123456", hostTokenHash: "hosthash", hostName: "ホスト", hostPlays, now: Date.now()
  });
  const names = ["A", "B", "C", "D", "E", "F", "G", "H"];
  const start = hostPlays ? 1 : 0;
  for (let i = start; i < n; i++) {
    const r = addPlayer(state, names[i], "hash" + i);
    assert(!r.error, r.error);
  }
  return state;
}
const host = state => ({ isHost: true, playerId: state.players.find(p => p.isHostPlayer)?.id || null });
const actor = p => ({ isHost: false, playerId: p.id });
function setRoles(state, roles) {
  state.players.forEach((p, i) => { p.role = roles[i]; });
  const lovers = state.players.filter(p => p.role === "恋人");
  for (let i = 0; i + 1 < lovers.length; i += 2) {
    lovers[i].loverId = lovers[i + 1].id;
    lovers[i + 1].loverId = lovers[i].id;
  }
}

// 1. 参加・重複名・満員・開始検証
ok("join validation", () => {
  const s = makeRoom(4);
  assert(addPlayer(s, "B", "x").error); // 重複
  assert(addPlayer(s, "  ", "x").error);
  assert.strictEqual(startError(s), ""); // 4人おすすめ配役で開始可
  const s2 = makeRoom(3);
  assert(startError(s2).includes("4人以上"));
  // 恋人奇数
  applyAction(s, host(s), { type: "updateSettings", roles: { "市民": 1, "人狼": 1, "恋人": 1, "占い師": 1 } });
  assert(startError(s).includes("恋人は偶数"));
  // 決着済み配役
  applyAction(s, host(s), { type: "updateSettings", roles: { "人狼": 2, "市民": 1, "妖狐": 1 } });
  assert(startError(s).includes("勝敗が決まってしまう"));
  // 狂人は市民として数える: 狼1+狂人2+市民1 は開始可
  applyAction(s, host(s), { type: "updateSettings", roles: { "人狼": 1, "狂人": 2, "市民": 1 } });
  assert.strictEqual(startError(s), "");
});

// 2. 通しプレイ: 開始→投票→夜（護衛成功・占い）→追放で市民勝利
ok("full game flow", () => {
  const s = makeRoom(6);
  applyAction(s, host(s), { type: "updateSettings", roles: { "市民": 3, "占い師": 1, "騎士": 1, "人狼": 1 } });
  let r = applyAction(s, actor(s.players[1]), { type: "start" });
  assert(r.error); // ホスト以外開始不可
  r = applyAction(s, host(s), { type: "start" });
  assert(!r.error, r.error);
  assert.strictEqual(s.phase, "day");
  // 役職を固定: ホスト=市民, A=人狼, B=占い師, C=騎士, D=市民, E=市民
  setRoles(s, ["市民", "人狼", "占い師", "騎士", "市民", "市民"]);
  const [h, wolf, seer, knight, d, e] = s.players;

  // 役職漏洩チェック: 市民Dのビューに他人の役職が無い
  const viewD = viewFor(s, actor(d));
  assert.strictEqual(viewD.me.role, "市民");
  assert(viewD.players.every(p => !("role" in p)));
  assert.strictEqual(viewD.finalRoles, null);
  const viewJson = JSON.stringify(viewD);
  assert(!viewJson.includes('"wolfNames":["B"]'));
  // 人狼本人には仲間表示（自分のみ）
  assert.deepStrictEqual(viewFor(s, actor(wolf)).me.wolfNames, ["B"]);

  // 昼→投票: 全員がEに投票（E本人はDへ）
  applyAction(s, host(s), { type: "startVote" });
  for (const p of s.players) {
    const target = p.id === e.id ? d.id : e.id;
    const res = applyAction(s, actor(p), { type: "vote", targetId: target });
    assert(!res.error, res.error);
  }
  assert.strictEqual(s.phase, "night");
  assert.strictEqual(e.alive, false);
  assert(s.logs.some(l => l.includes("F が追放された")));

  // 夜: 狼→占い師を襲撃、騎士→占い師を護衛、占い師→狼を占う
  const night = [
    [h, null], [wolf, seer.id], [seer, wolf.id], [knight, seer.id], [d, null]
  ];
  for (const [p, targetId] of night) {
    const res = applyAction(s, actor(p), { type: "nightAction", targetId });
    assert(!res.error, p.name + ": " + res.error);
  }
  assert.strictEqual(s.phase, "result");
  assert.strictEqual(seer.alive, true); // 護衛成功
  assert(s.logs.some(l => l.includes("襲撃は失敗した")));
  assert.strictEqual(seer.result, "B は 人狼。");
  // 二重提出不可（フェーズ違いでもエラー）
  assert(applyAction(s, actor(wolf), { type: "nightAction", targetId: d.id }).error);

  // 次の日→狼を追放→市民勝利・全役職公開
  applyAction(s, host(s), { type: "nextDay" });
  assert.strictEqual(s.day, 2);
  applyAction(s, host(s), { type: "startVote" });
  for (const p of s.players.filter(p => p.alive)) {
    const target = p.id === wolf.id ? d.id : wolf.id;
    applyAction(s, actor(p), { type: "vote", targetId: target });
  }
  assert.strictEqual(s.phase, "ended");
  assert(s.winner.includes("市民陣営の勝利"));
  const finalView = viewFor(s, actor(d));
  assert.strictEqual(finalView.finalRoles.length, 6);
  assert.strictEqual(finalView.finalRoles.find(p => p.name === "B").role, "人狼");

  // 再開（ロビーへ）
  applyAction(s, host(s), { type: "restart" });
  assert.strictEqual(s.phase, "lobby");
  assert(s.players.every(p => p.alive && p.role === ""));
});

// 3. 同数→再投票 / 追放なし
ok("tie and revote", () => {
  const s = makeRoom(6);
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "占い師", "騎士", "市民", "市民"]);
  const [h, wolf, seer, knight, d, e] = s.players;
  applyAction(s, host(s), { type: "startVote" });
  // 3対3
  const votes = [[h, d], [wolf, d], [seer, d], [knight, e], [d, e], [e, d]];
  // d:4票 e:2票 になるので調整: e→? 自分不可。h,wolf→d / seer,knight→e / d→e / e→d => d3 e3
  const v2 = [[h, d], [wolf, d], [seer, e], [knight, e], [d, e], [e, d]];
  for (const [p, t] of v2) applyAction(s, actor(p), { type: "vote", targetId: t.id });
  assert.strictEqual(s.phase, "tie");
  assert.deepStrictEqual(new Set(s.pendingTie), new Set([d.id, e.id]));
  // ホスト以外は選べない
  assert(applyAction(s, actor(d), { type: "tieChoice", choice: "revote" }).error);
  applyAction(s, host(s), { type: "tieChoice", choice: "revote" });
  assert.strictEqual(s.phase, "vote");
  // 候補外（狼）への投票は不可
  assert(applyAction(s, actor(h), { type: "vote", targetId: wolf.id }).error);
  for (const p of s.players) {
    const target = p.id === d.id ? e.id : d.id;
    applyAction(s, actor(p), { type: "vote", targetId: target });
  }
  assert.strictEqual(d.alive, false);
  assert.strictEqual(s.phase, "night");
});

// 4. 霊媒は当日の追放者のみ / 初夜制限
ok("medium and first night restriction", () => {
  const s = makeRoom(6);
  applyAction(s, host(s), {
    type: "updateSettings",
    roles: { "市民": 2, "占い師": 1, "霊媒師": 1, "騎士": 1, "人狼": 1 },
    firstNightRestriction: true
  });
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "占い師", "霊媒師", "騎士", "市民"]);
  const [h, wolf, seer, medium, knight, f] = s.players;
  // 投票スキップ→夜。初夜制限: 狼は襲撃不可、占い師のみ可
  applyAction(s, host(s), { type: "skipVote" });
  assert.strictEqual(s.phase, "night");
  // 狼が対象指定しても制限で無効（done扱い）になる
  let r = applyAction(s, actor(wolf), { type: "nightAction", targetId: seer.id });
  assert(!r.error);
  assert.strictEqual(s.actions[wolf.id], "done");
  applyAction(s, actor(seer), { type: "nightAction", targetId: wolf.id });
  assert.strictEqual(seer.result, "B は 人狼。");
  assert.strictEqual(viewFor(s, actor(medium)).me.nightKind, "restricted");
  applyAction(s, actor(medium), { type: "nightAction", targetId: null });
  assert.strictEqual(medium.result, ""); // 初夜制限で霊媒も使えない
  applyAction(s, actor(h), { type: "nightAction", targetId: null });
  applyAction(s, actor(knight), { type: "nightAction", targetId: null });
  applyAction(s, actor(f), { type: "nightAction", targetId: null });
  assert.strictEqual(s.phase, "result");
  assert(s.logs.some(l => l.includes("初夜の能力制限のため、襲撃はなかった")));
  assert(s.players.every(p => p.alive));
});

// 5. 妖狐: 襲撃耐性・呪殺・妖狐勝利と恋人優先
ok("fox and lovers", () => {
  const s = makeRoom(7);
  applyAction(s, host(s), {
    type: "updateSettings",
    roles: { "市民": 2, "占い師": 1, "人狼": 1, "妖狐": 1, "恋人": 2 }
  });
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "占い師", "妖狐", "恋人", "恋人", "市民"]);
  const [h, wolf, seer, fox, lover1, lover2, g] = s.players;
  assert.strictEqual(viewFor(s, actor(lover1)).me.loverName, lover2.name);
  applyAction(s, host(s), { type: "skipVote" });
  // 狼→妖狐襲撃（死なない）、占い師→市民
  const acts = [[h, null], [wolf, fox.id], [seer, h.id], [fox, null], [lover1, null], [lover2, null], [g, null]];
  for (const [p, t] of acts) applyAction(s, actor(p), { type: "nightAction", targetId: t });
  assert.strictEqual(fox.alive, true);
  assert(s.logs.some(l => l.includes("襲撃は失敗した")));

  // 恋人の後追い
  applyAction(s, host(s), { type: "nextDay" });
  applyAction(s, host(s), { type: "startVote" });
  for (const p of s.players.filter(p => p.alive)) {
    const target = p.id === lover1.id ? g.id : lover1.id;
    applyAction(s, actor(p), { type: "vote", targetId: target });
  }
  assert.strictEqual(lover1.alive, false);
  assert.strictEqual(lover2.alive, false);
  assert(s.logs.some(l => l.includes("後を追って死亡")));

  // 狼を殺すと恋人不在なので妖狐勝利
  const s2 = makeRoom(5);
  applyAction(s2, host(s2), { type: "start" });
  setRoles(s2, ["市民", "人狼", "占い師", "妖狐", "市民"]);
  s2.players[1].alive = false;
  assert(judge(s2).includes("妖狐陣営の勝利"));
  // 恋人生存なら恋人優先
  const s3 = makeRoom(6);
  applyAction(s3, host(s3), { type: "start" });
  setRoles(s3, ["市民", "人狼", "妖狐", "恋人", "恋人", "市民"]);
  s3.players[1].alive = false;
  assert(judge(s3).includes("恋人陣営の勝利"));
});

// 6. 復讐者・吸血鬼の追加勝利、勝敗カウント
ok("revenge, vampire, counting", () => {
  const s = makeRoom(6);
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "復讐者", "吸血鬼", "市民", "市民"]);
  const [h, wolf, revenge, vampire, d, e] = s.players;
  applyAction(s, host(s), { type: "skipVote" });
  const acts = [[h, null], [wolf, e.id], [revenge, e.id], [vampire, null], [d, null], [e, null]];
  for (const [p, t] of acts) applyAction(s, actor(p), { type: "nightAction", targetId: t });
  assert.strictEqual(e.alive, false);
  assert.strictEqual(revenge.revengeTargetId, e.id);
  // 狼死亡で決着→追加勝利2つ
  wolf.alive = false;
  const w = judge(s);
  assert(w.includes("市民陣営の勝利"));
  assert(w.includes("復讐者"));
  assert(w.includes("吸血鬼"));
  // 狼1+狂人2だけでは狼勝利にならない（狂人は市民カウント）
  const s2 = makeRoom(4);
  applyAction(s2, host(s2), { type: "start" });
  setRoles(s2, ["人狼", "狂人", "狂人", "妖狐"]);
  assert.strictEqual(judge(s2), "");
});

// 7. 強制進行（未提出者無効）と複数騎士
ok("force progress and multiple knights", () => {
  const s = makeRoom(7);
  applyAction(s, host(s), {
    type: "updateSettings",
    roles: { "市民": 2, "占い師": 1, "騎士": 2, "人狼": 2 }
  });
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "人狼", "騎士", "騎士", "占い師", "市民"]);
  const [h, w1, w2, k1, k2, seer, g] = s.players;
  // 投票: 1人だけ投票してホスト強制
  applyAction(s, host(s), { type: "startVote" });
  applyAction(s, actor(h), { type: "vote", targetId: g.id });
  applyAction(s, host(s), { type: "forceVote" });
  assert.strictEqual(g.alive, false);
  assert.strictEqual(s.phase, "night");
  // 狼2人が別対象、騎士2人がそれぞれ護衛→両方守れるのは1対象のみ襲撃される
  applyAction(s, actor(w1), { type: "nightAction", targetId: seer.id });
  applyAction(s, actor(w2), { type: "nightAction", targetId: h.id });
  applyAction(s, actor(k1), { type: "nightAction", targetId: seer.id });
  applyAction(s, actor(k2), { type: "nightAction", targetId: h.id });
  // 残り未提出のままホスト強制
  applyAction(s, host(s), { type: "forceNight" });
  assert.strictEqual(seer.alive, true);
  assert.strictEqual(h.alive, true);
  assert(s.logs.some(l => l.includes("襲撃は失敗した")));
});

// 8. ホスト進行専用（参加しない）
ok("spectator host", () => {
  const s = makeRoom(5, false);
  assert.strictEqual(s.players.length, 5);
  assert(s.players.every(p => !p.isHostPlayer));
  const r = applyAction(s, host(s), { type: "start" });
  assert(!r.error, r.error);
  const v = viewFor(s, host(s));
  assert.strictEqual(v.isHost, true);
  assert.strictEqual(v.me, null);
  assert(v.players.every(p => !("role" in p)));
});


// 10. 霊媒: 当日追放者のみ（翌日は持ち越さない）
ok("medium only same day", () => {
  const s = makeRoom(6);
  applyAction(s, host(s), { type: "start" });
  setRoles(s, ["市民", "人狼", "霊媒師", "騎士", "市民", "市民"]);
  const [h, wolf, medium, knight, d, e] = s.players;
  applyAction(s, host(s), { type: "startVote" });
  for (const p of s.players) applyAction(s, actor(p), { type: "vote", targetId: p.id === e.id ? d.id : e.id });
  assert.strictEqual(s.phase, "night");
  for (const p of s.players.filter(p => p.alive)) {
    const t = p.id === wolf.id ? d.id : p.id === knight.id ? medium.id : null;
    applyAction(s, actor(p), { type: "nightAction", targetId: t });
  }
  assert.strictEqual(medium.result, "F は 人狼ではない。");
  applyAction(s, host(s), { type: "nextDay" });
  applyAction(s, host(s), { type: "skipVote" });
  for (const p of s.players.filter(p => p.alive)) {
    const t = p.id === wolf.id ? h.id : p.id === knight.id ? medium.id : null;
    applyAction(s, actor(p), { type: "nightAction", targetId: t });
  }
  assert(medium.result.includes("霊媒結果はありません"));
});

// 9. トークンハッシュ（再接続認証の基礎）
const h1 = await sha256Hex("token-a");
assert.strictEqual(h1, await sha256Hex("token-a"));
assert.notStrictEqual(h1, await sha256Hex("token-b"));
passed++;
console.log("ok - token hash");

console.log(`\nAll ${passed} test groups passed.`);
