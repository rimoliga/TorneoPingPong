import { arrayUnion } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { initFirebaseServices } from "./src/services/firebase/firebaseClient.js";
import { createRoom, patchRoom, mutateRoom, subscribeRoom } from "./src/services/firebase/roomRepository.js";
import { normalizeReadyPlayers } from "./src/domain/readyService.js";
import { isWinningState, getCloseMatchHint } from "./src/domain/scoringService.js";
import { canUseStoredIdentity, buildClaimPatch, evaluateClaimStatus, getClaimBlockedMessage, hasLostIdentity } from "./src/domain/identityService.js";
import { validatePlayerName } from "./src/domain/playerNameService.js";
import { escapeHtml, escapeForOnclick } from "./src/domain/htmlEscape.js";
import { buildMatchKey, resolveVoteScope, buildLocalVoteKey, canPlayerVoteMatch, buildNextVotes } from "./src/domain/votingService.js";
import { buildToggleReadyUpdate, validateStartTournament, buildStartTournamentConfirmation, buildTournamentNameUpdate, generateRoomCode, normalizeTargetScore, buildStartTournament, buildRemovePlayer, buildTournamentReset } from "./src/controllers/roomController.js";
import { applyScoreChange, finalizeMatch, callMatch } from "./src/controllers/matchController.js";
import { calculateTournamentStats, buildShareableTournamentSummary } from "./src/controllers/statsController.js";
import { resolveOperatorShortcutAction } from "./src/controllers/operatorShortcutController.js";
import { selectMatchCelebration, selectChampionCelebration } from "./src/controllers/celebrationController.js";
import { normalizeThemePreset, getThemeCssClass } from "./src/controllers/themeController.js";
import { collectMyTurnNotifications, detectNewWinners } from "./src/controllers/notificationController.js";
import { calculatePlayerPerformance, getGlobalPlayerStats, getProfileBadgeSets, buildBracketBadgesHtml, buildProfileUpdate } from "./src/controllers/profileController.js";
import { getFallbackFirebaseConfig, resolveFirebaseConfig, connectFirebase } from "./src/app/bootstrap.js";
import { renderSetupReadiness } from "./src/ui/components/setupReadinessView.js";
import { renderBracketView } from "./src/ui/components/bracketView.js";
import { renderLiveMatchHeader, renderLiveMatchState } from "./src/ui/components/liveMatchView.js";
import { findFeaturedMatch, renderFeaturedMatchCard } from "./src/ui/components/featuredMatchView.js";
import { showNotificationOverlayView, playVarAnimationView } from "./src/ui/components/overlayView.js";
import { renderSetupOrBracketView, syncLiveMatchModal, syncChampionAnnouncement } from "./src/ui/components/layoutView.js";
import { renderBadgeGrid, renderProfileModalView } from "./src/ui/components/profileView.js";

const injectedFirebaseConfig = typeof __firebase_config !== "undefined" ? __firebase_config : null;
const firebaseConfig = resolveFirebaseConfig(injectedFirebaseConfig, getFallbackFirebaseConfig());

let app, auth, db;
let currentRoomId = null;
let unsubscribeRoom = null;
let winnerAcknowledged = false;
let audioCtx = null;
let liveMatchIndices = null;
let previousRounds = null;
let lastVarTime = 0;
let currentUserIdentity = null;
let notifiedMatches = new Set();
let clientUUID = localStorage.getItem('p_pong_client_id') || crypto.randomUUID();
let claimHeartbeatInterval = null;
let appliedTheme = null;
let lastCelebratedPoint = null;
let identityChangeInProgress = false;
let toastTimeout = null;
let scoreQueue = Promise.resolve();
localStorage.setItem('p_pong_client_id', clientUUID);
const CLAIM_STALE_MS = 2 * 60 * 1000;
const CLAIM_HEARTBEAT_MS = 30 * 1000;
const _urlParams = (() => { try { return (typeof URLSearchParams !== 'undefined' && typeof location !== 'undefined') ? new URLSearchParams(location.search) : { get: () => null }; } catch (_) { return { get: () => null }; } })();
const tvMode = _urlParams.get('mode') === 'tv';
const urlRoomCode = (_urlParams.get('room') || '').toUpperCase() || null;

let gameState = { tournamentName: "Torneo sin nombre", targetScore: 11, players: [], playerMeta: {}, claims: {}, claimsMeta: {}, rounds: [], votes: {}, varTrigger: 0, active: false, champion: null, globalStats: {}, readyPlayers: {}, creatorName: null, themePreset: "arcade" };

// --- UTILS DECLARATIONS ---
function patchCurrentRoom(patch) { return patchRoom(db, window.DB_PATH_PREFIX, currentRoomId, patch); }
function mutateCurrentRoom(mutator) { return mutateRoom(db, window.DB_PATH_PREFIX, currentRoomId, mutator); }
function getAvatar(name, size = 24) { const seed = encodeURIComponent(name.replace(/\s/g, '')); const url = `https://api.dicebear.com/7.x/adventurer-neutral/svg?seed=${seed}&backgroundColor=transparent`; return `<img src="${url}" width="${size}" height="${size}" class="rounded-full bg-white/10 avatar-img" alt="${escapeHtml(name)}">`; }

function showToast(msg, type) {
    const toast = document.getElementById('toast'); toast.textContent = msg; toast.className = `fixed bottom-4 right-4 px-6 py-3 rounded-lg shadow-xl transition-all duration-300 z-[90] ${type === 'error' ? 'bg-red-600' : 'bg-blue-600'} text-white`; toast.classList.remove('translate-y-20', 'opacity-0'); clearTimeout(toastTimeout); toastTimeout = setTimeout(() => toast.classList.add('translate-y-20', 'opacity-0'), 3000);
}

function playSound(type, vol = 0.1) {
    if (!audioCtx) return;
    const osc = audioCtx.createOscillator(); const gain = audioCtx.createGain();
    osc.connect(gain); gain.connect(audioCtx.destination);
    if (type === 'ping') { osc.type = 'sine'; osc.frequency.setValueAtTime(600, audioCtx.currentTime); osc.frequency.exponentialRampToValueAtTime(100, audioCtx.currentTime + 0.1); gain.gain.setValueAtTime(vol, audioCtx.currentTime); gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.1); osc.start(); osc.stop(audioCtx.currentTime + 0.1); }
    else if (type === 'win') { osc.type = 'triangle'; osc.frequency.setValueAtTime(440, audioCtx.currentTime); osc.frequency.setValueAtTime(554, audioCtx.currentTime + 0.1); osc.frequency.setValueAtTime(659, audioCtx.currentTime + 0.2); gain.gain.setValueAtTime(vol, audioCtx.currentTime); gain.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.6); osc.start(); osc.stop(audioCtx.currentTime + 0.6); }
    else if (type === 'var') { const buf = audioCtx.createBuffer(1, audioCtx.sampleRate * 2, audioCtx.sampleRate); const d = buf.getChannelData(0); for (let i = 0; i < buf.length; i++) d[i] = Math.random() * 2 - 1; const n = audioCtx.createBufferSource(); n.buffer = buf; const g = audioCtx.createGain(); g.gain.setValueAtTime(0.05, audioCtx.currentTime); n.connect(g); g.connect(audioCtx.destination); n.start(); }
    else if (type === 'notify') { osc.type = 'square'; osc.frequency.setValueAtTime(880, audioCtx.currentTime); osc.frequency.setValueAtTime(880, audioCtx.currentTime + 0.1); osc.frequency.setValueAtTime(1100, audioCtx.currentTime + 0.2); gain.gain.setValueAtTime(vol, audioCtx.currentTime); gain.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.5); osc.start(); osc.stop(audioCtx.currentTime + 0.5); }
}

// EXPOSE TO WINDOW
window.getAvatar = getAvatar;
window.showToast = showToast;
window.playSound = playSound;

window.initAudio = function () {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const btn = document.getElementById('audioBtn');
        if (btn) { btn.innerHTML = "<i class='fas fa-check'></i> Audio Activado"; btn.classList.replace('text-slate-300', 'text-blue-400'); btn.classList.replace('border-slate-700', 'border-blue-500'); }
        playSound('ping', 0.01);
    } else if (audioCtx.state === 'suspended') audioCtx.resume();
}

async function initApp() {
    const connected = await connectFirebase({
        firebaseConfig,
        initFirebaseServices,
        onStatus: updateStatus,
    });
    if (!connected) return;
    ({ app, auth, db } = connected);
    window.DB_PATH_PREFIX = connected.dbPathPrefix;
    if (urlRoomCode) enterRoom(urlRoomCode);
    if (tvMode) {
        const badge = document.getElementById('tvModeBadge');
        if (badge) badge.classList.remove('hidden');
    }
}
function updateStatus(msg, colorClass) { const el = document.getElementById('connectionStatus'); if (el) { el.innerHTML = `<i class="fas fa-wifi"></i> ${msg}`; el.className = `text-xs font-mono ${colorClass}`; } }
function getReadyPlayers() {
    return normalizeReadyPlayers(gameState.players, gameState.readyPlayers);
}

function getClaimsMeta() { return gameState.claimsMeta || {}; }
function applyRoomTheme() {
    const body = document.body;
    if (!body?.classList) return;
    body.classList.remove("theme-arcade", "theme-sunset", "theme-forest");
    body.classList.add(getThemeCssClass(gameState.themePreset));
    // Solo al cambiar el tema: cada snapshot pisaria lo que el admin esta eligiendo.
    const theme = normalizeThemePreset(gameState.themePreset);
    const roomThemeSelect = document.getElementById("roomThemeSelect");
    if (roomThemeSelect && theme !== appliedTheme) roomThemeSelect.value = theme;
    appliedTheme = theme;
}
function getClaimStatus(name, room = gameState) {
    return evaluateClaimStatus(name, room.players || [], room.claims, room.claimsMeta, clientUUID, CLAIM_STALE_MS);
}

function isRoomAdmin() {
    if (auth?.currentUser && gameState.creator === auth.currentUser.uid) return true;
    if (currentUserIdentity && gameState.creatorName && currentUserIdentity === gameState.creatorName) return true;
    if (!gameState.creatorName && gameState.players.length > 0 && currentUserIdentity === gameState.players[0]) return true;
    if (!gameState.creator && gameState.players.length > 0 && currentUserIdentity === gameState.players[0]) return true;
    return false;
}

function stopClaimHeartbeat() {
    if (claimHeartbeatInterval) {
        clearInterval(claimHeartbeatInterval);
        claimHeartbeatInterval = null;
    }
}

// Renueva el claim solo si sigue siendo nuestro (o quedo libre).
async function touchClaim(name) {
    if (!name || !currentRoomId) return;
    await mutateCurrentRoom((room) => (getClaimStatus(name, room).ok ? { ok: true, patch: buildClaimPatch(name, clientUUID) } : { ok: false }));
}

function startClaimHeartbeat(name) {
    stopClaimHeartbeat();
    claimHeartbeatInterval = setInterval(() => {
        if (!currentRoomId || !currentUserIdentity) return;
        touchClaim(name).catch(() => { });
    }, CLAIM_HEARTBEAT_MS);
}

function checkIdentity() {
    if (tvMode) {
        document.getElementById('identitySection').classList.add('hidden');
        return true;
    }
    const storedName = localStorage.getItem(`p_pong_identity_${currentRoomId}`);
    const canUseStored = canUseStoredIdentity(storedName, gameState.players, gameState.claims, getClaimsMeta(), clientUUID, CLAIM_STALE_MS);
    if (canUseStored) {
        setIdentity(storedName);
        touchClaim(storedName).catch(() => { });
        return true;
    }
    document.getElementById('identitySection').classList.remove('hidden');
    document.getElementById('setupSection').classList.add('hidden');
    document.getElementById('bracketSection').classList.add('hidden');
    if (isRoomAdmin()) document.getElementById('adminAddPanel').classList.remove('hidden');
    else document.getElementById('adminAddPanel').classList.add('hidden');
    const list = document.getElementById('identityList'); list.innerHTML = '';
    gameState.players.forEach(p => {
        const claimStatus = getClaimStatus(p);
        const isClaimed = !claimStatus.ok;
        const lockStyle = isClaimed ? 'opacity-50 cursor-not-allowed grayscale' : 'hover:bg-slate-700/50 cursor-pointer hover:border-cyan-500/50';
        const icon = isClaimed ? '<i class="fas fa-lock text-red-400"></i>' : getAvatar(p, 32);
        list.innerHTML += `<button onclick="claimIdentity('${escapeForOnclick(p)}')" class="w-full flex items-center gap-3 p-3 bg-slate-800/30 rounded-lg border border-slate-700/50 transition-all text-left ${lockStyle}">${icon}<span class="font-bold text-white">${escapeHtml(p)} ${isClaimed ? '(Ocupado)' : ''}</span></button>`;
    });
    return false;
}

async function addPlayerFromInputs(nameInputId, nickInputId) {
    const nameInput = document.getElementById(nameInputId);
    const nickInput = document.getElementById(nickInputId);
    const validation = validatePlayerName(nameInput.value);
    if (!validation.ok) return showToast(validation.error, "error");
    const { name } = validation;
    if (gameState.players.includes(name)) return showToast("Nombre ocupado", "error");
    const nick = nickInput.value.trim();
    const updateData = { players: arrayUnion(name), [`readyPlayers.${name}`]: false };
    if (nick) updateData[`playerMeta.${name}`] = { nickname: nick };
    await patchCurrentRoom(updateData);
    nameInput.value = ''; nickInput.value = ''; playSound('ping');
}
window.adminQuickAdd = () => addPlayerFromInputs('adminAddInput', 'adminNickInput');
window.addPlayer = () => addPlayerFromInputs('playerInput', 'playerNickInput');

function adoptIdentity(name) {
    localStorage.setItem(`p_pong_identity_${currentRoomId}`, name);
    setIdentity(name);
    syncUI();
}

window.claimIdentity = async function (name) {
    const result = await mutateCurrentRoom((room) => {
        const claimStatus = getClaimStatus(name, room);
        if (!claimStatus.ok) return { ok: false, error: getClaimBlockedMessage(claimStatus) };
        return { ok: true, patch: buildClaimPatch(name, clientUUID, true) };
    });
    if (!result.ok) return showToast(result.error, "error");
    adoptIdentity(name);
}

window.registerNewIdentity = async function () {
    const validation = validatePlayerName(document.getElementById('newIdentityInput').value);
    if (!validation.ok) return showToast(validation.error, "error");
    const { name } = validation;
    const nick = document.getElementById('newIdentityNick').value.trim();
    const result = await mutateCurrentRoom((room) => {
        const players = room.players || [];
        if (players.includes(name)) {
            const claimStatus = getClaimStatus(name, room);
            return { ok: false, error: claimStatus.ok ? "Ese nombre ya existe. Seleccionalo en la lista." : getClaimBlockedMessage(claimStatus) };
        }
        const patch = { players: [...players, name], ...buildClaimPatch(name, clientUUID, true) };
        if (nick) patch[`playerMeta.${name}`] = { nickname: nick };
        return { ok: true, patch };
    });
    if (!result.ok) return showToast(result.error, "error");
    adoptIdentity(name);
}

function clearIdentity() {
    stopClaimHeartbeat();
    currentUserIdentity = null;
    document.getElementById('welcomeMsg').classList.add('hidden');
    document.getElementById('profileBtn').classList.add('hidden');
}

function setIdentity(name) {
    currentUserIdentity = name;
    startClaimHeartbeat(name);
    document.getElementById('identitySection').classList.add('hidden');
    document.getElementById('welcomeMsg').classList.remove('hidden');
    document.getElementById('userIdName').textContent = name;
    document.getElementById('profileBtn').classList.remove('hidden');
    document.getElementById('headerAvatar').innerHTML = getAvatar(name, 24);
}

window.switchProfileTab = function (tab) {
    const cur = document.getElementById('statsCurrent'); const glob = document.getElementById('statsGlobal');
    const btnC = document.getElementById('tabCurrent'); const btnG = document.getElementById('tabGlobal');
    if (tab === 'current') { cur.classList.remove('hidden'); glob.classList.add('hidden'); btnC.classList.add('text-blue-400', 'border-blue-400'); btnC.classList.remove('text-slate-500', 'border-transparent'); btnG.classList.remove('text-indigo-400', 'border-indigo-400'); btnG.classList.add('text-slate-500', 'border-transparent'); }
    else { cur.classList.add('hidden'); glob.classList.remove('hidden'); btnG.classList.add('text-indigo-400', 'border-indigo-400'); btnG.classList.remove('text-slate-500', 'border-transparent'); btnC.classList.remove('text-blue-400', 'border-blue-400'); btnC.classList.add('text-slate-500', 'border-transparent'); }
}

window.toggleEditProfile = function () {
    const display = document.getElementById('profileDisplay');
    const edit = document.getElementById('profileEdit');
    if (display.classList.contains('hidden')) {
        display.classList.remove('hidden'); edit.classList.add('hidden');
    } else {
        display.classList.add('hidden'); edit.classList.remove('hidden');
        const p = currentUserIdentity;
        document.getElementById('editNameInput').value = p;
        document.getElementById('editNickInput').value = gameState.playerMeta[p]?.nickname || "";
    }
}

window.saveProfileChanges = async function () {
    const validation = validatePlayerName(document.getElementById('editNameInput').value);
    if (!validation.ok) return showToast(validation.error, "error");
    const change = {
        oldName: currentUserIdentity,
        newName: validation.name,
        nickname: document.getElementById('editNickInput').value.trim(),
        clientUUID,
    };
    // El snapshot con el nombre nuevo puede llegar antes de adoptarlo aca.
    identityChangeInProgress = true;
    try {
        const result = await mutateCurrentRoom((room) => buildProfileUpdate(room, change));
        if (!result.ok) return showToast(result.error, "error");
        adoptIdentity(change.newName);
    } finally {
        identityChangeInProgress = false;
    }
    window.showProfileModal();
    showToast("Perfil actualizado");
}

window.showProfileModal = function (playerName) {
    const p = playerName || currentUserIdentity;
    if (!p) return;
    const target = gameState.targetScore || 11;
    const perf = calculatePlayerPerformance(gameState.rounds, p, target);
    const gStats = getGlobalPlayerStats(gameState.globalStats, p);
    renderProfileModalView(document, {
        playerName: p,
        nickname: gameState.playerMeta[p]?.nickname || "",
        avatarHtml: getAvatar(p, 80),
        canEdit: p === currentUserIdentity,
        perf,
        globalStats: gStats,
    });
    const badgeSets = getProfileBadgeSets(perf, gStats);
    renderBadgeGrid(document, "badgesContainerCurrent", badgeSets.currentBadges);
    renderBadgeGrid(document, "badgesContainerGlobal", badgeSets.globalBadges);
    renderH2HSection(p);
    window.switchProfileTab('current');
}

function renderH2HSection(playerName) {
    const section = document.getElementById('h2hSection');
    const list = document.getElementById('h2hList');
    if (!section || !list) return;
    const h2h = {};
    (gameState.rounds || []).forEach(r => {
        (r.matches || []).forEach(m => {
            if (m.isBye || !m.winner || (!m.p1 && !m.p2)) return;
            if (m.p1 === playerName || m.p2 === playerName) {
                const opp = m.p1 === playerName ? m.p2 : m.p1;
                if (!opp) return;
                if (!h2h[opp]) h2h[opp] = { won: 0, lost: 0 };
                if (m.winner === playerName) h2h[opp].won++; else h2h[opp].lost++;
            }
        });
    });
    const entries = Object.entries(h2h);
    if (entries.length === 0) { section.classList.add('hidden'); return; }
    section.classList.remove('hidden');
    list.innerHTML = '';
    entries.forEach(([opp, rec]) => {
        const total = rec.won + rec.lost;
        const pct = total === 0 ? 50 : Math.round((rec.won / total) * 100);
        const color = rec.won > rec.lost ? 'text-emerald-400' : rec.won < rec.lost ? 'text-red-400' : 'text-slate-400';
        list.innerHTML += `<div class="flex items-center justify-between bg-slate-800/30 rounded px-2 py-1"><div class="flex items-center gap-2 text-xs">${getAvatar(opp, 20)}<span class="clickable-name" onclick="showProfileModal('${escapeForOnclick(opp)}')">${escapeHtml(opp)}</span></div><span class="font-mono font-bold text-xs ${color}">${rec.won}–${rec.lost} <span class="text-slate-500">(${pct}%)</span></span></div>`;
    });
}
window.closeProfileModal = function () { document.getElementById('profileModal').classList.add('hidden'); }

window.confirmReset = async function () {
    const result = await mutateCurrentRoom((room) => buildTournamentReset(room));
    if (!result.ok) showToast(result.error, "error");
    closeResetModal();
    closeLiveMatch();
}

window.createRoom = async function () {
    if (!auth?.currentUser) return showToast("Conectando...", "error");
    initAudio();
    const tName = document.getElementById('tourneyNameInput').value.trim() || "Torneo sin nombre";
    const cName = document.getElementById('creatorNameInput').value.trim();
    if (cName) {
        const validation = validatePlayerName(cName);
        if (!validation.ok) return showToast(validation.error, "error");
    }
    const target = normalizeTargetScore(document.getElementById('pointsInput').value);
    const themePreset = normalizeThemePreset(document.getElementById("themePresetInput")?.value);

    const initialPlayers = cName ? [cName] : [];
    const initialClaims = {};
    const initialClaimsMeta = {};
    const initialReadyPlayers = {};
    if (cName) initialClaims[cName] = clientUUID;
    if (cName) initialClaimsMeta[cName] = { clientUUID, updatedAt: Date.now() };
    if (cName) initialReadyPlayers[cName] = false;

    try {
        const roomData = {
            tournamentName: tName,
            targetScore: target,
            players: initialPlayers,
            playerMeta: {},
            claims: initialClaims,
            claimsMeta: initialClaimsMeta,
            rounds: [],
            votes: {},
            varTrigger: 0,
            active: false,
            activeSince: null,
            champion: null,
            globalStats: {},
            readyPlayers: initialReadyPlayers,
            createdAt: new Date().toISOString(),
            creator: auth.currentUser.uid,
            creatorName: cName || null,
            themePreset
        };
        let code = null;
        for (let attempt = 0; attempt < 5 && !code; attempt++) {
            const candidate = generateRoomCode();
            if (await createRoom(db, window.DB_PATH_PREFIX, candidate, roomData)) code = candidate;
        }
        if (!code) return showToast("No se pudo generar un codigo de sala. Reintenta.", "error");

        if (cName) localStorage.setItem(`p_pong_identity_${code}`, cName);
        enterRoom(code);
    } catch (e) { showToast("Error: " + e.message, "error"); }
}

window.joinRoom = function () { const code = document.getElementById('joinCodeInput').value.trim().toUpperCase(); if (code.length < 2) return showToast("Codigo invalido", "error"); if (!db) return showToast("Conectando...", "error"); initAudio(); enterRoom(code); }

function enterRoom(code) {
    if (unsubscribeRoom) unsubscribeRoom(); currentRoomId = code;
    document.getElementById('lobbySection').classList.add('hidden'); document.getElementById('roomDisplay').classList.remove('hidden'); document.getElementById('roomCodeDisplay').textContent = code;
    previousRounds = null; lastVarTime = null; winnerAcknowledged = false; notifiedMatches.clear();
    unsubscribeRoom = subscribeRoom(db, window.DB_PATH_PREFIX, code, (snap) => {
        if (snap.exists()) {
            const newData = snap.data();
            if (gameState.active && previousRounds && newData.rounds) checkForNewWinners(newData.rounds);
            // El primer snapshot solo fija la referencia: no repetir un VAR viejo al entrar.
            if (lastVarTime !== null && newData.varTrigger > lastVarTime) playVarAnimation();
            lastVarTime = newData.varTrigger || 0;
            // Los IDs de partido se repiten entre torneos.
            if (newData.activeSince !== gameState.activeSince) notifiedMatches.clear();
            gameState = newData;
            if (!gameState.votes) gameState.votes = {}; if (!gameState.playerMeta) gameState.playerMeta = {}; if (!gameState.claims) gameState.claims = {}; if (!gameState.claimsMeta) gameState.claimsMeta = {}; if (!gameState.globalStats) gameState.globalStats = {}; if (!gameState.readyPlayers) gameState.readyPlayers = {}; if (!gameState.themePreset) gameState.themePreset = "arcade";
            const lostIdentity = currentUserIdentity && !identityChangeInProgress
                && hasLostIdentity(currentUserIdentity, gameState.players, gameState.claims, getClaimsMeta(), clientUUID, CLAIM_STALE_MS);
            if (lostIdentity) { clearIdentity(); closeLiveMatch(); }
            syncUI(); checkMyTurn();
            if (lostIdentity && !currentUserIdentity) showToast("Tu nombre ya no esta disponible. Elegi tu identidad de nuevo.", "error");
            // Despues de renderizar: el bracket lo compara para animar al ganador nuevo.
            previousRounds = structuredClone(gameState.rounds || []);
        } else { showToast("Sala no encontrada", "error"); exitRoom(); }
    }, (error) => { console.error(error); updateStatus("Sin acceso a la sala", "text-red-500"); showToast("Se perdio la conexion con la sala. Recarga la pagina.", "error"); });
}
function exitRoom() { if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; } clearIdentity(); closeLiveMatch(); currentRoomId = null; document.getElementById('lobbySection').classList.remove('hidden'); document.getElementById('setupSection').classList.add('hidden'); document.getElementById('identitySection').classList.add('hidden'); document.getElementById('bracketSection').classList.add('hidden'); document.getElementById('roomDisplay').classList.add('hidden'); }

function syncUI() {
    if (!currentUserIdentity) { if (!checkIdentity()) return; }
    applyRoomTheme();
    if (gameState.tournamentName) document.getElementById('mainTitle').innerHTML = escapeHtml(gameState.tournamentName.toUpperCase()).replaceAll(' ', '<br>');
    const target = gameState.targetScore || 11; document.getElementById('rulesDisplay').textContent = `A ${target} Puntos`;

    const isCreator = isRoomAdmin();
    const editTournamentBtn = document.getElementById("editTournamentBtn");
    const editTournamentPanel = document.getElementById("editTournamentPanel");
    const editTournamentInput = document.getElementById("editTournamentInput");
    if (editTournamentBtn) {
        if (isCreator) editTournamentBtn.classList.remove("hidden");
        else editTournamentBtn.classList.add("hidden");
    }
    if (editTournamentPanel && !isCreator) editTournamentPanel.classList.add("hidden");
    if (editTournamentInput && editTournamentPanel?.classList.contains("hidden")) editTournamentInput.value = gameState.tournamentName || "Torneo sin nombre";
    const themeControl = document.getElementById("roomThemeControl");
    if (themeControl) {
        if (isCreator) themeControl.classList.remove("hidden");
        else themeControl.classList.add("hidden");
    }

    const resetBtn = document.getElementById('resetBtn'); if (isCreator) resetBtn.classList.remove('hidden'); else resetBtn.classList.add('hidden');
    const winnerResetBtn = document.getElementById('winnerResetBtn'); if (isCreator) winnerResetBtn.classList.remove('hidden'); else winnerResetBtn.classList.add('hidden');
    renderSetupOrBracketView(document, { active: gameState.active, isCreator, currentUserIdentity }, { renderFeaturedMatch, renderBracket, renderPlayerList });
    syncLiveMatchModal(document, gameState.rounds, liveMatchIndices, { updateLiveMatchUI, closeLiveMatch });
    winnerAcknowledged = syncChampionAnnouncement(document, { champion: gameState.champion, winnerAcknowledged }, { getAvatar, confetti, playSound, getChampionCelebration: (champion) => selectChampionCelebration(champion, Math.random) });
    if (!document.getElementById('statsModal').classList.contains('hidden')) calculateAndRenderStats();
}

window.callToPlay = async function (rIdx, mIdx) { const result = await mutateCurrentRoom((room) => callMatch(room, rIdx, mIdx)); if (!result.ok) return showToast(result.error, "error"); showToast("Jugadores llamados!"); }
function checkMyTurn() { if (tvMode || !currentUserIdentity || !gameState.active) return; const nextIds = collectMyTurnNotifications(gameState.rounds, currentUserIdentity, notifiedMatches); if (nextIds.length > 0) { nextIds.forEach(id => notifiedMatches.add(id)); showNotificationOverlay(); } }
function showNotificationOverlay() { showNotificationOverlayView(document, navigator, playSound); }
window.closeNotification = function () { document.getElementById('notificationOverlay').classList.add('hidden'); }
function checkForNewWinners(newRounds) { const winners = detectNewWinners(previousRounds, newRounds); winners.forEach((winner) => showToast(`${winner} gano su partido!`)); if (winners.length > 0) { confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } }); playSound('win', 0.3); } }
window.triggerVar = async function () { await patchCurrentRoom({ varTrigger: Date.now() }); }
function playVarAnimation() { playVarAnimationView(document, playSound, setTimeout, Math.random); }

function renderFeaturedMatch() {
    const container = document.getElementById('featuredMatchContainer');
    const featured = findFeaturedMatch(gameState.rounds);
    renderFeaturedMatchCard({
        container,
        featured,
        currentRoomId,
        votesByMatch: gameState.votes,
        currentUserIdentity,
        getAvatar,
        getPlayerBadges,
    });
}

window.openLiveMatch = function (rIdx, mIdx) { const match = gameState.rounds[rIdx].matches[mIdx]; if (match.isBye) return; liveMatchIndices = { rIdx, mIdx }; renderLiveMatchHeader({ documentRef: document, match, getAvatar, playerMeta: gameState.playerMeta }); updateLiveMatchUI(match); document.getElementById('liveMatchModal').classList.remove('hidden'); }
window.closeLiveMatch = function () { document.getElementById('liveMatchModal').classList.add('hidden'); liveMatchIndices = null; }
function updateLiveMatchUI(match) { const target = gameState.targetScore || 11; const { shouldCelebrate } = renderLiveMatchState({ documentRef: document, match, liveMatchIndices, currentRoomId, votesByMatch: gameState.votes, currentUserIdentity, targetScore: target, isWinningState, getCloseMatchHint }); const point = shouldCelebrate ? `${liveMatchIndices.rIdx}-${liveMatchIndices.mIdx}` : null; if (point && point !== lastCelebratedPoint) confetti({ particleCount: 50, spread: 60, origin: { y: 0.7 } }); lastCelebratedPoint = point; }
window.voteFor = async function (...args) {
    let [rIdx, mIdx, playerNum] = args;
    if (args.length === 1) {
        if (!liveMatchIndices) return;
        ({ rIdx, mIdx } = liveMatchIndices);
        [playerNum] = args;
    }
    const match = gameState.rounds[rIdx].matches[mIdx];
    if (match.winner) return showToast("El partido ya termino", "error");
    if (!canPlayerVoteMatch(match, currentUserIdentity)) return showToast("No puedes votar en tu propio partido", "error");
    const matchKey = buildMatchKey(currentRoomId, rIdx, mIdx);
    const localVoteKey = buildLocalVoteKey(matchKey, resolveVoteScope(gameState.activeSince, gameState.createdAt));
    if (localStorage.getItem(localVoteKey)) return showToast("Ya votaste en este partido", "error");
    // Se marca antes de escribir para que un doble toque no cuente dos votos.
    localStorage.setItem(localVoteKey, "true");
    try {
        const result = await mutateCurrentRoom((room) => ({ ok: true, patch: { votes: buildNextVotes(room.votes, matchKey, playerNum) } }));
        if (!result.ok) throw new Error(result.error);
    } catch (error) {
        localStorage.removeItem(localVoteKey);
        throw error;
    }
    showToast("Voto registrado!");
    playSound('ping', 0.05);
}
window.toggleReady = async function () {
    const result = buildToggleReadyUpdate(currentUserIdentity, getReadyPlayers());
    if (!result.ok) return showToast(result.error, "error");
    // Solo la clave propia: escribir el mapa entero pisaria a quien marque LISTO a la vez.
    await patchCurrentRoom({ [`readyPlayers.${currentUserIdentity}`]: result.nextReadyPlayers[currentUserIdentity] });
};
window.liveScore = async function (playerNum, delta) {
    if (!liveMatchIndices) return;
    const change = { ...liveMatchIndices, playerNum, delta };
    const preview = applyScoreChange(gameState, change);
    if (!preview.ok) return;
    // Se muestra al instante y se confirma en una transaccion sobre la sala actual,
    // para no pisar otros partidos que se esten jugando a la vez.
    const { champion } = gameState;
    Object.assign(gameState, preview.patch);
    updateLiveMatchUI(gameState.rounds[change.rIdx].matches[change.mIdx]);
    if (delta > 0) playSound('ping');

    const roomId = currentRoomId;
    const write = scoreQueue.then(() => mutateRoom(db, window.DB_PATH_PREFIX, roomId, (room) => applyScoreChange(room, change)));
    scoreQueue = write.catch(() => { });
    const result = await write.catch((error) => { console.error(error); return { ok: false, error: "No se pudo guardar el punto. Revisa la conexion." }; });
    if (result.ok || roomId !== currentRoomId) return;
    if (result.error) showToast(result.error, "error");
    if (previousRounds) { gameState.rounds = structuredClone(previousRounds); gameState.champion = champion; syncUI(); }
}
window.finishLiveMatch = async function () {
    if (!liveMatchIndices) return;
    const { rIdx, mIdx } = liveMatchIndices;
    if (await finishMatch(rIdx, mIdx)) closeLiveMatch();
}
window.removePlayer = async function (idx) { const name = gameState.players[idx]; if (!name) return; await mutateCurrentRoom((room) => buildRemovePlayer(room, name)); }

window.startTournament = async function () {
    const result = await mutateCurrentRoom((room) => buildStartTournament(room));
    closeStartTournamentModal();
    if (!result.ok) return showToast(result.error, "error");
    playSound('win', 0.2);
}

// Devuelve true si el partido quedo finalizado.
window.finishMatch = async function (rIdx, mIdx) {
    await scoreQueue;
    const result = await mutateCurrentRoom((room) => finalizeMatch(room, rIdx, mIdx));
    if (!result.ok) { showToast(result.error, "error"); return false; }
    const celebration = selectMatchCelebration(result, Math.random);
    showToast(celebration.message);
    confetti(celebration.confetti);
    playSound('win');
    return true;
}

function getPlayerBadges(name) {
    const target = gameState.targetScore || 11;
    const perf = calculatePlayerPerformance(gameState.rounds, name, target);
    return buildBracketBadgesHtml(perf);
}


window.showStatsModal = function () { document.getElementById('statsModal').classList.remove('hidden'); calculateAndRenderStats(); }
window.closeStatsModal = function () { document.getElementById('statsModal').classList.add('hidden'); }
window.showHistoryModal = function () {
    const modal = document.getElementById('historyModal');
    const list = document.getElementById('historyList');
    if (!modal || !list) return;
    const history = Array.isArray(gameState.tournamentHistory) ? gameState.tournamentHistory : [];
    if (history.length === 0) {
        list.innerHTML = '<p class="text-slate-500 text-xs text-center py-4">Aún no hay torneos completados.</p>';
    } else {
        list.innerHTML = '';
        [...history].reverse().forEach((entry) => {
            const date = entry.date ? new Date(entry.date).toLocaleDateString('es', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
            const champHtml = entry.champion ? `<span class="text-yellow-400 font-bold">${escapeHtml(entry.champion)} 🏆</span>` : '<span class="text-slate-500">Sin campeón</span>';
            list.innerHTML += `<div class="bg-slate-800/40 rounded-lg px-3 py-2 border border-slate-700/30"><div class="flex justify-between items-center"><span class="text-xs font-bold text-white truncate">${escapeHtml(entry.name || 'Torneo')}</span><span class="text-[10px] text-slate-500 ml-2 shrink-0">${date}</span></div><div class="text-xs mt-1">${champHtml}</div><div class="text-[10px] text-slate-500 mt-0.5">${(entry.players || []).length} jugadores · A ${entry.targetScore || '?'} puntos</div></div>`;
        });
    }
    modal.classList.remove('hidden');
}
window.closeHistoryModal = function () { document.getElementById('historyModal').classList.add('hidden'); }
function calculateAndRenderStats() {
    const sortedStats = calculateTournamentStats(gameState.players, gameState.rounds);
    const tbody = document.getElementById('statsTableBody'); tbody.innerHTML = '';
    sortedStats.forEach((s, i) => { const isLeader = i === 0 && s.won > 0; const rowClass = isLeader ? 'bg-yellow-500/20 text-yellow-200' : 'border-b border-slate-700/30 text-slate-300'; const isMe = s.name === currentUserIdentity; tbody.innerHTML += `<tr class="${rowClass}"> <td class="py-2 pl-2 font-mono text-slate-500/70">${i + 1}</td> <td class="py-2 flex items-center gap-2 clickable-name" onclick="showProfileModal('${escapeForOnclick(s.name)}')">${getAvatar(s.name, 24)} <span class="${isLeader ? 'font-bold' : ''} ${isMe ? 'me-highlight' : ''}">${escapeHtml(s.name)}</span></td> <td class="py-2 text-center font-mono">${s.played}</td> <td class="py-2 text-center font-mono font-bold">${s.won}</td> <td class="py-2 text-center font-mono text-xs ${s.diff > 0 ? 'text-green-400' : 'text-red-400'}">${s.diff > 0 ? '+' : ''}${s.diff}</td> </tr>`; });
}
window.copyRoomCode = function () { const code = document.getElementById('roomCodeDisplay').textContent; if (!navigator?.clipboard?.writeText) return showToast("Clipboard no disponible", "error"); navigator.clipboard.writeText(code).then(() => showToast("Codigo copiado!"), () => showToast("No se pudo copiar", "error")); }
window.openTvMode = function () { if (!currentRoomId) return; const url = `${location.origin}${location.pathname}?room=${currentRoomId}&mode=tv`; window.open(url, '_blank'); }
window.openQrModal = function () {
    if (!currentRoomId) return;
    const modal = document.getElementById('qrModal');
    const canvas = document.getElementById('qrCanvas');
    const label = document.getElementById('qrRoomCode');
    if (!modal || !canvas || typeof QRCode === 'undefined') return showToast("QR no disponible", "error");
    const url = `${location.origin}${location.pathname}?room=${currentRoomId}`;
    canvas.innerHTML = '';
    new QRCode(canvas, { text: url, width: 200, height: 200, colorDark: '#0f172a', colorLight: '#e2e8f0' });
    label.textContent = `SALA: ${currentRoomId}`;
    modal.classList.remove('hidden');
}
window.closeQrModal = function () { document.getElementById('qrModal').classList.add('hidden'); }
window.openTournamentNameEditor = function () {
    if (!isRoomAdmin()) return showToast("Solo el creador puede cambiar el nombre del torneo", "error");
    const panel = document.getElementById("editTournamentPanel");
    const input = document.getElementById("editTournamentInput");
    if (input) input.value = gameState.tournamentName || "Torneo sin nombre";
    if (panel) panel.classList.remove("hidden");
}
window.closeTournamentNameEditor = function () {
    const panel = document.getElementById("editTournamentPanel");
    if (panel) panel.classList.add("hidden");
}
window.saveTournamentName = async function () {
    const input = document.getElementById("editTournamentInput");
    const nextName = input?.value || "";
    const result = buildTournamentNameUpdate({
        isCreator: isRoomAdmin(),
        currentName: gameState.tournamentName,
        nextName,
    });
    if (!result.ok) return showToast(result.error, "error");
    await patchCurrentRoom({ tournamentName: result.tournamentName });
    closeTournamentNameEditor();
    showToast("Nombre del torneo actualizado");
}
window.updateRoomTheme = async function () {
    if (!isRoomAdmin()) return showToast("Solo el admin puede cambiar el tema", "error");
    const nextTheme = normalizeThemePreset(document.getElementById("roomThemeSelect")?.value);
    if (nextTheme === normalizeThemePreset(gameState.themePreset)) return;
    await patchCurrentRoom({ themePreset: nextTheme });
    showToast("Tema actualizado");
}
window.copyFinalSummary = async function () {
    const summary = buildShareableTournamentSummary({
        tournamentName: gameState.tournamentName,
        targetScore: gameState.targetScore,
        champion: gameState.champion,
        players: gameState.players,
        rounds: gameState.rounds,
        roomCode: currentRoomId,
    });
    if (!navigator?.clipboard?.writeText) return showToast("Clipboard no disponible", "error");
    try {
        await navigator.clipboard.writeText(summary);
        showToast("Resumen copiado!");
    } catch (_error) {
        showToast("No se pudo copiar", "error");
    }
}
window.toggleFullScreen = function () { if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(e => console.log(e)); else if (document.exitFullscreen) document.exitFullscreen(); }
window.handleEnter = (e) => { if (e.key === 'Enter') addPlayer(); };
window.showResetModal = () => document.getElementById('resetModal').classList.remove('hidden');
window.closeResetModal = () => document.getElementById('resetModal').classList.add('hidden');
window.showStartTournamentModal = function () {
    const validation = validateStartTournament(gameState.players, getReadyPlayers());
    if (!validation.ok) return showToast(validation.error, "error");
    const textEl = document.getElementById("startTournamentConfirmText");
    if (textEl) textEl.textContent = buildStartTournamentConfirmation(gameState.players, gameState.targetScore);
    document.getElementById('startTournamentModal').classList.remove('hidden');
}
window.closeStartTournamentModal = () => document.getElementById('startTournamentModal').classList.add('hidden');
window.closeWinnerModal = () => { document.getElementById('winnerAnnouncement').classList.add('hidden'); winnerAcknowledged = true; };
window.showWinnerModal = () => { winnerAcknowledged = false; document.getElementById('winnerAnnouncement').classList.remove('hidden'); };
window.handleLiveOperatorShortcut = async function (event) {
    const liveModalOpen = !document.getElementById("liveMatchModal").classList.contains("hidden");
    const action = resolveOperatorShortcutAction(event, { isLiveModalOpen: liveModalOpen, isRoomAdmin: isRoomAdmin() });
    if (!action) return;
    if (typeof event.preventDefault === "function") event.preventDefault();

    if (action === "p1_plus") return liveScore(1, 1);
    if (action === "p2_plus") return liveScore(2, 1);
    if (action === "p1_minus") return liveScore(1, -1);
    if (action === "p2_minus") return liveScore(2, -1);
    if (action === "finish_match") return finishLiveMatch();
    if (action === "close_modal") return closeLiveMatch();
};
document.addEventListener("keydown", window.handleLiveOperatorShortcut);
// Los handlers de la UI no capturan errores de escritura: avisar en vez de fallar en silencio.
window.addEventListener("unhandledrejection", (event) => {
    console.error(event.reason);
    showToast("No se pudo completar la accion. Revisa la conexion.", "error");
});

function renderBracket() {
    const container = document.getElementById('roundsContainer');
    renderBracketView({
        container,
        rounds: gameState.rounds,
        playerMeta: gameState.playerMeta,
        previousRounds,
        currentUserIdentity,
        isRoomAdmin: isRoomAdmin(),
        getAvatar,
        getPlayerBadges,
    });
}

function renderPlayerList() {
    const list = document.getElementById('playerList'); list.innerHTML = '';
    const readyPlayers = getReadyPlayers();
    gameState.players.forEach((p, i) => {
        const nick = gameState.playerMeta[p]?.nickname || ""; const isMe = p === currentUserIdentity; const isCreator = isRoomAdmin(); const removeBtn = isCreator ? `<button onclick="removePlayer(${i})" class="text-red-400 hover:bg-red-500/20 p-1 rounded"><i class="fas fa-times"></i></button>` : '';
        const readyBadge = readyPlayers[p] ? '<span class="text-[10px] text-emerald-300 border border-emerald-400/40 px-1 py-0.5 rounded">LISTO</span>' : '<span class="text-[10px] text-slate-400 border border-slate-600/40 px-1 py-0.5 rounded">PENDIENTE</span>';
        list.innerHTML += `<li class="flex justify-between items-center bg-slate-800/40 px-3 py-2 rounded border border-blue-900/50 animate-fade-in"><div><span class="text-white font-medium flex items-center gap-2 clickable-name" onclick="showProfileModal('${escapeForOnclick(p)}')">${getAvatar(p, 32)} <span class="${isMe ? 'me-highlight' : ''}">${escapeHtml(p)}</span> ${readyBadge}</span>${nick ? `<div class="text-[10px] text-slate-400 italic ml-10">${escapeHtml(nick)}</div>` : ''}</div>${removeBtn}</li>`;
    });
    renderSetupReadiness({
        players: gameState.players,
        readyPlayers,
        currentUserIdentity,
        playerCountEl: document.getElementById('playerCount'),
        readyCountEl: document.getElementById('readyCount'),
        readyBtnEl: document.getElementById('readyBtn'),
        startBtnEl: document.getElementById('startBtn'),
    });
}

initApp();





