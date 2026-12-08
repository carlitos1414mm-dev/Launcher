/* ==================================================================
   Kids Game Launcher — sw.js
   Service Worker = Servidor Virtual Offline.
   - Cachea el App Shell para uso 100% offline.
   - Intercepta ./play/{gameId}/{ruta} y sirve el Blob desde IndexedDB
     con el Content-Type exacto según la extensión.
   Solo rutas relativas. Funciona en subdirectorios de GitHub Pages.
   ================================================================== */

const CACHE_NAME = 'kids-launcher-v6-2';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  // JSZip desde CDN: se cachea en la primera visita con internet.
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];

const DB_NAME = 'GameLauncherDB';
const DB_VERSION = 1;

/* ---------- Ciclo de vida ---------- */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Cachear uno por uno para que un fallo (ej. CDN sin internet) no rompa todo.
    for (const url of APP_SHELL) {
      try { await cache.add(url); } catch (e) { /* se intentará de nuevo luego */ }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => (k !== CACHE_NAME ? caches.delete(k) : null)));
    await self.clients.claim();
  })());
});

/* Mensaje desde app.js para forzar activacion inmediata */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

/* ---------- Mapa de Content-Type exacto por extensión ---------- */
function mimeFor(path) {
  const ext = (path.split('.').pop() || '').toLowerCase().split('?')[0].split('#')[0];
  const map = {
    html: 'text/html;charset=utf-8',
    htm: 'text/html;charset=utf-8',
    css: 'text/css;charset=utf-8',
    js: 'text/javascript;charset=utf-8',
    mjs: 'text/javascript;charset=utf-8',
    json: 'application/json;charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    ico: 'image/x-icon',
    bmp: 'image/bmp',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    mp4: 'video/mp4',
    webm: 'video/webm',
    wasm: 'application/wasm',
    txt: 'text/plain;charset=utf-8',
    xml: 'application/xml;charset=utf-8',
    ttf: 'font/ttf',
    otf: 'font/otf',
    woff: 'font/woff',
    woff2: 'font/woff2',
    map: 'application/json;charset=utf-8'
  };
  return map[ext] || 'application/octet-stream';
}

/* ---------- IndexedDB desde el Service Worker ---------- */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    // Si la DB aún no existe (primera visita), no hay juegos que servir.
    req.onupgradeneeded = () => { /* app.js crea los stores */ };
  });
}

function getFileBlob(key) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(['files'], 'readonly');
      const store = tx.objectStore('files');
      const req = store.get(key);
      req.onsuccess = () => {
        const rec = req.result;
        db.close();
        resolve(rec ? rec.blob : null);
      };
      req.onerror = () => { db.close(); reject(req.error); };
    } catch (e) { try { db.close(); } catch (_) {} reject(e); }
  }));
}

/* ---------- Servir un juego virtual: ./play/{gameId}/{ruta} ---------- */
async function handlePlayRequest(request) {
  const url = new URL(request.url);
  const marker = '/play/';
  const idx = url.pathname.indexOf(marker);
  if (idx === -1) return new Response('Not found', { status: 404 });

  // Todo lo que viene después de /play/ es gameId + ruta interna.
  let rest = decodeURIComponent(url.pathname.slice(idx + marker.length));
  // Quitar query/hash ya está hecho por pathname. Normalizar:
  rest = rest.replace(/^\/+/, '');
  const slash = rest.indexOf('/');
  let gameId, relPath;
  if (slash === -1) { gameId = rest; relPath = 'index.html'; }
  else { gameId = rest.slice(0, slash); relPath = rest.slice(slash + 1) || 'index.html'; }
  if (relPath.endsWith('/')) relPath += 'index.html';
  if (!gameId) return new Response('Game not found', { status: 404 });

  const key = gameId + '/' + relPath;
  try {
    const blob = await getFileBlob(key);
    if (!blob) return new Response('Archivo no encontrado: ' + relPath, { status: 404, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
    return new Response(blob, {
      status: 200,
      headers: {
        'Content-Type': mimeFor(relPath),
        'Cache-Control': 'no-store',
        // Permitir que el iframe cargue recursos sin bloqueo por origen.
        'Access-Control-Allow-Origin': '*'
      }
    });
  } catch (e) {
    return new Response('Error leyendo juego', { status: 500 });
  }
}

/* ---------- Fetch principal ---------- */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // 1) Peticiones de juegos virtuales -> IndexedDB
  if (url.pathname.includes('/play/')) {
    event.respondWith(handlePlayRequest(request));
    return;
  }

  // 2) Navegación (abrir la app): servir index.html cacheado si no hay red.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const net = await fetch(request);
        const cache = await caches.open(CACHE_NAME);
        cache.put('./index.html', net.clone());
        return net;
      } catch (e) {
        const cached = await caches.match('./index.html');
        return cached || new Response('Sin conexión', { status: 503 });
      }
    })());
    return;
  }

  // 3) App Shell (index, css, js, manifest): NETWORK-FIRST.
  // ANTES era cache-first y por eso el telefono seguia mostrando el anillo viejo
  // aunque ya habias subido archivos nuevos: el SW viejo devolvia su cache sin
  // preguntar a la red. Ahora: si hay internet, trae lo nuevo y actualiza cache.
  // Si no hay internet, cae a cache.
  const isAppShell = request.url.endsWith('/styles.css') || request.url.endsWith('/app.js') || request.url.endsWith('/manifest.json') || request.url.endsWith('/index.html') || url.pathname.endsWith('/');
  if (isAppShell) {
    event.respondWith((async () => {
      try {
        const net = await fetch(request, { cache: 'no-store' });
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, net.clone()).catch(() => {});
        return net;
      } catch (e) {
        const cached = await caches.match(request, { ignoreSearch: true });
        if (cached) return cached;
        return new Response('Sin conexión', { status: 503 });
      }
    })());
    return;
  }
  // 4) Resto: cache-first, con respaldo a red.
  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const net = await fetch(request);
      if (request.url.startsWith(self.location.origin) || request.url.includes('cdnjs.cloudflare.com')) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(request, net.clone()).catch(() => {});
      }
      return net;
    } catch (e) {
      return new Response('Sin conexión', { status: 503 });
    }
  })());
});
