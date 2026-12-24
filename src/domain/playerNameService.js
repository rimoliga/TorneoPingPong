export const MAX_PLAYER_NAME_LENGTH = 20;

export function validatePlayerName(rawName) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) return { ok: false, error: "Escribe un nombre" };
    if (name.length > MAX_PLAYER_NAME_LENGTH) {
        return { ok: false, error: `Nombre máximo ${MAX_PLAYER_NAME_LENGTH} caracteres` };
    }
    // Firestore reserva las claves __algo__, y "constructor" y similares chocan
    // con propiedades heredadas de los mapas indexados por nombre.
    if (/^__.*__$/.test(name) || name in {}) return { ok: false, error: "Nombre invalido" };
    return { ok: true, name };
}
