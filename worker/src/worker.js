// werewolf-game online rooms — Cloudflare Workers + Durable Objects
// 1部屋 = 1 Durable Object。役職・判定はすべてサーバー側で管理し、
// 各端末には本人の情報だけを送る。

export const ROLES = [
  "市民", "占い師", "霊媒師", "騎士", "恋人", "パン屋",
  "人狼", "狂人", "狂信者", "復讐者", "吸血鬼", "妖狐"
];

const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PLAYERS = 15;
const MIN_PLAYERS = 4;

// ---------- utilities ----------
export function normalizeCount(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

export function recommendedRoles(n) {
  const r = {};
  ROLES.forEach(role => { r[role] = 0; });
  r["占い師"] = 1;
  r["人狼"] = 1;
  if (n >= 5) r["騎士"] = 1;
  if (n >= 7) r["霊媒師"] = 1;
  if (n >= 8) r["人狼"] = 2;
  if (n >= 9) r["狂人"] = 1;
  if (n >= 10) r["パン屋"] = 1;
  if (n >= 12) r["人狼"] = 3;
  if (n >= 14) { r["狂人"] = 0; r["狂信者"] = 1; }
  const used = Object.values(r).reduce((a, b) => a + b, 0);
  r["市民"] = Math.max(0, n - used);
  return r;
}

export function citizenCountForRoles(roles) {
  return roles.filter(role => role !== "人狼" && role !== "妖狐" && role !== "吸血鬼").length;
}

function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cleanName(name) {
  return String(name ?? "").trim().replace(/\s+/g, " ").slice(0, 20);
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function randomId() {
  return randomToken().slice(0, 12);
}

// ---------- room state ----------
export function createRoomState({ code, hostTokenHash, hostName, hostPlays, now }) {
  const state = {
    code,
    createdAt: now,
    expiresAt: now + ROOM_TTL_MS,
    hostTokenHash,
    hostPlays: !!hostPlays,
    phase: "lobby", // lobby | day | vote | tie | night | result | ended
    day: 1,
    settings: {
      roles: recommendedRoles(hostPlays ? 1 : 0),
      firstNightRestriction: false,
      discussionSeconds: 300,
      autoRoles: true
    },
    players: [],
    logs: [],
    winner: "",
    lastExecuted: null,
    lastExecutedDay: 0,
    votes: {},
    voteCandidates: null,
    pendingTie: [],
    actions: {},
    dayEndsAt: 0,
    breadGoneLogged: false
  };
  if (hostPlays) {
    state.players.push(makePlayer(hostName, hostTokenHash, true));
    state.settings.roles = recommendedRoles(1);
  }
  return state;
}

function makePlayer(name, tokenHash, isHostPlayer = false) {
  return {
    id: randomId(),
    name: cleanName(name),
    tokenHash,
    isHostPlayer,
    alive: true,
    role: "",
    loverId: "",
    revengeTargetId: "",
    revengeUsed: false,
    result: ""
  };
}

export function addPlayer(state, name, tokenHash) {
  const cleaned = cleanName(name);
  if (!cleaned) return { error: "名前を入力してください。" };
  if (state.phase !== "lobby") return { error: "ゲーム開始後の部屋には参加できません。" };
  if (state.players.length >= MAX_PLAYERS) return { error: "部屋が満員です（最大15人）。" };
  if (state.players.some(p => p.name.toLowerCase() === cleaned.toLowerCase())) {
    return { error: "その名前はすでに使われています。" };
  }
  const player = makePlayer(cleaned, tokenHash);
  state.players.push(player);
  if (state.settings.autoRoles) {
    state.settings.roles = recommendedRoles(state.players.length);
  }
  return { player };
}

export function startError(state) {
  const n = state.players.length;
  if (n < MIN_PLAYERS) return `開始には${MIN_PLAYERS}人以上必要です（現在${n}人）。`;
  const names = state.players.map(p => p.name.toLowerCase());
  if (new Set(names).size !== names.length) return "プレイヤー名が重複しています。";
  const pool = rolePool(state.settings.roles);
  if (pool.length !== n) return `役職の合計を${n}人にしてください（現在${pool.length}人）。`;
  const wolves = pool.filter(r => r === "人狼").length;
  if (wolves === 0) return "人狼を最低1人入れてください。";
  const lovers = pool.filter(r => r === "恋人").length;
  if (lovers % 2 !== 0) return `恋人は偶数人にしてください（現在${lovers}人）。`;
  const citizens = citizenCountForRoles(pool);
  if (wolves >= citizens) {
    return `開始時点で勝敗が決まってしまう配役です（人狼${wolves}人／市民として数える役職${citizens}人）。`;
  }
  return "";
}

function rolePool(rolesSetting) {
  const pool = [];
  ROLES.forEach(role => {
    const num = Math.max(0, Math.min(MAX_PLAYERS, normalizeCount(rolesSetting?.[role])));
    for (let i = 0; i < num; i++) pool.push(role);
  });
  return pool;
}

// ---------- game logic (ported from index.html) ----------
function alivePlayers(state) {
  return state.players.filter(p => p.alive);
}

function playerById(state, id) {
  return state.players.find(p => p.id === id) || null;
}

function killPlayer(state, p, logMessage = "", loverLogPrefix = "") {
  if (!p || !p.alive) return false;
  p.alive = false;
  if (logMessage) state.logs.push(logMessage);
  const lover = p.loverId ? playerById(state, p.loverId) : null;
  if (lover && lover.alive) {
    lover.alive = false;
    state.logs.push(loverLogPrefix + lover.name + " は恋人の後を追って死亡した");
  }
  return true;
}

export function judge(state) {
  const alive = alivePlayers(state);
  const wolves = alive.filter(p => p.role === "人狼").length;
  const citizens = citizenCountForRoles(alive.map(p => p.role));
  let base = "";
  if (wolves === 0) base = "市民陣営の勝利";
  else if (wolves >= citizens) base = "人狼陣営の勝利";
  if (!base) return "";

  const additions = [];
  state.players.forEach(p => {
    if (p.role === "吸血鬼" && p.alive) {
      additions.push(`${p.name}（吸血鬼）の追加勝利`);
    }
    if (p.role === "復讐者") {
      const target = playerById(state, p.revengeTargetId);
      if (p.alive && target && !target.alive) {
        additions.push(`${p.name}（復讐者）の追加勝利`);
      }
    }
  });

  // 恋人ペア（生存）
  const pairs = [];
  const seen = new Set();
  state.players.forEach(p => {
    if (p.role !== "恋人" || !p.alive || !p.loverId || seen.has(p.id)) return;
    const lover = playerById(state, p.loverId);
    if (lover && lover.alive) {
      pairs.push([p, lover]);
      seen.add(p.id);
      seen.add(lover.id);
    }
  });

  let main = base;
  if (pairs.length) {
    main = "恋人陣営の勝利\n" + pairs.map(pair => pair.map(p => p.name).join("・")).join("\n");
  } else {
    const foxes = alive.filter(p => p.role === "妖狐");
    if (foxes.length) {
      main = "妖狐陣営の勝利\n" + foxes.map(p => p.name).join("、");
    }
  }
  return additions.length ? main + "\n" + additions.join("\n") : main;
}

function hasNightAbility(role) {
  return ["人狼", "占い師", "騎士", "霊媒師", "復讐者"].includes(role);
}

function canUseNightAbility(state, p) {
  if (state.day !== 1 || !state.settings.firstNightRestriction) return true;
  return p.role === "占い師";
}

// 夜アクションで対象選択が必要か（null=確認のみ、"target"=対象必須）
export function nightPromptKind(state, p) {
  if (!p || !p.alive) return null;
  if (!canUseNightAbility(state, p) && hasNightAbility(p.role)) return "restricted";
  if (p.role === "人狼" || p.role === "占い師" || p.role === "騎士") return "target";
  if (p.role === "復讐者" && !p.revengeUsed && !p.revengeTargetId) return "target";
  if (p.role === "霊媒師") return "medium";
  return "done";
}

function beginDay(state, now) {
  state.phase = "day";
  state.votes = {};
  state.voteCandidates = null;
  state.pendingTie = [];
  state.actions = {};
  state.dayEndsAt = now + state.settings.discussionSeconds * 1000;
}

function beginNight(state) {
  state.phase = "night";
  state.actions = {};
  state.players.forEach(p => { p.result = ""; });
  state.dayEndsAt = 0;
}

function finishIfWinner(state) {
  state.winner = judge(state);
  if (state.winner) {
    state.phase = "ended";
    state.dayEndsAt = 0;
    return true;
  }
  return false;
}

function resolveVote(state) {
  const counts = {};
  Object.values(state.votes).forEach(id => {
    const target = playerById(state, id);
    if (target && target.alive && (!state.voteCandidates || state.voteCandidates.includes(id))) {
      counts[id] = (counts[id] || 0) + 1;
    }
  });

  if (Object.keys(counts).length === 0) {
    state.lastExecuted = null;
    state.lastExecutedDay = 0;
    state.voteCandidates = null;
    state.pendingTie = [];
    state.logs.push(state.day + "日目：投票が成立しなかったため、追放なしで夜へ進んだ");
    beginNight(state);
    return;
  }

  const max = Math.max(...Object.values(counts));
  const tied = Object.keys(counts).filter(id => counts[id] === max);

  if (tied.length >= 2) {
    const tiedNames = tied.map(id => playerById(state, id)?.name).filter(Boolean).join("、");
    state.lastExecuted = null;
    state.lastExecutedDay = 0;
    state.voteCandidates = null;
    state.pendingTie = tied;
    state.votes = {};
    state.logs.push(state.day + "日目：投票が同数だった（" + tiedNames + "／各" + max + "票）");
    state.phase = "tie";
    return;
  }

  const p = playerById(state, tied[0]);
  if (p) {
    state.lastExecuted = { id: p.id, name: p.name, role: p.role };
    state.lastExecutedDay = state.day;
    killPlayer(state, p, state.day + "日目：" + p.name + " が追放された（" + max + "票）", state.day + "日目：");
  }
  state.voteCandidates = null;
  state.pendingTie = [];
  state.votes = {};
  if (!finishIfWinner(state)) beginNight(state);
}

function resolveNight(state, rng) {
  const aliveAtStart = alivePlayers(state);
  const wolfVotes = {};
  aliveAtStart.forEach(p => {
    if (p.role !== "人狼") return;
    const target = playerById(state, state.actions[p.id]);
    if (target && target.alive && target.role !== "人狼") {
      wolfVotes[target.id] = (wolfVotes[target.id] || 0) + 1;
    }
  });

  let killId = "";
  if (Object.keys(wolfVotes).length) {
    const max = Math.max(...Object.values(wolfVotes));
    const tied = Object.keys(wolfVotes).filter(id => wolfVotes[id] === max);
    killId = tied[Math.floor(rng() * tied.length)];
  }

  const guardIds = new Set(
    aliveAtStart
      .filter(p => p.role === "騎士")
      .map(p => state.actions[p.id])
      .filter(id => { const t = playerById(state, id); return t && t.alive; })
  );

  const cursedFoxIds = [...new Set(
    aliveAtStart
      .filter(p => p.role === "占い師")
      .map(p => state.actions[p.id])
      .filter(id => { const t = playerById(state, id); return t && t.alive && t.role === "妖狐"; })
  )];

  if (killId) {
    const killed = playerById(state, killId);
    if (killed && killed.alive && !guardIds.has(killId) && killed.role !== "妖狐") {
      killPlayer(state, killed, state.day + "日目夜：" + killed.name + " が襲撃された", state.day + "日目夜：");
    } else {
      state.logs.push(state.day + "日目夜：襲撃は失敗した");
    }
  } else if (state.day === 1 && state.settings.firstNightRestriction) {
    state.logs.push(state.day + "日目夜：初夜の能力制限のため、襲撃はなかった");
  } else {
    state.logs.push(state.day + "日目夜：襲撃はなかった");
  }

  cursedFoxIds.forEach(id => {
    const fox = playerById(state, id);
    if (fox && fox.alive) {
      killPlayer(state, fox, state.day + "日目夜：" + fox.name + " が死亡した", state.day + "日目夜：");
    }
  });

  state.actions = {};
  if (finishIfWinner(state)) {
    addBreadMorningLog(state);
    return;
  }
  state.phase = "result";
  addBreadMorningLog(state);
}

function addBreadMorningLog(state) {
  const morningDay = state.day + 1;
  if (morningDay < 2) return;
  const bakers = state.players.filter(p => p.role === "パン屋");
  if (!bakers.length) return;
  if (bakers.some(p => p.alive)) {
    state.logs.push(morningDay + "日目朝：パン屋がおいしいパンを焼いてくれたそうです。");
  } else if (!state.breadGoneLogged) {
    state.logs.push(morningDay + "日目朝：今日からはもうおいしいパンが食べられません。");
    state.breadGoneLogged = true;
  }
}

// ---------- actions ----------
// actor: { isHost: boolean, playerId: string|null }
// returns { error } or {}
export function applyAction(state, actor, msg, now = Date.now(), rng = Math.random) {
  const me = actor.playerId ? playerById(state, actor.playerId) : null;
  const hostOnly = () => actor.isHost ? null : { error: "ホストだけが操作できます。" };

  switch (msg.type) {
    case "updateSettings": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "lobby") return { error: "ゲーム開始後は設定を変更できません。" };
      if (msg.roles && typeof msg.roles === "object") {
        const roles = {};
        ROLES.forEach(role => {
          roles[role] = Math.max(0, Math.min(MAX_PLAYERS, normalizeCount(msg.roles[role])));
        });
        state.settings.roles = roles;
        state.settings.autoRoles = false;
      }
      if (typeof msg.firstNightRestriction === "boolean") {
        state.settings.firstNightRestriction = msg.firstNightRestriction;
      }
      if (msg.discussionSeconds != null) {
        state.settings.discussionSeconds = Math.max(30, Math.min(1800, normalizeCount(msg.discussionSeconds, 300)));
      }
      if (msg.autoRoles === true) {
        state.settings.autoRoles = true;
        state.settings.roles = recommendedRoles(state.players.length);
      }
      return {};
    }

    case "kick": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "lobby") return { error: "ゲーム開始後は退出させられません。" };
      const target = playerById(state, msg.playerId);
      if (!target || target.isHostPlayer) return { error: "そのプレイヤーは退出させられません。" };
      state.players = state.players.filter(p => p.id !== target.id);
      if (state.settings.autoRoles) state.settings.roles = recommendedRoles(state.players.length);
      return { kickedPlayerId: target.id };
    }

    case "leave": {
      if (!me) return { error: "プレイヤーとして参加していません。" };
      if (state.phase !== "lobby") return { error: "ゲーム中は部屋を離れられません（切断しても席は残ります）。" };
      if (me.isHostPlayer) return { error: "ホストは部屋を閉じてください。" };
      state.players = state.players.filter(p => p.id !== me.id);
      if (state.settings.autoRoles) state.settings.roles = recommendedRoles(state.players.length);
      return { left: true };
    }

    case "start": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "lobby") return { error: "すでに開始しています。" };
      const err = startError(state);
      if (err) return { error: err };
      const roles = shuffle(rolePool(state.settings.roles), rng);
      state.players.forEach((p, i) => {
        p.role = roles[i];
        p.alive = true;
        p.loverId = "";
        p.revengeTargetId = "";
        p.revengeUsed = false;
        p.result = "";
      });
      const lovers = state.players.filter(p => p.role === "恋人");
      for (let i = 0; i + 1 < lovers.length; i += 2) {
        lovers[i].loverId = lovers[i + 1].id;
        lovers[i + 1].loverId = lovers[i].id;
      }
      state.day = 1;
      state.winner = "";
      state.lastExecuted = null;
      state.lastExecutedDay = 0;
      state.breadGoneLogged = false;
      state.logs = [
        "ゲーム開始",
        "初夜の能力制限：" + (state.settings.firstNightRestriction ? "有効" : "無効")
      ];
      beginDay(state, now);
      return {};
    }

    case "startVote": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "day") return { error: "昼の間だけ投票を開始できます。" };
      state.phase = "vote";
      state.votes = {};
      state.voteCandidates = null;
      state.pendingTie = [];
      state.dayEndsAt = 0;
      return {};
    }

    case "skipVote": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "day") return { error: "昼の間だけスキップできます。" };
      state.lastExecuted = null;
      state.lastExecutedDay = 0;
      state.logs.push(state.day + "日目：投票をスキップした");
      beginNight(state);
      return {};
    }

    case "vote": {
      if (state.phase !== "vote") return { error: "今は投票の時間ではありません。" };
      if (!me || !me.alive) return { error: "生存しているプレイヤーだけが投票できます。" };
      const target = playerById(state, msg.targetId);
      if (!target || !target.alive) return { error: "投票先が不正です。" };
      if (target.id === me.id) return { error: "自分には投票できません。" };
      if (state.voteCandidates && !state.voteCandidates.includes(target.id)) {
        return { error: "再投票の候補から選んでください。" };
      }
      state.votes[me.id] = target.id;
      if (alivePlayers(state).every(p => state.votes[p.id])) resolveVote(state);
      return {};
    }

    case "forceVote": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "vote") return { error: "今は投票の時間ではありません。" };
      resolveVote(state);
      return {};
    }

    case "tieChoice": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "tie") return { error: "同数の判定待ちではありません。" };
      if (msg.choice === "revote") {
        const candidates = state.pendingTie.filter(id => playerById(state, id)?.alive);
        if (candidates.length < 2) return { error: "再投票できる候補がいません。" };
        state.voteCandidates = candidates;
        state.pendingTie = [];
        state.votes = {};
        state.logs.push(state.day + "日目：同数だった候補で再投票を開始した");
        state.phase = "vote";
        return {};
      }
      if (msg.choice === "skip") {
        state.lastExecuted = null;
        state.lastExecutedDay = 0;
        state.voteCandidates = null;
        state.pendingTie = [];
        state.logs.push(state.day + "日目：追放なしで夜へ進んだ");
        beginNight(state);
        return {};
      }
      return { error: "不正な選択です。" };
    }

    case "nightAction": {
      if (state.phase !== "night") return { error: "今は夜ではありません。" };
      if (!me || !me.alive) return { error: "生存しているプレイヤーだけが行動できます。" };
      if (state.actions[me.id] !== undefined) return { error: "すでに提出済みです。" };
      const kind = nightPromptKind(state, me);
      if (kind === "target") {
        const target = playerById(state, msg.targetId);
        if (!target || !target.alive) return { error: "対象が不正です。" };
        if (me.role === "人狼") {
          if (target.role === "人狼") return { error: "人狼同士は襲撃できません。" };
        } else if (target.id === me.id) {
          return { error: "自分は選べません。" };
        }
        state.actions[me.id] = target.id;
        if (me.role === "占い師") {
          me.result = `${target.name} は ${target.role === "人狼" ? "人狼" : "人狼ではない"}。`;
        }
        if (me.role === "復讐者") {
          me.revengeTargetId = target.id;
          me.revengeUsed = true;
          me.result = `${target.name} を仇敵にした。`;
        }
      } else {
        state.actions[me.id] = "done";
        if (kind === "medium") {
          const executed = state.lastExecuted && state.lastExecutedDay === state.day
            ? state.lastExecuted : null;
          me.result = executed
            ? `${executed.name} は ${executed.role === "人狼" ? "人狼" : "人狼ではない"}。`
            : "今日は追放された人がいないため、霊媒結果はありません。";
        }
      }
      if (alivePlayers(state).every(p => state.actions[p.id] !== undefined)) {
        resolveNight(state, rng);
      }
      return {};
    }

    case "forceNight": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "night") return { error: "今は夜ではありません。" };
      resolveNight(state, rng);
      return {};
    }

    case "nextDay": {
      const e = hostOnly(); if (e) return e;
      if (state.phase !== "result" || state.winner) return { error: "次の日へ進めません。" };
      state.day += 1;
      state.lastExecuted = null;
      state.lastExecutedDay = 0;
      state.players.forEach(p => { p.result = ""; });
      beginDay(state, now);
      return {};
    }

    case "restart": {
      const e = hostOnly(); if (e) return e;
      if (state.phase === "lobby") return { error: "まだ開始していません。" };
      state.phase = "lobby";
      state.day = 1;
      state.winner = "";
      state.logs = [];
      state.votes = {};
      state.actions = {};
      state.voteCandidates = null;
      state.pendingTie = [];
      state.lastExecuted = null;
      state.lastExecutedDay = 0;
      state.dayEndsAt = 0;
      state.players.forEach(p => {
        p.alive = true;
        p.role = "";
        p.loverId = "";
        p.revengeTargetId = "";
        p.revengeUsed = false;
        p.result = "";
      });
      if (state.settings.autoRoles) state.settings.roles = recommendedRoles(state.players.length);
      return {};
    }

    default:
      return { error: "不明な操作です。" };
  }
}

// ---------- personalized view ----------
export function viewFor(state, actor, connectedIds = new Set()) {
  const me = actor.playerId ? playerById(state, actor.playerId) : null;
  const alive = alivePlayers(state);
  const view = {
    code: state.code,
    phase: state.phase,
    day: state.day,
    hostPlays: state.hostPlays,
    isHost: !!actor.isHost,
    settings: {
      roles: state.settings.roles,
      firstNightRestriction: state.settings.firstNightRestriction,
      discussionSeconds: state.settings.discussionSeconds,
      autoRoles: state.settings.autoRoles
    },
    players: state.players.map(p => ({
      id: p.id,
      name: p.name,
      alive: p.alive,
      isHostPlayer: p.isHostPlayer,
      connected: connectedIds.has(p.id)
    })),
    logs: state.logs,
    winner: state.winner,
    dayEndsAt: state.dayEndsAt,
    serverNow: Date.now(),
    voteProgress: state.phase === "vote"
      ? { submitted: alive.filter(p => state.votes[p.id]).length, total: alive.length }
      : null,
    nightProgress: state.phase === "night"
      ? { submitted: alive.filter(p => state.actions[p.id] !== undefined).length, total: alive.length }
      : null,
    voteCandidates: state.voteCandidates,
    tieCandidates: state.phase === "tie" ? state.pendingTie : [],
    startError: state.phase === "lobby" ? startError(state) : "",
    me: null,
    finalRoles: null
  };

  if (me) {
    const myView = {
      id: me.id,
      name: me.name,
      alive: me.alive,
      role: state.phase === "lobby" ? "" : me.role,
      result: me.result || "",
      myVote: state.votes[me.id] || "",
      nightSubmitted: state.actions[me.id] !== undefined,
      nightKind: state.phase === "night" ? nightPromptKind(state, me) : null,
      loverName: "",
      wolfNames: [],
      revengeTargetName: ""
    };
    if (me.role === "恋人" && me.loverId) {
      myView.loverName = playerById(state, me.loverId)?.name || "";
    }
    if (me.role === "人狼" || me.role === "狂信者") {
      myView.wolfNames = state.players.filter(p => p.role === "人狼").map(p => p.name);
    }
    if (me.role === "復讐者" && me.revengeTargetId) {
      myView.revengeTargetName = playerById(state, me.revengeTargetId)?.name || "";
    }
    view.me = myView;
  }

  if (state.phase === "ended") {
    view.finalRoles = state.players.map(p => ({
      id: p.id,
      name: p.name,
      role: p.role,
      alive: p.alive,
      loverName: p.role === "恋人" && p.loverId ? (playerById(state, p.loverId)?.name || "") : "",
      revengeTargetName: p.role === "復讐者" && p.revengeTargetId
        ? (playerById(state, p.revengeTargetId)?.name || "") : ""
    }));
  }
  return view;
}

// ---------- Durable Objects ----------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
  });
}

export class RateLimiter {
  constructor(state) {
    this.state = state;
  }
  async fetch(request) {
    const { key, limit, windowMs } = await request.json();
    const now = Date.now();
    const stored = (await this.state.storage.get("hits")) || {};
    // 古いキーを掃除
    for (const k of Object.keys(stored)) {
      stored[k] = stored[k].filter(t => now - t < windowMs);
      if (!stored[k].length) delete stored[k];
    }
    const hits = stored[key] || [];
    if (hits.length >= limit) {
      await this.state.storage.put("hits", stored);
      return json({ allowed: false });
    }
    hits.push(now);
    stored[key] = hits;
    await this.state.storage.put("hits", stored);
    return json({ allowed: true });
  }
}

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    if (state.setWebSocketAutoResponse) {
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  async load() {
    return (await this.state.storage.get("room")) || null;
  }

  async save(room) {
    await this.state.storage.put("room", room);
  }

  connectedIds() {
    const ids = new Set();
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att?.playerId) ids.add(att.playerId);
    }
    return ids;
  }

  broadcast(room) {
    const connected = this.connectedIds();
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att) continue;
      try {
        ws.send(JSON.stringify({ type: "state", view: viewFor(room, att, connected) }));
      } catch (e) { /* 切断済み */ }
    }
  }

  async actorForToken(room, token) {
    if (!token) return null;
    const hash = await sha256Hex(token);
    const isHost = hash === room.hostTokenHash;
    const player = room.players.find(p => p.tokenHash === hash) || null;
    if (!isHost && !player) return null;
    return { isHost, playerId: player ? player.id : null };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/init" && request.method === "POST") {
      const body = await request.json();
      const existing = await this.load();
      if (existing && existing.expiresAt > Date.now()) {
        return json({ error: "conflict" }, 409);
      }
      const room = createRoomState(body);
      await this.save(room);
      await this.state.storage.setAlarm(room.expiresAt);
      return json({ ok: true });
    }

    const room = await this.load();
    if (!room || room.expiresAt <= Date.now()) {
      return json({ error: "部屋が見つかりません。参加コードを確認してください。" }, 404);
    }

    if (path === "/join" && request.method === "POST") {
      const body = await request.json();
      const token = randomToken();
      const result = addPlayer(room, body.name, await sha256Hex(token));
      if (result.error) return json({ error: result.error }, 400);
      await this.save(room);
      this.broadcast(room);
      return json({ playerId: result.player.id, token, code: room.code });
    }

    if (path === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return json({ error: "WebSocketが必要です。" }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: "not found" }, 404);
  }

  async webSocketMessage(ws, message) {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const room = await this.load();
    if (!room || room.expiresAt <= Date.now()) {
      ws.send(JSON.stringify({ type: "error", error: "部屋の有効期限が切れました。" }));
      ws.close(1000, "expired");
      return;
    }

    if (msg.type === "auth") {
      const actor = await this.actorForToken(room, msg.token);
      if (!actor) {
        ws.send(JSON.stringify({ type: "error", error: "認証に失敗しました。参加し直してください。", fatal: true }));
        ws.close(1000, "auth failed");
        return;
      }
      ws.serializeAttachment(actor);
      this.broadcast(room);
      return;
    }

    const actor = ws.deserializeAttachment();
    if (!actor) {
      ws.send(JSON.stringify({ type: "error", error: "先に認証してください。" }));
      return;
    }

    if (msg.type === "closeRoom") {
      if (!actor.isHost) {
        ws.send(JSON.stringify({ type: "error", error: "ホストだけが部屋を閉じられます。" }));
        return;
      }
      for (const sock of this.state.getWebSockets()) {
        try {
          sock.send(JSON.stringify({ type: "closed" }));
          sock.close(1000, "room closed");
        } catch (e) { /* ignore */ }
      }
      await this.state.storage.deleteAll();
      return;
    }

    const result = applyAction(room, actor, msg);
    if (result.error) {
      ws.send(JSON.stringify({ type: "error", error: result.error }));
      return;
    }
    await this.save(room);
    if (result.kickedPlayerId) {
      for (const sock of this.state.getWebSockets()) {
        const att = sock.deserializeAttachment();
        if (att?.playerId === result.kickedPlayerId) {
          try {
            sock.send(JSON.stringify({ type: "kicked" }));
            sock.close(1000, "kicked");
          } catch (e) { /* ignore */ }
        }
      }
    }
    if (result.left) {
      ws.send(JSON.stringify({ type: "left" }));
      ws.close(1000, "left");
    }
    this.broadcast(room);
  }

  async webSocketClose(ws) {
    const room = await this.load();
    if (room) this.broadcast(room);
  }

  async webSocketError(ws) {
    const room = await this.load();
    if (room) this.broadcast(room);
  }

  async alarm() {
    for (const ws of this.state.getWebSockets()) {
      try { ws.close(1000, "expired"); } catch (e) { /* ignore */ }
    }
    await this.state.storage.deleteAll();
  }
}

// ---------- Worker entry ----------
async function checkLimit(env, key, limit, windowMs) {
  try {
    const id = env.LIMITER.idFromName("global");
    const stub = env.LIMITER.get(id);
    const res = await stub.fetch("https://limiter/check", {
      method: "POST",
      body: JSON.stringify({ key, limit, windowMs })
    });
    const data = await res.json();
    return data.allowed !== false;
  } catch (e) {
    return true; // 制限装置の障害でゲームを止めない
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (path === "/" || path === "/health") {
      return json({
        ok: true,
        service: "werewolf-game online rooms",
        play: "https://akair7jp.github.io/werewolf-game/"
      });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    if (path === "/api/rooms" && request.method === "POST") {
      if (!(await checkLimit(env, "create:" + ip, 30, 60 * 60 * 1000))) {
        return json({ error: "部屋の作成回数が多すぎます。しばらく待ってください。" }, 429);
      }
      const body = await request.json().catch(() => ({}));
      const hostPlays = body.hostPlays !== false;
      const hostName = cleanName(body.hostName);
      if (hostPlays && !hostName) return json({ error: "名前を入力してください。" }, 400);
      const token = randomToken();
      const hostTokenHash = await sha256Hex(token);

      for (let attempt = 0; attempt < 10; attempt++) {
        const code = String(Math.floor(Math.random() * 1000000)).padStart(6, "0");
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const res = await stub.fetch("https://room/init", {
          method: "POST",
          body: JSON.stringify({ code, hostTokenHash, hostName, hostPlays, now: Date.now() })
        });
        if (res.status === 409) continue;
        if (!res.ok) return json({ error: "部屋を作成できませんでした。" }, 500);
        return json({ code, token, hostPlays });
      }
      return json({ error: "部屋を作成できませんでした。もう一度お試しください。" }, 500);
    }

    const joinMatch = path.match(/^\/api\/rooms\/(\d{6})\/join$/);
    if (joinMatch && request.method === "POST") {
      if (!(await checkLimit(env, "join:" + ip, 60, 10 * 60 * 1000))) {
        return json({ error: "参加の試行回数が多すぎます。しばらく待ってください。" }, 429);
      }
      const body = await request.json().catch(() => ({}));
      const stub = env.ROOMS.get(env.ROOMS.idFromName(joinMatch[1]));
      return stub.fetch("https://room/join", {
        method: "POST",
        body: JSON.stringify({ name: body.name })
      });
    }

    const wsMatch = path.match(/^\/api\/rooms\/(\d{6})\/ws$/);
    if (wsMatch) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(wsMatch[1]));
      return stub.fetch("https://room/ws", request);
    }

    return json({ error: "not found" }, 404);
  }
};
