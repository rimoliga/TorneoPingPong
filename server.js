const http = require('http');
const fs = require('fs');
const path = require('path');

// 1. Cargar las variables del archivo .env
require('dotenv').config();

const PORT = Number(process.env.PORT) || 3000;

const FIREBASE_PLACEHOLDERS = {
    __API_KEY__: 'FIREBASE_API_KEY',
    __AUTH_DOMAIN__: 'FIREBASE_AUTH_DOMAIN',
    __PROJECT_ID__: 'FIREBASE_PROJECT_ID',
    __STORAGE_BUCKET__: 'FIREBASE_STORAGE_BUCKET',
    __MESSAGING_SENDER_ID__: 'FIREBASE_MESSAGING_SENDER_ID',
    __APP_ID__: 'FIREBASE_APP_ID',
};

const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    const pathname = rawUrl.split('?')[0].split('#')[0];

    if (pathname === '/' || pathname === '/index.html') {
        fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error cargando index.html');
                return;
            }

            // 2. MAGIA: Reemplazar los marcadores con las variables del .env
            // Si falta una variable queda el marcador, y la app muestra "Falta Config".
            const modifiedHtml = Object.entries(FIREBASE_PLACEHOLDERS).reduce(
                (html, [marker, envName]) => html.replace(marker, () => process.env[envName] || marker),
                data
            );

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(modifiedHtml);
        });
    } else {
        let decodedPath;
        try {
            decodedPath = decodeURIComponent(pathname);
        } catch {
            res.writeHead(400);
            res.end('Bad Request');
            return;
        }

        // Un byte nulo hace que fs lance una excepcion y tire el servidor.
        if (decodedPath.includes('\0')) {
            res.writeHead(400);
            res.end('Bad Request');
            return;
        }

        const relativeInputPath = decodedPath.replace(/^[/\\]+/, '');
        const normalizedPath = path.normalize(relativeInputPath);
        if (path.isAbsolute(normalizedPath) || normalizedPath.startsWith('..')) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }

        // No servir .env, .git ni ningun otro archivo o carpeta oculta.
        if (normalizedPath.split(/[/\\]/).some((segment) => segment.startsWith('.'))) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }

        const filePath = path.join(__dirname, normalizedPath);
        const basePath = path.resolve(__dirname);
        const resolvedPath = path.resolve(filePath);

        if (!resolvedPath.startsWith(basePath + path.sep)) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }

        const extname = path.extname(filePath);
        let contentType = 'text/html; charset=utf-8';
        switch (extname) {
            case '.js': contentType = 'text/javascript; charset=utf-8'; break;
            case '.css': contentType = 'text/css; charset=utf-8'; break;
            case '.json': contentType = 'application/json'; break;
            case '.png': contentType = 'image/png'; break;
            case '.jpg': contentType = 'image/jpeg'; break;
            case '.svg': contentType = 'image/svg+xml'; break;
        }

        fs.readFile(filePath, (err, content) => {
            if (err) {
                if (err.code === 'ENOENT' || err.code === 'EISDIR') {
                    res.writeHead(404);
                    res.end('Not Found');
                } else {
                    res.writeHead(500);
                    res.end('Server Error: ' + err.code);
                }
            } else {
                res.writeHead(200, { 'Content-Type': contentType });
                res.end(content, 'utf-8');
            }
        });
    }
});

server.listen(PORT, () => {
    console.log(`🚀 Servidor de desarrollo corriendo en http://localhost:${PORT}`);
});
