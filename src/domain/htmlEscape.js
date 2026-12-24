const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]);
}

// Para interpolar texto en atributos del tipo onclick="fn('...')":
// primero se escapa como string JS y despues como atributo HTML.
export function escapeForOnclick(value) {
    const jsSafe = String(value ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/'/g, "\\'")
        .replace(/\r?\n/g, " ");
    return escapeHtml(jsSafe);
}
