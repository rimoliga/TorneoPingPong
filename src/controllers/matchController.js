import { canFinalizeMatch, getWinnerByScore, isWinningState } from "../domain/scoringService.js";

// La cantidad de rondas sale del cuadro sorteado y no de la lista de jugadores,
// que puede cambiar si alguien se suma a la sala con el torneo en curso.
export function getTotalRounds(rounds) {
    const firstRoundMatches = rounds?.[0]?.matches?.length || 0;
    return firstRoundMatches === 0 ? 0 : Math.ceil(Math.log2(firstRoundMatches)) + 1;
}

export function buildNextMatchesFromRound(matches) {
    const nextMatches = [];
    if (matches.length === 2) {
        const winners = [];
        const losers = [];
        matches.forEach((match) => {
            winners.push(match.winner);
            losers.push(match.p1 === match.winner ? match.p2 : match.p1);
        });

        nextMatches.push({
            p1: winners[0],
            p2: winners[1],
            score1: 0,
            score2: 0,
            winner: null,
            isBye: false,
            status: "pending",
        });

        const l1 = losers[0] || null;
        const l2 = losers[1] || null;
        const isBye3rd = !l1 || !l2;
        const winner3rd = isBye3rd ? (l1 || l2) : null;

        nextMatches.push({
            p1: l1,
            p2: l2,
            score1: 0,
            score2: 0,
            winner: winner3rd,
            isBye: isBye3rd,
            status: "pending",
            isThirdPlace: true,
        });
        return nextMatches;
    }

    const winners = matches.map((match) => match.winner);
    // El ultimo queda libre si son impares: quien viene de un BYE pasa al frente
    // para que nadie avance dos rondas seguidas sin jugar.
    if (matches[matches.length - 1]?.isBye) winners.unshift(winners.pop());
    for (let i = 0; i < winners.length; i += 2) {
        const p1 = winners[i];
        const p2 = winners[i + 1] || null;
        nextMatches.push({
            p1,
            p2,
            score1: 0,
            score2: 0,
            winner: p2 ? null : p1,
            isBye: !p2,
            status: "pending",
        });
    }
    return nextMatches;
}

export function applyRoundProgression(rounds, roundIdx) {
    const matches = rounds[roundIdx]?.matches || [];
    let champion = null;
    if (!matches.every((match) => match.winner)) {
        return { rounds, champion };
    }

    const totalRounds = getTotalRounds(rounds);
    if (roundIdx === totalRounds - 1) {
        champion = matches[0]?.winner || null;
        return { rounds, champion };
    }

    if (!rounds[roundIdx + 1]) {
        rounds.push({ matches: buildNextMatchesFromRound(matches) });
    }
    return { rounds, champion };
}

export function applyScoreChange(room, { rIdx, mIdx, playerNum, delta }) {
    const rounds = structuredClone(room.rounds || []);
    const match = rounds[rIdx]?.matches?.[mIdx];
    if (!match) return { ok: false };
    let champion = room.champion ?? null;

    if (match.winner) {
        if (delta > 0) return { ok: false };
        // Restar en un partido cerrado lo reabre y descarta las rondas siguientes.
        match.winner = null;
        rounds.splice(rIdx + 1);
        champion = null;
    }
    if (delta > 0 && isWinningState(match.score1, match.score2, room.targetScore || 11)) return { ok: false };

    const field = playerNum === 1 ? "score1" : "score2";
    match[field] = Math.max(0, match[field] + delta);
    return { ok: true, patch: { rounds, champion } };
}

export function finalizeMatch(room, rIdx, mIdx) {
    const rounds = structuredClone(room.rounds || []);
    const match = rounds[rIdx]?.matches?.[mIdx];
    if (!match) return { ok: false, error: "El partido ya no existe" };
    if (match.winner) return { ok: false, error: "El partido ya fue finalizado" };
    if (match.score1 === match.score2) return { ok: false, error: "No empates" };
    const target = room.targetScore || 11;
    if (!canFinalizeMatch(match.score1, match.score2, target)) {
        return { ok: false, error: `Debe llegar a ${target} con 2 de diferencia` };
    }

    match.winner = getWinnerByScore(match.p1, match.p2, match.score1, match.score2);
    const progression = applyRoundProgression(rounds, rIdx);
    return {
        ok: true,
        patch: { rounds: progression.rounds, champion: progression.champion },
        winner: match.winner,
        loser: match.winner === match.p1 ? match.p2 : match.p1,
        isThirdPlace: !!match.isThirdPlace,
        isFinal: !match.isThirdPlace && rIdx === getTotalRounds(rounds) - 1,
    };
}

export function callMatch(room, rIdx, mIdx) {
    const rounds = structuredClone(room.rounds || []);
    const match = rounds[rIdx]?.matches?.[mIdx];
    if (!match || match.winner) return { ok: false, error: "El partido ya no esta disponible" };
    match.status = "ready";
    return { ok: true, patch: { rounds } };
}
