const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

function createElementStub() {
  const classes = new Set(["hidden"]);
  return {
    textContent: "",
    innerHTML: "",
    value: "",
    style: {},
    className: "",
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (name) => classes.has(name),
      replace: (oldName, newName) => {
        classes.delete(oldName);
        classes.add(newName);
      },
    },
  };
}

const PROJECT_ROOT = path.resolve(__dirname, "..");

// Importa los modulos reales que usa script.js, salvo los de Firebase (stubs abajo).
async function loadRealModules(source) {
  const exportsByName = {};
  for (const [, relPath] of source.matchAll(/^import .+ from "(\.\/src\/[^"]+)";$/gm)) {
    if (relPath.includes("/services/")) continue;
    Object.assign(exportsByName, await import(pathToFileURL(path.join(PROJECT_ROOT, relPath)).href));
  }
  return exportsByName;
}

async function loadFrontendContext() {
  const scriptPath = path.join(PROJECT_ROOT, "script.js");
  let source = fs.readFileSync(scriptPath, "utf8");
  const realModules = await loadRealModules(source);
  source = source.replace(/^import .+;$/gm, "");
  source = source.replace(/\ninitApp\(\);\s*$/, "\n");
  source += `
window.__TEST_HOOKS__ = {
  // El "servidor" guarda su propia copia: liveScore adelanta el punto en la local.
  setGameState: (state) => { gameState = state; window.__serverRoom = structuredClone(state); },
  getGameState: () => gameState,
  enterRoom: (code) => enterRoom(code),
  getCurrentIdentity: () => currentUserIdentity,
  setCurrentRoomId: (id) => { currentRoomId = id; },
  setLiveMatchIndices: (idx) => { liveMatchIndices = idx; },
  setCurrentIdentity: (name) => { currentUserIdentity = name; },
  getLastToast: () => window.__lastToast,
  getLastUpdatePayload: () => window.__lastUpdatePayload,
  clearLastUpdatePayload: () => { window.__lastUpdatePayload = null; }
};
`;

  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, createElementStub());
    return elements.get(id);
  };

  const localStorageMap = new Map();
  const context = {
    console,
    Math,
    Date,
    JSON,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
    clearTimeout: () => {},
    navigator: {
      vibrate: () => {},
      clipboard: {
        writeText: async (text) => {
          context.window.__lastClipboardText = text;
        },
      },
    },
    confetti: () => {},
    crypto: { randomUUID: () => "uuid-test" },
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => localStorageMap.set(k, String(v)),
      removeItem: (k) => localStorageMap.delete(k),
    },
    document: {
      getElementById,
      body: createElementStub(),
      fullscreenElement: null,
      documentElement: { requestFullscreen: async () => {} },
      exitFullscreen: async () => {},
      createElement: () => createElementStub(),
      addEventListener: () => {},
    },
    window: {},
    arrayUnion: (...values) => values,
    initFirebaseServices: async () => ({
      app: {},
      auth: { currentUser: { uid: "u1" } },
      db: {},
    }),
    createRoom: async (_db, _prefix, _roomId, payload) => {
      context.window.__lastUpdatePayload = payload;
    },
    patchRoom: async (_db, _prefix, _roomId, payload) => {
      context.window.__lastUpdatePayload = payload;
    },
    mutateRoom: async (_db, _prefix, _roomId, mutator) => {
      const room = structuredClone(context.window.__serverRoom);
      const result = mutator(room);
      if (result.ok && result.patch) context.window.__lastUpdatePayload = result.patch;
      return result;
    },
    subscribeRoom: (_db, _prefix, _roomId, onChange) => {
      context.window.__emitRoom = (data) =>
        onChange({ exists: () => true, data: () => structuredClone(data) });
      return () => {};
    },
    addEventListener: () => {},
    structuredClone,
    clearInterval: () => {},
    setInterval: () => 1,
    ...realModules,
  };
  context.window = context;
  context.window.DB_PATH_PREFIX = "tests/path";
  context.window.__lastToast = null;
  context.window.__lastUpdatePayload = null;
  context.window.__lastClipboardText = null;

  vm.runInNewContext(source, context, { filename: "script.js" });
  context.window.showToast = (msg, type) => {
    context.window.__lastToast = { msg, type };
  };
  context.window.playSound = () => {};
  return context;
}

test("liveScore no permite bajar de 0", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setGameState({
    targetScore: 11,
    champion: null,
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 0, score2: 0, winner: null }] }],
    votes: {},
  });
  hooks.setLiveMatchIndices({ rIdx: 0, mIdx: 0 });

  await ctx.window.liveScore(1, -1);
  const payload = hooks.getLastUpdatePayload();
  assert.equal(payload.rounds[0].matches[0].score1, 0);
});

test("liveScore bloquea sumar puntos luego de condición de victoria sin finalizar", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setGameState({
    targetScore: 11,
    champion: null,
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 11, score2: 8, winner: null }] }],
    votes: {},
  });
  hooks.setLiveMatchIndices({ rIdx: 0, mIdx: 0 });
  hooks.clearLastUpdatePayload();

  await ctx.window.liveScore(1, +1);
  assert.equal(hooks.getLastUpdatePayload(), null);
});

test("finishMatch no debe finalizar partido sin puntaje mínimo objetivo", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setGameState({
    players: ["A", "B"],
    targetScore: 11,
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 1, score2: 0, winner: null }] }],
  });
  hooks.clearLastUpdatePayload();

  await ctx.window.finishMatch(0, 0);
  assert.equal(hooks.getLastUpdatePayload(), null);
});

test("finishMatch válido define ganador y campeón en final", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setGameState({
    players: ["A", "B"],
    targetScore: 11,
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 11, score2: 9, winner: null }] }],
  });

  await ctx.window.finishMatch(0, 0);
  const payload = hooks.getLastUpdatePayload();
  assert.equal(payload.rounds[0].matches[0].winner, "A");
  assert.equal(payload.champion, "A");
  assert.equal(hooks.getLastToast()?.msg.includes("A"), true);
});

test("startTournament bloquea si no estan todos listos", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("p1");
  hooks.setGameState({
    players: ["p1", "p2", "p3"],
    readyPlayers: { p1: true, p2: false, p3: true },
    rounds: [],
  });
  hooks.clearLastUpdatePayload();

  await ctx.window.startTournament();
  assert.equal(hooks.getLastUpdatePayload(), null);
  assert.equal(
    hooks.getLastToast()?.msg,
    "Faltan jugadores por marcarse como listos"
  );
});

test("startTournament permite sortear cuando todos estan listos", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("p1");
  hooks.setGameState({
    players: ["p1", "p2", "p3", "p4"],
    readyPlayers: { p1: true, p2: true, p3: true, p4: true },
    rounds: [],
  });
  hooks.clearLastUpdatePayload();

  await ctx.window.startTournament();
  const payload = hooks.getLastUpdatePayload();
  assert.equal(payload.active, true);
  assert.equal(Array.isArray(payload.rounds), true);
  assert.equal(typeof payload.activeSince, "number");
});

test("showStartTournamentModal abre modal con mensaje", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentIdentity("p1");
  hooks.setGameState({
    players: ["p1", "p2"],
    targetScore: 11,
    readyPlayers: { p1: true, p2: true },
    rounds: [],
  });

  ctx.window.showStartTournamentModal();
  assert.equal(
    ctx.document.getElementById("startTournamentModal").classList.contains("hidden"),
    false
  );
  assert.equal(
    ctx.document.getElementById("startTournamentConfirmText").textContent.includes("2 jugadores"),
    true
  );
});

test("copyFinalSummary copia resumen final al portapapeles", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setGameState({
    tournamentName: "Viernes",
    targetScore: 11,
    champion: "A",
    players: ["A", "B"],
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 11, score2: 9, winner: "A", isBye: false }] }],
  });

  await ctx.window.copyFinalSummary();
  assert.equal(ctx.window.__lastClipboardText.includes("Torneo: Viernes"), true);
  assert.equal(ctx.window.__lastClipboardText.includes("Campeon: A"), true);
  assert.equal(hooks.getLastToast()?.msg, "Resumen copiado!");
});

test("saveTournamentName bloquea si no es creador", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("viewer");
  hooks.setGameState({
    tournamentName: "Viejo",
    creator: "u-admin",
    creatorName: "admin",
    players: ["admin", "viewer"],
    rounds: [],
  });
  ctx.document.getElementById("editTournamentInput").value = "Nuevo";
  hooks.clearLastUpdatePayload();

  await ctx.window.saveTournamentName();
  assert.equal(hooks.getLastUpdatePayload(), null);
  assert.equal(hooks.getLastToast()?.msg, "Solo el creador puede cambiar el nombre del torneo");
});

test("saveTournamentName actualiza nombre si es creador", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("admin");
  hooks.setGameState({
    tournamentName: "Viejo",
    creator: "u1",
    creatorName: "admin",
    players: ["admin", "viewer"],
    rounds: [],
  });
  ctx.document.getElementById("editTournamentInput").value = "Nuevo";
  hooks.clearLastUpdatePayload();

  await ctx.window.saveTournamentName();
  assert.equal(hooks.getLastUpdatePayload().tournamentName, "Nuevo");
});

test("handleLiveOperatorShortcut suma punto con Digit1 para admin", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("p1");
  hooks.setGameState({
    players: ["p1", "p2"],
    targetScore: 11,
    champion: null,
    rounds: [{ matches: [{ p1: "p1", p2: "p2", score1: 0, score2: 0, winner: null }] }],
    votes: {},
  });
  hooks.setLiveMatchIndices({ rIdx: 0, mIdx: 0 });
  ctx.document.getElementById("liveMatchModal").classList.remove("hidden");
  hooks.clearLastUpdatePayload();

  await ctx.window.handleLiveOperatorShortcut({
    code: "Digit1",
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    target: { tagName: "DIV" },
    preventDefault: () => {},
  });
  const payload = hooks.getLastUpdatePayload();
  assert.equal(payload.rounds[0].matches[0].score1, 1);
});

test("permite votar el mismo partido en torneos distintos", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentRoomId("ROOM1");
  hooks.setCurrentIdentity("espectador");
  hooks.setGameState({
    activeSince: 111,
    createdAt: "2025-01-01T00:00:00.000Z",
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 0, score2: 0, winner: null }] }],
    votes: {},
  });

  await ctx.window.voteFor(0, 0, 1);
  const firstPayload = hooks.getLastUpdatePayload();
  assert.equal(firstPayload.votes["ROOM1_r0m0"].p1, 1);

  hooks.setGameState({
    activeSince: 222,
    createdAt: "2025-01-01T00:00:00.000Z",
    rounds: [{ matches: [{ p1: "A", p2: "B", score1: 0, score2: 0, winner: null }] }],
    votes: {},
  });
  hooks.clearLastUpdatePayload();

  await ctx.window.voteFor(0, 0, 1);
  const secondPayload = hooks.getLastUpdatePayload();
  assert.equal(secondPayload.votes["ROOM1_r0m0"].p1, 1);
});

function buildRoom(overrides = {}) {
  return {
    tournamentName: "Copa",
    targetScore: 11,
    players: ["A", "B", "C"],
    playerMeta: {},
    claims: {},
    claimsMeta: {},
    readyPlayers: {},
    rounds: [],
    votes: {},
    varTrigger: 0,
    active: false,
    activeSince: null,
    champion: null,
    creator: "otro-uid",
    creatorName: "A",
    globalStats: {},
    ...overrides,
  };
}

const liveRounds = () => [
  { matches: [{ p1: "B", p2: "C", score1: 0, score2: 0, winner: null, isBye: false, status: "ready" }] },
];

test("la notificacion de turno vuelve a salir en el torneo siguiente", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  const overlay = ctx.document.getElementById("notificationOverlay");
  ctx.renderBracketView = () => {};
  hooks.enterRoom("ROOM1");
  hooks.setCurrentIdentity("B");

  ctx.window.__emitRoom(buildRoom({ active: true, activeSince: 1, rounds: liveRounds() }));
  assert.equal(overlay.classList.contains("hidden"), false);
  ctx.window.closeNotification();
  ctx.window.__emitRoom(buildRoom({ active: true, activeSince: 1, rounds: liveRounds() }));
  assert.equal(overlay.classList.contains("hidden"), true);

  ctx.window.__emitRoom(buildRoom());
  ctx.window.__emitRoom(buildRoom({ active: true, activeSince: 2, rounds: liveRounds() }));
  assert.equal(overlay.classList.contains("hidden"), false);
});

test("entrar a una sala no repite un VAR anterior", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  let varSounds = 0;
  ctx.playSound = (type) => { if (type === "var") varSounds++; };
  hooks.enterRoom("ROOM1");
  hooks.setCurrentIdentity("A");
  ctx.window.__emitRoom(buildRoom({ varTrigger: 500 }));
  assert.equal(varSounds, 0);
  ctx.window.__emitRoom(buildRoom({ varTrigger: 900 }));
  assert.equal(varSounds, 1);
});

test("se suelta la identidad si quitan al jugador o la toma otro dispositivo", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.enterRoom("ROOM1");

  hooks.setCurrentIdentity("B");
  ctx.window.__emitRoom(buildRoom({ players: ["A", "C"] }));
  assert.equal(hooks.getCurrentIdentity(), null);

  hooks.setCurrentIdentity("B");
  ctx.window.__emitRoom(
    buildRoom({ claims: { B: "otro" }, claimsMeta: { B: { clientUUID: "otro", updatedAt: Date.now() } } })
  );
  assert.equal(hooks.getCurrentIdentity(), null);
});

test("un snapshot no pisa el nombre del torneo que se esta editando", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.enterRoom("ROOM1");
  hooks.setCurrentIdentity("A");
  ctx.window.__emitRoom(buildRoom());
  ctx.window.openTournamentNameEditor();
  const input = ctx.document.getElementById("editTournamentInput");
  input.value = "Copa nue";
  ctx.window.__emitRoom(buildRoom());
  assert.equal(input.value, "Copa nue");
});

test("toggleReady escribe solo la clave del jugador", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setGameState(buildRoom());
  hooks.setCurrentIdentity("B");
  await ctx.window.toggleReady();
  assert.deepEqual({ ...hooks.getLastUpdatePayload() }, { "readyPlayers.B": true });
});

test("finalizar sin puntaje suficiente deja abierto el partido en vivo", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setGameState(buildRoom({ active: true, rounds: liveRounds() }));
  hooks.setLiveMatchIndices({ rIdx: 0, mIdx: 0 });
  const modal = ctx.document.getElementById("liveMatchModal");
  modal.classList.remove("hidden");
  await ctx.window.finishLiveMatch();
  assert.equal(modal.classList.contains("hidden"), false);
});

test("un doble toque en votar cuenta un solo voto", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.setCurrentIdentity("A");
  hooks.setGameState(buildRoom({ active: true, activeSince: 1, rounds: liveRounds() }));
  let writes = 0;
  const original = ctx.mutateRoom;
  ctx.mutateRoom = (...args) => { writes++; return original(...args); };
  await Promise.all([ctx.window.voteFor(0, 0, 1), ctx.window.voteFor(0, 0, 1)]);
  assert.equal(writes, 1);
});

test("los nombres se escapan al renderizar la lista", async () => {
  const ctx = await loadFrontendContext();
  const hooks = ctx.window.__TEST_HOOKS__;
  hooks.enterRoom("ROOM1");
  hooks.setCurrentIdentity("A");
  ctx.window.__emitRoom(buildRoom({ players: ["A", "<img src=x>"] }));
  const html = ctx.document.getElementById("playerList").innerHTML;
  assert.equal(html.includes("<img src=x>"), false);
  assert.equal(html.includes("&lt;img src=x&gt;"), true);
});
