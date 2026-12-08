/* ==================================================================
   Kids Game Launcher — app.js
   Lógica completa del launcher:
   - IndexedDB GameLauncherDB: stores "games" y "files"
   - Abanico (fan) estilo GameDeck: separacion 85% del ancho, giro Z, pivote abajo
   - Splash con carita que guina, musica de fondo sintetizada, editar juegos, animacion al abrir
   - Gamepad GENERICO: cualquier control estandar (Xbox / PlayStation / Switch / Kishi / 8BitDo / Bluetooth / USB) via Gamepad API
   - Controles: teclado, rueda de ratón, clic, swipe táctil
   - Sonidos sintetizados con Web Audio API (sin mp3 externos)
   - Modo Papá: hold 2.5s + suma sencilla
   - Carga de juegos: HTML único, carpeta (webkitdirectory), ZIP (JSZip)
   - Reproductor a pantalla completa con iframe -> ./play/{id}/index.html
   Solo rutas relativas (./). Sin dependencias pesadas salvo JSZip.
   ================================================================== */

(() => {
  'use strict';

  /* ---------- Constantes ---------- */
  const DB_NAME = 'GameLauncherDB';
  const DB_VERSION = 1;
  const HOLD_MS = 2500;
  const MUTE_KEY = 'kgl_muted';
  const APP_VERSION = 'v6.2';
  const MUSIC_KEY = 'kgl_music';

  /* ---------- Estado ---------- */
  let db = null;
  let games = [];           // [{id,title,coverBlob,createdAt}]
  let selectedIndex = 0;
  let isMuted = localStorage.getItem(MUTE_KEY) === '1';
  let audioCtx = null;
  let activeTab = 'single';
  let mathAnswerExpected = 0;
  let coverObjectUrls = new Map(); // gameId -> objectURL (para revocar y no fugar memoria)
  let wheelCooldown = false;
  let touchStartX = null;
  let touchStartY = null;
  let lastSwipeAt = 0;
  let holdTimer = null;
  // Musica de fondo + splash + edicion
  let musicOn = localStorage.getItem(MUSIC_KEY) !== '0'; // por defecto prendida
  let musicStarted = false;
  let musicTimer = null;
  let musicStep = 0;
  let editingGameId = null;
  // Gamepad GENERICO: no es solo Kishi. Cualquier control que Chrome vea como 'standard' funciona.
  // Xbox: A=0 B=1 X=2 Y=3 | PlayStation: ✕=0 ◯=1 □=2 △=3 (mismos indices) | Switch Pro: A=1 B=0 (se intercambia solo)
  let gamepadIndex = -1;
  let gamepadName = '';
  let gamepadPrevButtons = [];
  let gamepadPrevAxes = [];
  let gamepadLastMoveAt = 0;
  let gamepadStartHoldStart = 0;
  let gamepadRaf = null;
  let holdStart = 0;
  let holdRaf = null;

  const $ = (id) => document.getElementById(id);

  /* ---------- Utilidades ---------- */
  function toast(msg, ms = 2800) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, ms);
  }
  function uid() {
    return 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function formatDate(ts) {
    try { return new Date(ts).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' }); }
    catch (e) { return ''; }
  }

  /* ---------- Sonidos sintetizados (Web Audio API) ---------- */
  function ensureAudio() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { audioCtx = null; }
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  function tone(freq, t0, dur, type = 'sine', vol = 0.12, slideTo = null) {
    if (isMuted) return;
    const ctx = ensureAudio(); if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type; osc.frequency.setValueAtTime(freq, ctx.currentTime + t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, ctx.currentTime + t0 + dur);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime + t0);
    gain.gain.exponentialRampToValueAtTime(vol, ctx.currentTime + t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t0 + dur);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(ctx.currentTime + t0); osc.stop(ctx.currentTime + t0 + dur + 0.02);
  }
  function playBlip() { tone(520, 0, 0.09, 'sine', 0.10, 780); }
  function playMenu() { tone(440, 0, 0.08, 'triangle', 0.09); tone(660, 0.07, 0.10, 'triangle', 0.09); }
  function playStart() { tone(523, 0, 0.14, 'triangle', 0.12); tone(659, 0.10, 0.14, 'triangle', 0.12); tone(784, 0.20, 0.22, 'triangle', 0.13); }

  /* ---------- IndexedDB ---------- */
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('games')) d.createObjectStore('games', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'key' });
      };
      req.onsuccess = () => { db = req.result; resolve(db); };
      req.onerror = () => reject(req.error);
    });
  }
  function idbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([storeName], 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }
  function idbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([storeName], 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadGames() {
    const all = await idbGetAll('games');
    games = all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (selectedIndex >= games.length) selectedIndex = Math.max(0, games.length - 1);
  }

  /* Portada como objectURL (con caché y revocación) */
  function coverUrlFor(game) {
    if (!game.coverBlob) return null;
    if (coverObjectUrls.has(game.id)) return coverObjectUrls.get(game.id);
    const url = URL.createObjectURL(game.coverBlob);
    coverObjectUrls.set(game.id, url);
    return url;
  }
  function revokeCoverUrl(gameId) {
    const u = coverObjectUrls.get(gameId);
    if (u) { URL.revokeObjectURL(u); coverObjectUrls.delete(gameId); }
  }

  /* ---------- Render: Anillo 3D ---------- */
  function render() {
    const hasGames = games.length > 0;
    // CORREGIDO: con CSS [hidden]{display:none!important} el emptyState ya no tapa nada.
    // Ademas ocultamos ring y zona JUGAR con display:none cuando no hay juegos, no con visibility.
    $('emptyState').hidden = hasGames;
    $('ringViewport').style.display = hasGames ? '' : 'none';
    const pz = $('playZone'); if (pz) pz.style.display = hasGames ? '' : 'none';
    $('playBtn').style.display = hasGames ? '' : 'none';
    $('gameSubtitle').style.display = hasGames ? '' : 'none';
    const hintEl = document.querySelector('.hint'); if (hintEl) hintEl.style.display = hasGames ? '' : 'none';

    if (!hasGames) {
      $('gameTitle').textContent = '¡Hola, jugador!';
      $('bgBlur').style.backgroundImage = '';
      return;
    }

    const game = games[selectedIndex];
    $('gameTitle').textContent = game.title;
    // Re-disparar animación del título
    $('gameTitle').style.animation = 'none';
    void $('gameTitle').offsetWidth;
    $('gameTitle').style.animation = '';

    // Fondo difuminado con la portada seleccionada
    const bgUrl = coverUrlFor(game);
    $('bgBlur').style.backgroundImage = bgUrl ? `url("${bgUrl}")` : '';

    const ring = $('ring');
    ring.innerHTML = '';

    games.forEach((g, i) => {
      // Offset circular: el anillo da la vuelta ( -2,-1,0,1,2 ... )
      let offset = i - selectedIndex;
      // Normalizar a rango corto cuando hay muchos juegos (efecto anillo)
      const n = games.length;
      if (offset > n / 2) offset -= n;
      if (offset < -n / 2) offset += n;

      const card = document.createElement('div');
      card.className = 'game-card' + (offset === 0 ? ' center' : ' dim');
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', offset === 0 ? 'true' : 'false');
      card.tabIndex = 0;

      const img = document.createElement('img');
      img.alt = g.title;
      const cu = coverUrlFor(g);
      if (cu) img.src = cu;
      else { img.style.background = 'linear-gradient(135deg,#7c4dff,#00e5ff)'; }
      card.appendChild(img);

      const label = document.createElement('div');
      label.className = 'card-label';
      label.textContent = g.title;
      card.appendChild(label);

      // --- Geometria ABANICO estilo GameDeck (guia del usuario) ---
      // Antes: x = sin*radio = solo 58px en telefono -> la central tapaba el 66% de la vecina.
      // Ahora: separacion = 62% del ancho de la tarjeta, asi cada vecina muestra ~2/3 de su portada
      // y solo se empalma el borde. Giro Z (abanico) con pivote abajo, no rotateY que aplasta.
      // Tamano dinamico: la tarjeta nunca supera el alto real del viewport (arregla el giro horizontal).
      const vp = $('ringViewport');
      const availH = (vp && vp.clientHeight) || Math.round(window.innerHeight * 0.45);
      const availW = (vp && vp.clientWidth) || window.innerWidth;
      // Tarjeta mas angosta a proposito: si la central es muy ancha, no queda hueco para la vecina.
      // En tu captura la central ocupaba 58% y tapaba casi toda la vecina. Ahora max 46%.
      let cardH = Math.min(338, Math.max(138, availH - 14));
      let cardW = cardH * 0.704; // proporcion 238x338
      const maxW = availW * 0.46;
      if (cardW > maxW) { cardW = maxW; cardH = cardW / 0.704; }
      card.style.width = Math.round(cardW) + 'px';
      card.style.height = Math.round(cardH) + 'px';
      card.style.marginLeft = (-cardW / 2) + 'px';
      card.style.marginTop = (-cardH / 2) + 'px';
      const spacing = cardW * 0.85; // SEPARACION GRANDE: solo ~15% de empalme, la vecina se ve 85%
      const x = offset * spacing;
      const y = Math.abs(offset) * 10 + Math.abs(offset) * Math.abs(offset) * 3;
      const rotZ = offset * 22; // abanico bien marcado, como en la guia GameDeck
      const scale = offset === 0 ? 1 : Math.max(0.88, 1 - Math.abs(offset) * 0.05);
      const opacity = Math.abs(offset) > 3 ? 0 : 1 - Math.abs(offset) * 0.08;

      card.style.transform = `translateX(${x}px) translateY(${y}px) rotate(${rotZ}deg) scale(${scale})`;
      card.style.zIndex = String(100 - Math.abs(offset));
      card.style.opacity = String(opacity);
      card.style.pointerEvents = Math.abs(offset) > 2 ? 'none' : 'auto';
      if (Math.abs(offset) === 3) { card.style.opacity = '0.35'; }

      card.addEventListener('click', () => {
        if (Date.now() - lastSwipeAt < 350) return; // fue un swipe, no un toque
        if (offset === 0) { playSelected(); return; }
        selectGame(i);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (offset === 0) playSelected(); else selectGame(i); }
      });
      ring.appendChild(card);
    });
  }

  function selectGame(index, withSound = true) {
    if (!games.length) return;
    selectedIndex = ((index % games.length) + games.length) % games.length;
    if (withSound) playBlip();
    render();
  }
  function move(delta) { selectGame(selectedIndex + delta); }

  /* ---------- Reproductor ---------- */
  function playSelected() {
    if (!games.length) return;
    const game = games[selectedIndex];
    // Animacion de apertura: la portada central hace zoom y un flash neón cubre la pantalla
    const centerCard = document.querySelector('.game-card.center');
    if (centerCard) centerCard.classList.add('opening');
    const flash = $('openFlash'); if (flash) flash.classList.add('active');
    playStart();
    stopBgMusic(); // la musica del launcher se pausa dentro del juego
    setTimeout(() => {
      if (flash) flash.classList.remove('active');
      $('playerTitle').textContent = game.title;
      $('player').hidden = false;
      document.body.style.overflow = 'hidden';
      // Ruta virtual que el Service Worker resuelve desde IndexedDB
      $('gameFrame').src = './play/' + encodeURIComponent(game.id) + '/index.html';
      $('exitBtn').focus();
    }, 380);
  }
  function closePlayer() {
    try { $('gameFrame').src = 'about:blank'; } catch (e) {}
    $('player').hidden = true;
    document.body.style.overflow = '';
    playMenu();
    if (musicOn) startBgMusic(); // al volver al launcher, vuelve la musiquita
  }

  /* ---------- Splash: Desfile de Owen (como el gallo: linea, caminantes, texto detras) ---------- */
  function hideSplash() {
    const s = $('splash'); if (!s || s.hidden) return;
    s.classList.add('hide');
    setTimeout(() => { s.hidden = true; }, 450);
  }
  function startParade() {
    const s = $('splash'); if (!s) return;
    // Ajustar duracion y escalonado al ancho de pantalla para que los 7 no se
    // amontonen en vertical (pantalla angosta) ni se separen demasiado en horizontal.
    const vw = window.innerWidth || 480;
    const walkers = Array.from(s.querySelectorAll('.parade-walker'));
    const w0 = walkers[0];
    const walkerW = (w0 && w0.offsetWidth) || 110;
    const dur = vw >= 900 ? 3.2 : 2.4; // s para cruzar la pantalla
    const stagger = Math.min(0.45, Math.max(0.22, (walkerW + 45) / ((vw + 220) / dur)));
    s.style.setProperty('--walk-dur', dur + 's');
    walkers.forEach((el, i) => { el.style.animationDelay = (i * stagger).toFixed(3) + 's'; });
    const lastStart = (walkers.length - 1) * stagger;
    // "Owen" letra por letra, detras del ULTIMO Owen: cada letra aparece cuando
    // el ultimo caminante la alcanza (igual que el gallo con su frase).
    const text = $('parade-text');
    if (text) {
      const msg = text.textContent;
      text.textContent = '';
      for (let i = 0; i < msg.length; i++) {
        const sp = document.createElement('span');
        sp.className = 'parade-letter';
        sp.style.animationDelay = (lastStart + 1.3 + i * 0.15) + 's'; // respaldo
        sp.textContent = msg[i];
        text.appendChild(sp);
      }
      requestAnimationFrame(() => {
        try {
          const speed = (vw + 220) / dur; // px/s del caminante
          const spans = text.querySelectorAll('.parade-letter');
          for (let j = 0; j < spans.length; j++) {
            const r = spans[j].getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const d = lastStart + Math.max(0, (cx + 110) / speed);
            spans[j].style.animationDelay = d.toFixed(3) + 's';
          }
        } catch (e) { /* queda el retraso de respaldo */ }
      });
    }
    // Se quita solo cuando el ultimo Owen ya salio de la pantalla.
    setTimeout(hideSplash, Math.round((lastStart + dur + 0.5) * 1000));
  }

  /* ---------- Musica de fondo (sintetizada, sin mp3, 100% offline) ---------- */
  // Melodia alegre en Do mayor, 8 pasos, con bajo cada 4 pasos. Volumen bajito para no cansar.
  const MUSIC_MELODY = [523.25, 659.25, 783.99, 659.25, 880.00, 783.99, 659.25, 523.25];
  const MUSIC_BASS = [130.81, 130.81, 196.00, 164.81, 130.81, 196.00, 164.81, 130.81];
  function playMusicStep() {
    if (!musicOn || isMuted) return;
    if ($('player') && !$('player').hidden) return; // dentro del juego, silencio
    const mel = MUSIC_MELODY[musicStep % MUSIC_MELODY.length];
    const bass = MUSIC_BASS[musicStep % MUSIC_BASS.length];
    tone(mel, 0, 0.32, 'triangle', 0.045);
    if (musicStep % 2 === 0) tone(bass, 0, 0.30, 'sine', 0.035);
    if (musicStep % 4 === 0) tone(mel * 2, 0.02, 0.18, 'sine', 0.018);
    musicStep++;
  }
  function startBgMusic() {
    if (musicStarted || !musicOn) return;
    ensureAudio(); if (!audioCtx) return;
    musicStarted = true; musicStep = 0;
    playMusicStep();
    musicTimer = setInterval(playMusicStep, 340);
  }
  function stopBgMusic() {
    if (musicTimer) clearInterval(musicTimer);
    musicTimer = null; musicStarted = false;
  }
  function updateMusicIcon() {
    const b = $('musicBtn'); if (!b) return;
    b.textContent = musicOn ? '🎵' : '🔇';
    b.classList.toggle('active', musicOn);
    b.title = musicOn ? 'Pausar música de fondo' : 'Poner música de fondo';
  }

  /* ---------- Gamepad GENERICO (Gamepad API) ---------- */
  const GAMEPAD_BTN_NAMES = ['A / ✕', 'B / ◯', 'X / □', 'Y / △', 'LB / L1', 'RB / R1', 'LT / L2', 'RT / R2', 'View / Share', 'Menu / START', 'Stick izq.', 'Stick der.', 'D-Pad ↑', 'D-Pad ↓', 'D-Pad ←', 'D-Pad →'];
  function isSwitchGamepad(gp) { return /switch|joy-con|pro controller/i.test((gp && gp.id) || ''); }
  function gamepadConfirmIdx(gp) { return isSwitchGamepad(gp) ? 1 : 0; } // Switch: A esta en 1
  function gamepadBackIdx(gp) { return isSwitchGamepad(gp) ? 0 : 1; }     // Switch: B esta en 0
  function gamepadPressed(gp, idx) {
    const b = gp.buttons && gp.buttons[idx];
    return !!(b && (b.pressed || b.value > 0.5));
  }
  function gamepadJustPressed(gp, idx) {
    return gamepadPressed(gp, idx) && !gamepadPrevButtons[idx];
  }
  function vibrateGamepad(gp, ms) {
    try {
      const act = gp.vibrationActuator;
      if (act && act.playEffect) act.playEffect({ duration: ms || 30, weakMagnitude: 0.5, strongMagnitude: 0.5 });
    } catch (e) { /* Kishi V2 no tiene vibracion: se ignora sin error */ }
  }
  function updateGamepadUI(connected, name) {
    const badge = $('gamepadBadge'); if (badge) badge.hidden = !connected;
    const hint = $('controlHint');
    if (hint) hint.innerHTML = connected
      ? '🎮 Control conectado: ◀ ▶ o palanca = mover &nbsp;•&nbsp; A / ✕ = jugar &nbsp;•&nbsp; X = música &nbsp;•&nbsp; Y = silencio &nbsp;•&nbsp; Mantén START 1.2s para salir del juego'
      : '← → girar &nbsp;•&nbsp; Enter jugar &nbsp;•&nbsp; Rueda del ratón &nbsp;•&nbsp; Desliza con el dedo &nbsp;•&nbsp; Toca la portada central para jugar';
    const pb = $('playerBadge'); if (pb) pb.textContent = connected ? 'Mantén START 1.2s para salir' : 'ESC para salir';
    const st = $('gamepadTestStatus');
    if (st) st.textContent = connected ? ('Conectado: ' + (name || 'Control estándar')) : 'Sin control conectado. Conecta por Bluetooth o USB / USB-C y pulsa cualquier botón.';
  }
  function noteGamepadButton(gp, idx) {
    const el = $('gamepadTestLast'); if (!el) return;
    const label = GAMEPAD_BTN_NAMES[idx] || ('Botón ' + idx);
    el.textContent = 'Último botón: ' + label + (isSwitchGamepad(gp) ? ' (Switch: A/B intercambiados)' : '');
  }
  function handleGamepadFrame(gp) {
    if (!gp) return;
    const now = performance.now();
    const playerOpen = $('player') && !$('player').hidden;
    const splashOpen = $('splash') && !$('splash').hidden;
    const openModalEl = document.querySelector('.modal:not([hidden])');
    const confirmIdx = gamepadConfirmIdx(gp);
    const backIdx = gamepadBackIdx(gp);

    // Para la caja de prueba en Administrar: mostrar cualquier boton que se pulse
    for (let i = 0; i < (gp.buttons || []).length; i++) {
      if (gamepadJustPressed(gp, i)) { noteGamepadButton(gp, i); break; }
    }

    // --- DENTRO DEL JUEGO: el juego recibe el control directo. El launcher SOLO escucha salida segura. ---
    // No robamos A/B/X/Y/LT/RT porque el juego los usa para jugar. Solo START largo = salir.
    if (playerOpen) {
      const startHeld = gamepadPressed(gp, 9);
      const viewHeld = gamepadPressed(gp, 8);
      if (startHeld && viewHeld) { gamepadStartHoldStart = 0; closePlayer(); vibrateGamepad(gp, 60); }
      else if (startHeld) {
        if (!gamepadStartHoldStart) gamepadStartHoldStart = now;
        else if (now - gamepadStartHoldStart > 1200) { gamepadStartHoldStart = 0; closePlayer(); vibrateGamepad(gp, 60); }
      } else gamepadStartHoldStart = 0;
      gamepadPrevButtons = (gp.buttons || []).map((b) => !!(b && (b.pressed || b.value > 0.5)));
      gamepadPrevAxes = gp.axes ? Array.from(gp.axes) : [];
      return;
    }
    gamepadStartHoldStart = 0;

    // --- SPLASH: A / START lo cierra ---
    if (splashOpen) {
      if (gamepadJustPressed(gp, confirmIdx) || gamepadJustPressed(gp, 9)) { hideSplash(); vibrateGamepad(gp, 25); }
      gamepadPrevButtons = (gp.buttons || []).map((b) => !!(b && (b.pressed || b.value > 0.5)));
      gamepadPrevAxes = gp.axes ? Array.from(gp.axes) : [];
      return;
    }

    // --- MODAL ABIERTO: B = cerrar modal, no navegar el anillo por accidente ---
    if (openModalEl) {
      if (gamepadJustPressed(gp, backIdx)) closeModal(openModalEl.id);
      gamepadPrevButtons = (gp.buttons || []).map((b) => !!(b && (b.pressed || b.value > 0.5)));
      gamepadPrevAxes = gp.axes ? Array.from(gp.axes) : [];
      return;
    }

    // --- LAUNCHER ---
    if (!games.length) {
      // Sin juegos, A abre Administrar (papá) via la puerta, igual que el boton + del estado vacio
      if (gamepadJustPressed(gp, confirmIdx)) { const b = $('addFirstBtn'); if (b) b.click(); }
      gamepadPrevButtons = (gp.buttons || []).map((b) => !!(b && (b.pressed || b.value > 0.5)));
      return;
    }
    // No interferir mientras se escribe en un input (ej. titulo del juego)
    const tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea';
    if (!typing) {
      // Direccion: D-Pad, palanca izquierda, LB/RB, y D-Pad como ejes (algunos genericos lo reportan en axes[4]/[5])
      const axes = gp.axes || [];
      const stickX = typeof axes[0] === 'number' ? axes[0] : 0;
      const dpadAxisX = typeof axes[4] === 'number' ? axes[4] : 0;
      const left = gamepadPressed(gp, 14) || stickX < -0.55 || dpadAxisX < -0.55 || gamepadPressed(gp, 4);
      const right = gamepadPressed(gp, 15) || stickX > 0.55 || dpadAxisX > 0.55 || gamepadPressed(gp, 5);
      const leftEdge = gamepadJustPressed(gp, 14) || gamepadJustPressed(gp, 4) || (stickX < -0.55 && !(gamepadPrevAxes[0] < -0.55)) || (dpadAxisX < -0.55 && !(gamepadPrevAxes[4] < -0.55));
      const rightEdge = gamepadJustPressed(gp, 15) || gamepadJustPressed(gp, 5) || (stickX > 0.55 && !(gamepadPrevAxes[0] > 0.55)) || (dpadAxisX > 0.55 && !(gamepadPrevAxes[4] > 0.55));
      // Al pulsar: mover 1. Al mantener: repetir cada 200ms (como la rueda del raton)
      if (leftEdge || rightEdge) {
        move(leftEdge ? -1 : 1); vibrateGamepad(gp, 20); gamepadLastMoveAt = now;
      } else if ((left || right) && now - gamepadLastMoveAt > 200) {
        move(left ? -1 : 1); vibrateGamepad(gp, 15); gamepadLastMoveAt = now;
      }
      // Confirmar: A / ✕ (o A de Switch) o START
      if (gamepadJustPressed(gp, confirmIdx) || gamepadJustPressed(gp, 9)) { playSelected(); vibrateGamepad(gp, 40); }
      // Extras: X = musica, Y = silencio
      if (gamepadJustPressed(gp, 2)) { const mb = $('musicBtn'); if (mb) mb.click(); }
      if (gamepadJustPressed(gp, 3)) { const mut = $('muteBtn'); if (mut) mut.click(); }
    }
    gamepadPrevButtons = (gp.buttons || []).map((b) => !!(b && (b.pressed || b.value > 0.5)));
    gamepadPrevAxes = gp.axes ? Array.from(gp.axes) : [];
  }
  function pollGamepad() {
    try {
      const gps = (navigator.getGamepads && navigator.getGamepads()) || [];
      let gp = null;
      if (gamepadIndex >= 0) gp = gps[gamepadIndex] || null;
      if (!gp) gp = Array.from(gps).find((g) => !!g) || null;
      if (gp) {
        if (gamepadIndex !== gp.index) { gamepadIndex = gp.index; gamepadName = gp.id || ''; updateGamepadUI(true, gamepadName); }
        handleGamepadFrame(gp);
      }
    } catch (e) { /* Gamepad API no disponible en este navegador */ }
    gamepadRaf = requestAnimationFrame(pollGamepad);
  }
  function onGamepadConnected(e) {
    const gp = e.gamepad;
    gamepadIndex = gp.index; gamepadName = gp.id || '';
    gamepadPrevButtons = (gp.buttons || []).map(() => false);
    gamepadPrevAxes = gp.axes ? Array.from(gp.axes) : [];
    updateGamepadUI(true, gamepadName);
    toast('🎮 Control conectado: ' + (gamepadName || 'Control estándar'));
    playMenu();
  }
  function onGamepadDisconnected(e) {
    if (e.gamepad && e.gamepad.index === gamepadIndex) {
      gamepadIndex = -1; gamepadName = ''; gamepadPrevButtons = []; gamepadPrevAxes = [];
      updateGamepadUI(false, '');
      toast('🎮 Control desconectado');
    }
  }

  /* ---------- Modales genéricos ---------- */
  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }

  /* ---------- Modo Papá: hold 2.5s + suma ---------- */
  function newMathChallenge() {
    const a = 2 + Math.floor(Math.random() * 7); // 2..8
    const b = 2 + Math.floor(Math.random() * 7);
    mathAnswerExpected = a + b;
    $('mathQuestion').textContent = `${a} + ${b} = ?`;
    $('mathAnswer').value = '';
    $('mathError').hidden = true;
  }
  function unlockAdmin() {
    closeModal('parentGateModal');
    playMenu();
    renderAdminList();
    openModal('adminModal');
  }
  function startHold(e) {
    e.preventDefault();
    ensureAudio();
    holdStart = performance.now();
    $('holdStatus').textContent = 'Sigue presionando…';
    cancelAnimationFrame(holdRaf);
    const tick = () => {
      const p = Math.min(100, ((performance.now() - holdStart) / HOLD_MS) * 100);
      $('holdProgress').style.width = p + '%';
      if (p >= 100) { stopHold(); unlockAdmin(); return; }
      holdRaf = requestAnimationFrame(tick);
    };
    holdRaf = requestAnimationFrame(tick);
  }
  function stopHold() {
    cancelAnimationFrame(holdRaf);
    $('holdProgress').style.width = '0%';
    $('holdStatus').textContent = 'Mantén presionado hasta que la barra se llene.';
  }

  /* ---------- Administrar ---------- */
  async function renderAdminList() {
    const list = $('gamesList');
    list.innerHTML = '';
    $('adminEmpty').hidden = games.length > 0;
    games.forEach((g) => {
      const row = document.createElement('div');
      row.className = 'game-row';
      const img = document.createElement('img');
      img.alt = g.title;
      const cu = coverUrlFor(g);
      if (cu) img.src = cu;
      const info = document.createElement('div');
      info.className = 'game-row-info';
      const b = document.createElement('b'); b.textContent = g.title;
      const s = document.createElement('span'); s.textContent = 'Agregado: ' + formatDate(g.createdAt);
      info.append(b, s);
      const actions = document.createElement('div');
      actions.className = 'game-row-actions';
      const edit = document.createElement('button');
      edit.className = 'btn-edit'; edit.textContent = '✏️ Editar';
      edit.addEventListener('click', () => openEditModal(g));
      const del = document.createElement('button');
      del.className = 'btn-danger'; del.textContent = '🗑 Eliminar';
      del.addEventListener('click', () => deleteGame(g));
      actions.append(edit, del);
      row.append(img, info, actions);
      list.appendChild(row);
    });
    // Estimación de almacenamiento
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        const usedMB = ((est.usage || 0) / 1048576).toFixed(1);
        const quotaMB = est.quota ? (est.quota / 1048576).toFixed(0) : '?';
        $('storageNote').textContent = `Almacenamiento usado: ${usedMB} MB de ~${quotaMB} MB.`;
      }
    } catch (e) { /* no crítico */ }
  }

  async function deleteGame(game) {
    if (!confirm(`¿Eliminar "${game.title}" de la tablet?`)) return;
    // Borrar metadato
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['games'], 'readwrite');
      tx.objectStore('games').delete(game.id);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
    // Borrar todos los archivos con prefijo gameId/
    const allFiles = await idbGetAll('files');
    const toDelete = allFiles.filter((f) => f.key === game.id || f.key.startsWith(game.id + '/')).map((f) => f.key);
    for (const key of toDelete) {
      await new Promise((resolve) => {
        const tx = db.transaction(['files'], 'readwrite');
        tx.objectStore('files').delete(key);
        tx.oncomplete = () => resolve(); tx.onerror = () => resolve();
      });
    }
    revokeCoverUrl(game.id);
    await loadGames();
    render(); renderAdminList();
    toast('🗑 Juego eliminado');
  }

  /* ---------- Editar juego ya cargado ---------- */
  async function deleteFilesForGame(gameId) {
    const allFiles = await idbGetAll('files');
    const toDelete = allFiles.filter((f) => f.key === gameId || f.key.startsWith(gameId + '/')).map((f) => f.key);
    for (const key of toDelete) {
      await new Promise((resolve) => {
        const tx = db.transaction(['files'], 'readwrite');
        tx.objectStore('files').delete(key);
        tx.oncomplete = () => resolve(); tx.onerror = () => resolve();
      });
    }
  }
  function openEditModal(game) {
    editingGameId = game.id;
    $('editError').hidden = true;
    $('editTitleInput').value = game.title;
    $('editCoverInput').value = '';
    $('editSingleFileInput').value = '';
    $('editZipInput').value = '';
    const prev = $('editCoverPreview');
    const cu = coverUrlFor(game);
    if (cu) { prev.src = cu; prev.hidden = false; } else prev.hidden = true;
    closeModal('adminModal');
    openModal('editModal');
    setTimeout(() => $('editTitleInput').focus(), 60);
  }
  async function saveEdit() {
    if (!editingGameId) return;
    const game = games.find((g) => g.id === editingGameId);
    if (!game) return;
    const title = $('editTitleInput').value.trim();
    $('editError').hidden = true;
    if (!title) { $('editError').textContent = 'Escribe el nombre del juego.'; $('editError').hidden = false; return; }
    const btn = $('saveEditBtn'); btn.disabled = true;
    try {
      // Portada: nueva si eligio, si no la actual
      let coverBlob = game.coverBlob;
      const newCover = $('editCoverInput').files[0];
      if (newCover) coverBlob = newCover;
      // Archivos: solo si eligio reemplazo (HTML unico tiene prioridad, si no ZIP)
      let newFiles = null;
      const singleF = $('editSingleFileInput').files[0];
      const zipF = $('editZipInput').files[0];
      if (singleF) newFiles = [{ path: 'index.html', blob: singleF }];
      else if (zipF) {
        if (typeof JSZip === 'undefined') throw new Error('JSZip no está cargado. Conéctate a internet una vez para cachearlo y reintenta.');
        const zip = await JSZip.loadAsync(zipF);
        const out = [];
        for (const entry of Object.values(zip.files)) {
          if (entry.dir) continue;
          out.push({ path: entry.name, blob: await entry.async('blob') });
        }
        newFiles = normalizeFiles(out);
        if (!newFiles.length || !findIndex(newFiles)) throw new Error('El ZIP no trae un index.html válido.');
      }
      if (newFiles) {
        newFiles = normalizeFiles(newFiles);
        if (!findIndex(newFiles)) throw new Error('No se encontró index.html en el reemplazo.');
        await deleteFilesForGame(game.id);
        for (const f of newFiles) await idbPut('files', { key: game.id + '/' + f.path, gameId: game.id, path: f.path, blob: f.blob });
      }
      // Guardar cambios sin cambiar fecha de creacion ni id, para no reordenar el anillo
      revokeCoverUrl(game.id);
      await idbPut('games', { id: game.id, title, coverBlob, createdAt: game.createdAt });
      await loadGames();
      selectedIndex = games.findIndex((g) => g.id === game.id);
      render(); renderAdminList();
      closeModal('editModal');
      editingGameId = null;
      toast('✅ ¡Juego actualizado!');
    } catch (e) {
      $('editError').textContent = e.message || 'Error al guardar cambios.';
      $('editError').hidden = false;
    } finally { btn.disabled = false; }
  }

  /* ---------- Normalización de rutas (carpeta / ZIP) ---------- */
  function cleanPath(raw) {
    let p = String(raw).replace(/\\/g, '/');
    p = p.replace(/^\/+/, '').replace(/^\.\/+/, '');
    // Quitar segmentos vacíos y "." intermedios
    p = p.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
    return p;
  }
  function isSystemFile(path) {
    const lower = path.toLowerCase();
    return lower.startsWith('__macosx/') || lower.includes('/__macosx/') ||
      lower.endsWith('.ds_store') || lower.split('/').some((s) => s.startsWith('._'));
  }
  // Si todos los archivos comparten una única carpeta raíz y no hay index.html
  // en la raíz, se quita esa carpeta raíz (mi-juego/js/app.js -> js/app.js).
  function normalizeFiles(files) {
    const cleaned = [];
    for (const f of files) {
      const p = cleanPath(f.path);
      if (!p || isSystemFile(p)) continue;
      // Ignorar entradas de directorio (terminan en /)
      if (p.endsWith('/')) continue;
      cleaned.push({ path: p, blob: f.blob });
    }
    if (!cleaned.length) return cleaned;
    const hasRootIndex = cleaned.some((f) => f.path.toLowerCase() === 'index.html');
    if (!hasRootIndex) {
      const firstSegments = cleaned.map((f) => f.path.split('/')[0]);
      const allShareRoot = firstSegments.every((s) => s === firstSegments[0]) &&
        cleaned.some((f) => f.path.includes('/'));
      if (allShareRoot) {
        const root = firstSegments[0] + '/';
        return cleaned.map((f) => ({ path: f.path.slice(root.length), blob: f.blob })).filter((f) => f.path);
      }
    }
    return cleaned;
  }
  function findIndex(files) {
    return files.find((f) => f.path.toLowerCase() === 'index.html');
  }

  /* Portada por defecto generada con canvas (si no hay imagen) */
  async function defaultCoverBlob(title) {
    const canvas = document.createElement('canvas');
    canvas.width = 480; canvas.height = 640;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 0, 640);
    grad.addColorStop(0, '#7c4dff'); grad.addColorStop(1, '#00e5ff');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 480, 640);
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.font = '900 120px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('🎮', 240, 210);
    ctx.font = '900 44px system-ui, sans-serif';
    // Ajuste simple de texto en varias líneas
    const words = String(title || 'Juego').split(' ');
    const lines = []; let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > 400 && line) { lines.push(line); line = w; }
      else line = test;
    }
    if (line) lines.push(line);
    lines.slice(0, 3).forEach((l, i) => ctx.fillText(l, 240, 360 + i * 56));
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
  }

  async function saveGameToDB(id, title, coverBlob, files) {
    await idbPut('games', { id, title, coverBlob, createdAt: Date.now() });
    for (let i = 0; i < files.length; i++) {
      const key = id + '/' + files[i].path;
      await idbPut('files', { key, gameId: id, path: files[i].path, blob: files[i].blob });
      $('addProgress').style.width = Math.round(((i + 1) / files.length) * 100) + '%';
    }
  }

  /* ---------- Agregar juego: 3 formatos ---------- */
  function setTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.id !== 'panel-' + tab; });
    $('addError').hidden = true;
  }

  async function collectFilesForSave() {
    if (activeTab === 'single') {
      const f = $('singleFileInput').files[0];
      if (!f) throw new Error('Elige un archivo .html.');
      return [{ path: 'index.html', blob: f }];
    }
    if (activeTab === 'folder') {
      const list = Array.from($('folderInput').files || []);
      if (!list.length) throw new Error('Elige una carpeta con index.html.');
      // webkitRelativePath = "mi-juego/js/app.js" -> normalizeFiles quita la raíz
      return list.map((f) => ({ path: f.webkitRelativePath || f.name, blob: f }));
    }
    // zip
    const zf = $('zipInput').files[0];
    if (!zf) throw new Error('Elige un archivo .zip.');
    if (typeof JSZip === 'undefined') throw new Error('JSZip no está cargado. Conéctate a internet una vez para cachearlo y reintenta.');
    const zip = await JSZip.loadAsync(zf);
    const out = [];
    const entries = Object.values(zip.files);
    for (const entry of entries) {
      if (entry.dir) continue;
      const blob = await entry.async('blob');
      out.push({ path: entry.name, blob });
    }
    if (!out.length) throw new Error('El ZIP está vacío.');
    return out;
  }

  async function saveGame() {
    const title = $('gameTitleInput').value.trim();
    $('addError').hidden = true;
    $('addStatus').textContent = '';
    if (!title) { $('addError').textContent = 'Escribe el nombre del juego.'; $('addError').hidden = false; $('gameTitleInput').focus(); return; }
    const btn = $('saveGameBtn');
    btn.disabled = true;
    try {
      $('addStatus').textContent = 'Leyendo archivos…';
      let files = await collectFilesForSave();
      files = normalizeFiles(files);
      if (!files.length) throw new Error('No se encontraron archivos válidos.');
      if (!findIndex(files)) throw new Error('No se encontró index.html. Revisa que el juego tenga un index.html en su raíz o dentro de una sola carpeta.');

      // Portada: la elegida por papá, o una imagen dentro del juego, o generada.
      let coverBlob = $('coverInput').files[0] || null;
      if (!coverBlob) {
        const candidate = files.find((f) => /^(cover|portada|thumbnail)\.(png|jpg|jpeg|webp)$/i.test(f.path)) ||
          files.find((f) => /\.(png|jpg|jpeg|webp)$/i.test(f.path) && f.path.split('/').length <= 2);
        if (candidate) coverBlob = candidate.blob;
      }
      if (!coverBlob) coverBlob = await defaultCoverBlob(title);

      $('addStatus').textContent = `Guardando ${files.length} archivo(s) en la tablet…`;
      $('addProgress').style.width = '2%';
      const id = uid();
      await saveGameToDB(id, title, coverBlob, files);

      await loadGames();
      selectedIndex = games.findIndex((g) => g.id === id);
      render(); renderAdminList();
      closeModal('addModal');
      resetAddForm();
      toast('✅ ¡Juego guardado! Ya funciona sin internet.');
    } catch (e) {
      $('addError').textContent = e.message || 'Error al guardar el juego.';
      $('addError').hidden = false;
    } finally {
      btn.disabled = false;
      $('addStatus').textContent = '';
      $('addProgress').style.width = '0%';
    }
  }

  function resetAddForm() {
    $('gameTitleInput').value = '';
    $('coverInput').value = ''; $('singleFileInput').value = '';
    $('folderInput').value = ''; $('zipInput').value = '';
    $('coverPreview').hidden = true; $('coverPreview').src = '';
    $('addProgress').style.width = '0%';
    setTab('single');
  }

  /* ---------- Eventos ---------- */
  function bindEvents() {
    // Botones principales
    $('playBtn').addEventListener('click', () => { ensureAudio(); playSelected(); });
    $('prevBtn').addEventListener('click', () => move(-1));
    $('nextBtn').addEventListener('click', () => move(1));
    $('exitBtn').addEventListener('click', closePlayer);
    const exitFloat = $('exitFloatBtn'); if (exitFloat) exitFloat.addEventListener('click', closePlayer);

    // Mute
    const updateMuteIcon = () => { $('muteBtn').textContent = isMuted ? '🔇' : '🔊'; };
    updateMuteIcon();
    $('muteBtn').addEventListener('click', () => {
      isMuted = !isMuted;
      localStorage.setItem(MUTE_KEY, isMuted ? '1' : '0');
      updateMuteIcon();
      if (!isMuted) { playMenu(); if (musicOn) startBgMusic(); } else stopBgMusic();
    });

    // Teclado global
    document.addEventListener('keydown', (e) => {
      const playerOpen = !$('player').hidden;
      if (playerOpen) {
        if (e.key === 'Escape') { e.preventDefault(); closePlayer(); }
        return; // dentro del juego, no robar flechas / espacio al juego
      }
      // Si hay un modal abierto, Escape lo cierra
      const openModalEl = document.querySelector('.modal:not([hidden])');
      if (e.key === 'Escape' && openModalEl) { closeModal(openModalEl.id); return; }
      // No interferir mientras se escribe en inputs
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); move(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); move(1); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); playSelected(); }
    });

    // Rueda del ratón (DeX / mouse) — con throttle para no girar de más
    $('ringViewport').addEventListener('wheel', (e) => {
      e.preventDefault();
      if (wheelCooldown) return;
      wheelCooldown = true;
      setTimeout(() => { wheelCooldown = false; }, 180);
      move(e.deltaY > 0 ? 1 : -1);
    }, { passive: false });

    // Swipe táctil - CORREGIDO: escucha en todo #launcher (no solo en el viewport),
    // porque antes el overlay lo tapaba. Umbral 45px y debe ser mas horizontal que vertical.
    const swipeArea = $('launcher');
    swipeArea.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.changedTouches[0];
      touchStartX = t.clientX; touchStartY = t.clientY;
    }, { passive: true });
    swipeArea.addEventListener('touchend', (e) => {
      if (touchStartX === null) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      touchStartX = null; touchStartY = null;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        lastSwipeAt = Date.now();
        move(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
    // Rueda solo en viewport (mouse / DeX) - se mantiene abajo.
    // Re-render al rotar o cambiar de tamano (telefono <-> tablet, vertical <-> horizontal)
    let resizeT = null;
    window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(render, 80); });
    window.addEventListener('orientationchange', () => { setTimeout(render, 150); });

    // Flujo Papá -> Administrar
    $('adminBtn').addEventListener('click', () => { newMathChallenge(); openModal('parentGateModal'); });
    $('addFirstBtn').addEventListener('click', () => { newMathChallenge(); openModal('parentGateModal'); });
    $('openAddBtn').addEventListener('click', () => { closeModal('adminModal'); resetAddForm(); openModal('addModal'); });
    const forceBtn = $('forceUpdateBtn');
    if (forceBtn) forceBtn.addEventListener('click', async () => {
      try {
        if ('serviceWorker' in navigator) { const regs = await navigator.serviceWorker.getRegistrations(); for (const r of regs) await r.unregister(); }
        if ('caches' in window) { const keys = await caches.keys(); for (const k of keys) await caches.delete(k); }
      } catch (e) {}
      window.location.reload();
    });

    // Cerrar modales
    document.querySelectorAll('[data-close]').forEach((b) => {
      b.addEventListener('click', () => closeModal(b.dataset.close));
    });
    document.querySelectorAll('.modal').forEach((m) => {
      m.addEventListener('click', (e) => { if (e.target === m) closeModal(m.id); });
    });

    // Hold 2.5s
    const holdBtn = $('holdBtn');
    holdBtn.addEventListener('pointerdown', startHold);
    holdBtn.addEventListener('pointerup', stopHold);
    holdBtn.addEventListener('pointerleave', stopHold);
    holdBtn.addEventListener('pointercancel', stopHold);
    holdBtn.addEventListener('contextmenu', (e) => e.preventDefault());

    // Suma
    $('mathCheckBtn').addEventListener('click', () => {
      const v = parseInt($('mathAnswer').value, 10);
      if (v === mathAnswerExpected) unlockAdmin();
      else { $('mathError').hidden = false; $('mathAnswer').value = ''; $('mathAnswer').focus(); }
    });
    $('mathAnswer').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('mathCheckBtn').click(); });

    // Tabs agregar
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { setTab(b.dataset.tab); playMenu(); }));

    // Vista previa de portada
    $('coverInput').addEventListener('change', () => {
      const f = $('coverInput').files[0];
      if (!f) { $('coverPreview').hidden = true; return; }
      $('coverPreview').src = URL.createObjectURL(f);
      $('coverPreview').hidden = false;
    });

    // Guardar / cancelar agregar
    $('saveGameBtn').addEventListener('click', saveGame);
    $('cancelAddBtn').addEventListener('click', () => { closeModal('addModal'); resetAddForm(); });

    // Musica de fondo: boton + arranca con el primer toque (el navegador lo exige)
    updateMusicIcon();
    $('musicBtn').addEventListener('click', () => {
      ensureAudio();
      musicOn = !musicOn;
      localStorage.setItem(MUSIC_KEY, musicOn ? '1' : '0');
      updateMusicIcon();
      if (musicOn) startBgMusic(); else stopBgMusic();
      if (musicOn) playMenu();
    });
    // Splash: toca para entrar antes, si no se va solo
    const splashEl = $('splash');
    if (splashEl) splashEl.addEventListener('click', hideSplash);
    startParade();

    // Editar juego
    $('editCoverInput').addEventListener('change', () => {
      const f = $('editCoverInput').files[0];
      if (!f) return;
      $('editCoverPreview').src = URL.createObjectURL(f);
      $('editCoverPreview').hidden = false;
    });
    $('saveEditBtn').addEventListener('click', saveEdit);
    $('cancelEditBtn').addEventListener('click', () => { closeModal('editModal'); editingGameId = null; });

    // Gamepad GENERICO: conectar / desconectar + loop de lectura
    window.addEventListener('gamepadconnected', onGamepadConnected);
    window.addEventListener('gamepaddisconnected', onGamepadDisconnected);
    // Si el control ya estaba conectado antes de abrir la pagina, detectarlo sin esperar el evento
    try {
      const gps0 = (navigator.getGamepads && navigator.getGamepads()) || [];
      const first = Array.from(gps0).find((g) => !!g);
      if (first) { gamepadIndex = first.index; gamepadName = first.id || ''; updateGamepadUI(true, gamepadName); }
    } catch (e) {}
    if (!gamepadRaf) gamepadRaf = requestAnimationFrame(pollGamepad);

    // Primer gesto desbloquea AudioContext (requerido por navegadores) y arranca la musica
    const unlockAndMusic = () => { ensureAudio(); if (musicOn) startBgMusic(); };
    document.addEventListener('pointerdown', unlockAndMusic, { once: true });
    document.addEventListener('keydown', unlockAndMusic, { once: true });
  }

  /* ---------- Inicio ---------- */
  async function init() {
    bindEvents();
    // Pedir almacenamiento persistente para que Android no borre los juegos
    try {
      if (navigator.storage && navigator.storage.persist) {
        const persisted = await navigator.storage.persist();
        console.log('[Kids Launcher] storage.persist():', persisted);
      }
    } catch (e) { /* no crítico */ }

    try { await openDB(); } catch (e) {
      toast('Error: no se pudo abrir la base de datos local.');
      return;
    }
    await loadGames();
    render();

    // Mostrar version visible para comprobar que llego lo nuevo (arriba junto al logo)
    const verEl = $('appVersion'); if (verEl) verEl.textContent = APP_VERSION;
    // Registrar Service Worker con ruta relativa + auto-actualizacion
    if ('serviceWorker' in navigator) {
      try {
        const reg = await navigator.serviceWorker.register('./sw.js');
        console.log('[Kids Launcher] SW registrado:', reg.scope);
        // Si hay version nueva, activarla y recargar UNA vez para mostrarla
        let reloading = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (reloading) return; reloading = true; window.location.reload();
        });
        const activateWaiting = () => { if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' }); };
        if (reg.waiting) activateWaiting();
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) activateWaiting(); });
        });
        // Revisar si hay actualizacion al abrir
        reg.update().catch(() => {});
      } catch (e) {
        console.warn('[Kids Launcher] SW no registrado:', e);
        toast('Aviso: sin Service Worker los juegos no funcionarán offline.');
      }
    }
    // Mostrar aviso de instalación si el navegador lo permite
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); window._deferredPrompt = e; });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
