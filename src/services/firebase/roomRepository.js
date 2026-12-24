import { doc, updateDoc, onSnapshot, runTransaction, FieldPath } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

function getRoomRef(db, dbPathPrefix, roomId) {
    return doc(db, dbPathPrefix, roomId);
}

// Las claves son "campo" o "campo.<clave de mapa>". La clave suele ser un nombre
// de jugador y puede contener puntos u otros caracteres que Firestore no acepta
// en rutas de texto, por eso se usa FieldPath cortando solo en el primer punto.
function toUpdateArgs(partialData) {
    return Object.entries(partialData).flatMap(([key, value]) => {
        const dot = key.indexOf(".");
        const path = dot === -1
            ? new FieldPath(key)
            : new FieldPath(key.slice(0, dot), key.slice(dot + 1));
        return [path, value];
    });
}

// Devuelve false (sin escribir) si el codigo de sala ya esta en uso.
export async function createRoom(db, dbPathPrefix, roomId, data) {
    const ref = getRoomRef(db, dbPathPrefix, roomId);
    return runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists()) return false;
        tx.set(ref, data);
        return true;
    });
}

export async function patchRoom(db, dbPathPrefix, roomId, partialData) {
    await updateDoc(getRoomRef(db, dbPathPrefix, roomId), ...toUpdateArgs(partialData));
}

// Lee la sala y escribe en una transaccion, para no pisar cambios de otros
// dispositivos. `mutator(room)` devuelve { ok, patch?, ... } y puede ejecutarse
// mas de una vez: no debe tener efectos secundarios.
export async function mutateRoom(db, dbPathPrefix, roomId, mutator) {
    const ref = getRoomRef(db, dbPathPrefix, roomId);
    return runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) return { ok: false, error: "Sala no encontrada" };
        const result = mutator(snap.data());
        if (result.ok && result.patch) tx.update(ref, ...toUpdateArgs(result.patch));
        return result;
    });
}

export function subscribeRoom(db, dbPathPrefix, roomId, onChange, onError) {
    return onSnapshot(getRoomRef(db, dbPathPrefix, roomId), onChange, onError);
}
