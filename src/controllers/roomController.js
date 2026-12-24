import { areAllPlayersReady } from "../domain/readyService.js";

export function buildToggleReadyUpdate(currentUserIdentity, readyPlayers) {
    if (!currentUserIdentity) {
        return { ok: false, error: "Primero elige tu identidad" };
    }
    const nextReadyPlayers = { ...(readyPlayers || {}) };
    nextReadyPlayers[currentUserIdentity] = !nextReadyPlayers[currentUserIdentity];
    return { ok: true, nextReadyPlayers };
}

export function buildTournamentMatches(players, randomFn = Math.random) {
    if (!players || players.length < 2) {
        return { ok: false, error: "Se requieren al menos 2 jugadores" };
    }
    const shuffled = [...players];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(randomFn() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const matches = [];
    while (shuffled.length > 0) {
        const p1 = shuffled.pop();
        const p2 = shuffled.length > 0 ? shuffled.pop() : null;
        matches.push({
            p1,
            p2,
            score1: 0,
            score2: 0,
            winner: p2 ? null : p1,
            isBye: !p2,
            status: "pending",
        });
    }
    return { ok: true, matches };
}

export function validateStartTournament(players, readyPlayers) {
    if (!players || players.length < 2) {
        return { ok: false, error: "Se requieren al menos 2 jugadores" };
    }
    if (!areAllPlayersReady(players, readyPlayers)) {
        return { ok: false, error: "Faltan jugadores por marcarse como listos" };
    }
    return { ok: true };
}

export function buildStartTournamentConfirmation(players, targetScore) {
    const list = Array.isArray(players) ? players.filter((name) => typeof name === "string" && name.trim().length > 0) : [];
    const safeTarget = Number.isFinite(Number(targetScore)) && Number(targetScore) > 0 ? Math.floor(Number(targetScore)) : 11;
    const preview = list.length > 0 ? list.slice(0, 8).join(", ") : "sin jugadores";
    const extra = list.length > 8 ? `, +${list.length - 8} mas` : "";
    return `Se sortearan ${list.length} jugadores a ${safeTarget} puntos. Jugadores: ${preview}${extra}.`;
}

export function buildTournamentNameUpdate({ isCreator, currentName, nextName }) {
    if (!isCreator) {
        return { ok: false, error: "Solo el creador puede cambiar el nombre del torneo" };
    }
    const normalized = typeof nextName === "string" ? nextName.trim() : "";
    if (!normalized) {
        return { ok: false, error: "El nombre del torneo no puede estar vacio" };
    }
    if (normalized.length > 25) {
        return { ok: false, error: "Maximo 25 caracteres para el nombre del torneo" };
    }
    const previous = typeof currentName === "string" ? currentName.trim() : "";
    if (normalized === previous) {
        return { ok: false, error: "El nombre ya es el actual" };
    }
    return { ok: true, tournamentName: normalized };
}

// Sin caracteres que se confunden al dictar o leer el codigo (0/O, 1/I/L).
const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateRoomCode(randomFn = Math.random, length = 4) {
    return Array.from({ length }, () => ROOM_CODE_ALPHABET[Math.floor(randomFn() * ROOM_CODE_ALPHABET.length)]).join("");
}

export function normalizeTargetScore(value) {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return 11;
    return Math.min(99, Math.max(1, parsed));
}

export function buildStartTournament(room, now = Date.now(), randomFn = Math.random) {
    if (room.active) return { ok: false, error: "El torneo ya fue sorteado" };
    const validation = validateStartTournament(room.players, room.readyPlayers);
    if (!validation.ok) return validation;
    const { matches } = buildTournamentMatches(room.players, randomFn);
    return {
        ok: true,
        patch: { rounds: [{ matches }], active: true, activeSince: now, champion: null, votes: {}, readyPlayers: {} },
    };
}

export function buildRemovePlayer(room, name) {
    const without = (map) => {
        const copy = { ...(map || {}) };
        delete copy[name];
        return copy;
    };
    return {
        ok: true,
        patch: {
            players: (room.players || []).filter((player) => player !== name),
            readyPlayers: without(room.readyPlayers),
            claims: without(room.claims),
            claimsMeta: without(room.claimsMeta),
        },
    };
}

export function buildTournamentReset(room, now = Date.now()) {
    if (!room.active) return { ok: false, error: "El torneo ya fue reiniciado" };
    const globalStats = structuredClone(room.globalStats || {});
    const statsFor = (name) => (globalStats[name] ??= { played: 0, won: 0, tourneys: 0 });
    (room.players || []).forEach(statsFor);
    (room.rounds || []).forEach((round) => {
        (round.matches || []).forEach((match) => {
            if (match.isBye || !match.winner) return;
            statsFor(match.p1).played++;
            statsFor(match.p2).played++;
            statsFor(match.winner).won++;
        });
    });
    if (room.champion) statsFor(room.champion).tourneys++;

    const historyEntry = {
        date: new Date(now).toISOString(),
        name: room.tournamentName || "Torneo",
        champion: room.champion || null,
        players: [...(room.players || [])],
        targetScore: room.targetScore || 11,
    };
    const history = Array.isArray(room.tournamentHistory) ? room.tournamentHistory : [];
    return {
        ok: true,
        patch: {
            active: false,
            activeSince: null,
            rounds: [],
            champion: null,
            votes: {},
            claims: {},
            claimsMeta: {},
            readyPlayers: {},
            globalStats,
            tournamentHistory: [...history, historyEntry].slice(-10),
        },
    };
}
