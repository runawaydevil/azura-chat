/**
 * SkullChat — widget de chat público (JavaScript puro) para AzuraCast "Custom JS for Public Pages".
 * Namespace único: window.SkullChat
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG — ajuste aqui (URL completa substitui resolução automática)
  // ---------------------------------------------------------------------------
  var CONFIG = {
    /** Caminho do WebSocket relativo ao origin (ex.: https://radio.example/public/... → wss://radio.example/chat/ws) */
    WS_PATH: '/chat/ws',
    /** Se não for null/string vazia, usa esta URL completa (wss://... ou ws://...) */
    WS_URL_OVERRIDE: null,
    /** Título exibido no cabeçalho */
    CHAT_TITLE: 'Skull Chat',
    /** Intervalo do heartbeat (ms) */
    HEARTBEAT_MS: 30000,
    /** Tamanho máximo da mensagem (caracteres) */
    MAX_MESSAGE_LENGTH: 500,
    /** Backoff máximo entre reconexões (ms) */
    RECONNECT_MAX_MS: 15000,
    /** Backoff inicial (ms); dobra a cada falha até RECONNECT_MAX_MS */
    RECONNECT_BASE_MS: 1000,
    /** Margem (px) para considerar a lista de mensagens “no fundo” antes de autoscroll */
    SCROLL_BOTTOM_THRESHOLD_PX: 48,
    /** Largura do painel (px) — referência para CSS injetado */
    PANEL_WIDTH_PX: 320,
  };

  var LS_USERNAME = 'skullchat_username';
  var LS_COLOR = 'skullchat_color';
  var LS_DRAFT = 'skullchat_draft';

  var state = {
    initialized: false,
    destroyed: false,
    ws: null,
    reconnectTimer: null,
    heartbeatTimer: null,
    backoffMs: CONFIG.RECONNECT_BASE_MS,
    clientClosed: false,
    root: null,
    styleEl: null,
    els: {},
  };

  // ---------------------------------------------------------------------------
  // Utilitários
  // ---------------------------------------------------------------------------

  function debug() {
    if (typeof console !== 'undefined' && console.debug) {
      console.debug.apply(console, ['[SkullChat]'].concat([].slice.call(arguments)));
    }
  }

  function safeJsonParse(str) {
    try {
      return JSON.parse(str);
    } catch (e) {
      debug('JSON parse falhou', e);
      return null;
    }
  }

  function clampInt(n, min, max) {
    var x = parseInt(n, 10);
    if (isNaN(x)) return min;
    return Math.min(max, Math.max(min, x));
  }

  function hashString(s) {
    var h = 0;
    var i;
    for (i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return Math.abs(h);
  }

  /** Cor HSL determinística a partir do username (mesmo nome → mesma cor). */
  function colorFromUsername(username) {
    var hue = hashString(String(username)) % 360;
    return 'hsl(' + hue + ', 70%, 45%)';
  }

  /** Aceita apenas hsl(...) com números, %, espaços, vírgulas e ponto decimal. */
  function isSafeHslColor(str) {
    if (typeof str !== 'string' || str.length > 80) return false;
    var t = str.trim().toLowerCase();
    if (t.indexOf('hsl(') !== 0 || t.indexOf(')') !== t.length - 1) return false;
    if (/[<>\"'&;{}\\]/.test(t)) return false;
    var inner = t.slice(4, -1);
    if (!/^[\d\s.,%]+$/.test(inner)) return false;
    return true;
  }

  function displayColorForMessage(username, serverColor) {
    if (isSafeHslColor(serverColor)) return serverColor.trim();
    return colorFromUsername(username);
  }

  function generateRandomUsername() {
    var n = 1000 + Math.floor(Math.random() * 9000);
    return 'Skull' + n;
  }

  function readLocalStorage(key) {
    try {
      return window.localStorage ? window.localStorage.getItem(key) : null;
    } catch (e) {
      debug('localStorage indisponível', key);
      return null;
    }
  }

  function writeLocalStorage(key, value) {
    try {
      if (window.localStorage) window.localStorage.setItem(key, value);
    } catch (e) {
      debug('localStorage write falhou', key);
    }
  }

  function removeLocalStorage(key) {
    try {
      if (window.localStorage) window.localStorage.removeItem(key);
    } catch (e) { /* ignore */ }
  }

  function ensureIdentity() {
    var u = readLocalStorage(LS_USERNAME);
    var c = readLocalStorage(LS_COLOR);
    if (!u || typeof u !== 'string' || u.length < 1) {
      u = generateRandomUsername();
      writeLocalStorage(LS_USERNAME, u);
    }
    if (!c || !isSafeHslColor(c)) {
      c = colorFromUsername(u);
      writeLocalStorage(LS_COLOR, c);
    }
    return { username: u, color: c };
  }

  function formatTimeLocal(ts) {
    var t = typeof ts === 'number' && !isNaN(ts) ? ts : Date.now();
    var d = new Date(t);
    var h = d.getHours();
    var m = d.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  function buildWebSocketUrl() {
    if (CONFIG.WS_URL_OVERRIDE && String(CONFIG.WS_URL_OVERRIDE).trim()) {
      return String(CONFIG.WS_URL_OVERRIDE).trim();
    }
    var proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    var host = window.location.host;
    var path = CONFIG.WS_PATH.indexOf('/') === 0 ? CONFIG.WS_PATH : '/' + CONFIG.WS_PATH;
    return proto + '//' + host + path;
  }

  function isMessagesNearBottom() {
    var el = state.els.messages;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= CONFIG.SCROLL_BOTTOM_THRESHOLD_PX;
  }

  function scrollMessagesToBottom() {
    var el = state.els.messages;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }

  // ---------------------------------------------------------------------------
  // Estado visual de conexão
  // ---------------------------------------------------------------------------

  function setConnectionStatus(mode) {
    var statusEl = state.els.status;
    if (!statusEl) return;
    statusEl.classList.remove(
      'skullchat-status--connecting',
      'skullchat-status--online',
      'skullchat-status--offline',
      'skullchat-status--unavailable'
    );
    statusEl.classList.add('skullchat-status--' + mode);
    if (mode === 'connecting') statusEl.textContent = 'Conectando…';
    else if (mode === 'online') statusEl.textContent = 'Online';
    else if (mode === 'offline') statusEl.textContent = 'Offline';
    else if (mode === 'unavailable') statusEl.textContent = 'Chat indisponível';
  }

  function setPresenceCount(n) {
    var el = state.els.online;
    if (!el) return;
    var num = clampInt(n, 0, 999999);
    el.textContent = num > 0 ? num + ' online' : '';
  }

  function updateLimitHint() {
    var input = state.els.input;
    var hint = state.els.limitHint;
    if (!input || !hint) return;
    var len = input.value.length;
    var max = CONFIG.MAX_MESSAGE_LENGTH;
    if (len >= max) {
      hint.textContent = 'Limite: ' + max + ' caracteres.';
      hint.hidden = false;
    } else if (len >= max - 40) {
      hint.textContent = len + '/' + max;
      hint.hidden = false;
    } else {
      hint.textContent = '';
      hint.hidden = true;
    }
  }

  function saveDraft() {
    if (state.els.input) writeLocalStorage(LS_DRAFT, state.els.input.value);
  }

  // ---------------------------------------------------------------------------
  // Renderização de mensagens (textContent apenas)
  // ---------------------------------------------------------------------------

  function appendChatMessage(obj, opts) {
    opts = opts || {};
    var atBottom = isMessagesNearBottom();
    var wrap = document.createElement('div');
    wrap.className = 'skullchat-msg';

    var meta = document.createElement('div');
    meta.className = 'skullchat-meta';

    var author = document.createElement('span');
    author.className = 'skullchat-msg-author';
    var uname = typeof obj.username === 'string' ? obj.username : '?';
    author.textContent = uname;
    author.style.color = displayColorForMessage(uname, obj.color);

    var time = document.createElement('time');
    time.className = 'skullchat-msg-time';
    time.setAttribute('datetime', new Date(obj.timestamp || Date.now()).toISOString());
    time.textContent = formatTimeLocal(obj.timestamp);

    meta.appendChild(author);
    meta.appendChild(document.createTextNode(' '));
    meta.appendChild(time);

    var body = document.createElement('div');
    body.className = 'skullchat-msg-body';
    body.textContent = typeof obj.text === 'string' ? obj.text : '';

    wrap.appendChild(meta);
    wrap.appendChild(body);
    state.els.messages.appendChild(wrap);

    if (atBottom || opts.forceScroll) scrollMessagesToBottom();
  }

  function appendSystemMessage(text, ts) {
    var atBottom = isMessagesNearBottom();
    var div = document.createElement('div');
    div.className = 'skullchat-msg skullchat-msg-system';
    div.textContent = formatTimeLocal(ts) + ' — ' + (typeof text === 'string' ? text : '');
    state.els.messages.appendChild(div);
    if (atBottom) scrollMessagesToBottom();
  }

  function clearMessages() {
    if (state.els.messages) state.els.messages.textContent = '';
  }

  // ---------------------------------------------------------------------------
  // WebSocket: envio
  // ---------------------------------------------------------------------------

  function wsSend(obj) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      debug('wsSend ignorado (socket não aberto)');
      return false;
    }
    try {
      state.ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      debug('wsSend erro', e);
      return false;
    }
  }

  function sendJoin() {
    var id = ensureIdentity();
    wsSend({
      type: 'join',
      username: id.username,
      color: id.color,
    });
  }

  function stopHeartbeat() {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    state.heartbeatTimer = setInterval(function () {
      wsSend({ type: 'ping', timestamp: Date.now() });
    }, CONFIG.HEARTBEAT_MS);
  }

  function clearReconnectTimer() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (state.destroyed || state.clientClosed) return;
    clearReconnectTimer();
    var delay = Math.min(state.backoffMs, CONFIG.RECONNECT_MAX_MS);
    debug('reconnect em', delay, 'ms');
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      if (!state.destroyed && !state.clientClosed) openWebSocket();
    }, delay);
    state.backoffMs = Math.min(state.backoffMs * 2, CONFIG.RECONNECT_MAX_MS);
  }

  // ---------------------------------------------------------------------------
  // WebSocket: mensagens recebidas
  // ---------------------------------------------------------------------------

  function handleServerPayload(data) {
    if (!data || typeof data !== 'object') return;
    var t = data.type;

    if (t === 'history' && Array.isArray(data.messages)) {
      clearMessages();
      var i;
      for (i = 0; i < data.messages.length; i++) {
        var m = data.messages[i];
        if (m && m.type === 'message') handleServerPayload(m);
      }
      scrollMessagesToBottom();
      return;
    }

    if (t === 'message') {
      appendChatMessage({
        username: data.username,
        color: data.color,
        text: data.text,
        timestamp: data.timestamp,
      });
      return;
    }

    if (t === 'system') {
      appendSystemMessage(data.text, data.timestamp);
      return;
    }

    if (t === 'presence' && typeof data.online !== 'undefined') {
      setPresenceCount(data.online);
      return;
    }

    if (t === 'pong') {
      debug('pong', data.timestamp);
      return;
    }

    debug('tipo ignorado', t);
  }

  function openWebSocket() {
    if (state.destroyed) return;
    if (typeof WebSocket === 'undefined') {
      setConnectionStatus('unavailable');
      return;
    }

    if (state.ws && (state.ws.readyState === WebSocket.CONNECTING || state.ws.readyState === WebSocket.OPEN)) {
      debug('openWebSocket: já existe conexão ativa');
      return;
    }

    if (state.ws) {
      try {
        state.ws.close();
      } catch (e) { /* ignore */ }
      state.ws = null;
    }

    var url = buildWebSocketUrl();
    debug('conectando', url);
    setConnectionStatus('connecting');

    var socket;
    try {
      socket = new WebSocket(url);
    } catch (e) {
      debug('WebSocket constructor falhou', e);
      setConnectionStatus('offline');
      scheduleReconnect();
      return;
    }

    state.ws = socket;

    socket.onopen = function () {
      if (state.destroyed) return;
      debug('aberto');
      state.backoffMs = CONFIG.RECONNECT_BASE_MS;
      setConnectionStatus('online');
      sendJoin();
      startHeartbeat();
    };

    socket.onmessage = function (ev) {
      if (state.destroyed) return;
      var raw = ev.data;
      if (typeof raw !== 'string') return;
      var data = safeJsonParse(raw);
      if (!data) return;
      handleServerPayload(data);
    };

    socket.onerror = function () {
      debug('erro de socket');
    };

    socket.onclose = function () {
      debug('fechado');
      state.ws = null;
      stopHeartbeat();
      if (state.destroyed) return;
      if (state.clientClosed) {
        setConnectionStatus('offline');
        return;
      }
      setConnectionStatus('offline');
      scheduleReconnect();
    };
  }

  // ---------------------------------------------------------------------------
  // Estilos mínimos (isolados skullchat-)
  // ---------------------------------------------------------------------------

  function injectStyles() {
    if (state.styleEl) return;
    var css =
      '.skullchat-root{box-sizing:border-box;font-family:system-ui,Segoe UI,sans-serif;font-size:14px;line-height:1.35;}' +
      '.skullchat-root *,.skullchat-root *::before,.skullchat-root *::after{box-sizing:border-box;}' +
      '.skullchat-panel{position:fixed;top:12px;right:12px;bottom:12px;width:' +
      CONFIG.PANEL_WIDTH_PX +
      'px;max-width:calc(100vw - 24px);display:flex;flex-direction:column;' +
      'border:1px solid #ccc;background:#fff;color:#111;z-index:99999;}' +
      '.skullchat-header{flex:0 0 auto;padding:8px 10px;border-bottom:1px solid #ddd;display:flex;flex-wrap:wrap;align-items:center;gap:6px;}' +
      '.skullchat-title{font-weight:600;}' +
      '.skullchat-status{font-size:12px;color:#555;}' +
      '.skullchat-status--online{color:#0a0;}' +
      '.skullchat-status--offline{color:#a00;}' +
      '.skullchat-status--connecting{color:#a60;}' +
      '.skullchat-status--unavailable{color:#888;}' +
      '.skullchat-online{margin-left:auto;font-size:12px;color:#555;}' +
      '.skullchat-messages{flex:1 1 auto;overflow:auto;padding:8px;border-bottom:1px solid #eee;}' +
      '.skullchat-msg{margin-bottom:8px;word-break:break-word;}' +
      '.skullchat-meta{font-size:12px;margin-bottom:2px;}' +
      '.skullchat-msg-author{font-weight:600;}' +
      '.skullchat-msg-time{color:#888;}' +
      '.skullchat-msg-body{white-space:pre-wrap;}' +
      '.skullchat-msg-system{font-size:12px;color:#666;font-style:italic;}' +
      '.skullchat-form{flex:0 0 auto;padding:8px;display:flex;flex-direction:column;gap:6px;}' +
      '.skullchat-input{width:100%;min-height:56px;resize:vertical;padding:6px;border:1px solid #ccc;font:inherit;}' +
      '.skullchat-send{align-self:flex-end;padding:6px 12px;font:inherit;cursor:pointer;}' +
      '.skullchat-limit-hint{font-size:11px;color:#a00;min-height:1em;}';

    var el = document.createElement('style');
    el.setAttribute('data-skullchat', '1');
    el.textContent = css;
    (document.head || document.documentElement).appendChild(el);
    state.styleEl = el;
  }

  function buildDom() {
    var root = document.createElement('div');
    root.className = 'skullchat-root';
    root.setAttribute('data-skullchat-root', '1');

    var panel = document.createElement('div');
    panel.className = 'skullchat-panel';

    var header = document.createElement('header');
    header.className = 'skullchat-header';

    var title = document.createElement('span');
    title.className = 'skullchat-title';
    title.textContent = CONFIG.CHAT_TITLE;

    var status = document.createElement('span');
    status.className = 'skullchat-status skullchat-status--offline';
    status.textContent = 'Offline';

    var online = document.createElement('span');
    online.className = 'skullchat-online';
    online.setAttribute('aria-live', 'polite');
    online.textContent = '';

    header.appendChild(title);
    header.appendChild(status);
    header.appendChild(online);

    var messages = document.createElement('div');
    messages.className = 'skullchat-messages';
    messages.setAttribute('role', 'log');
    messages.setAttribute('aria-live', 'polite');

    var form = document.createElement('div');
    form.className = 'skullchat-form';

    var limitHint = document.createElement('div');
    limitHint.className = 'skullchat-limit-hint';
    limitHint.hidden = true;

    var input = document.createElement('textarea');
    input.className = 'skullchat-input';
    input.setAttribute('maxlength', String(CONFIG.MAX_MESSAGE_LENGTH));
    input.setAttribute('rows', '3');
    input.setAttribute('aria-label', 'Mensagem do chat');

    var sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'skullchat-send';
    sendBtn.textContent = 'Enviar';

    form.appendChild(limitHint);
    form.appendChild(input);
    form.appendChild(sendBtn);

    panel.appendChild(header);
    panel.appendChild(messages);
    panel.appendChild(form);
    root.appendChild(panel);

    state.root = root;
    state.els = {
      panel: panel,
      header: header,
      title: title,
      status: status,
      online: online,
      messages: messages,
      form: form,
      limitHint: limitHint,
      input: input,
      sendBtn: sendBtn,
    };

    sendBtn.addEventListener('click', function () {
      SkullChat.sendMessage(input.value);
    });

    input.addEventListener('input', function () {
      var v = input.value;
      var max = CONFIG.MAX_MESSAGE_LENGTH;
      if (v.length > max) input.value = v.slice(0, max);
      updateLimitHint();
      saveDraft();
    });

    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      if (e.shiftKey) return;
      e.preventDefault();
      SkullChat.sendMessage(input.value);
    });

    var draft = readLocalStorage(LS_DRAFT);
    if (draft && typeof draft === 'string') {
      input.value = draft.slice(0, CONFIG.MAX_MESSAGE_LENGTH);
      updateLimitHint();
    }
  }

  // ---------------------------------------------------------------------------
  // API pública
  // ---------------------------------------------------------------------------

  var SkullChat = {
    init: function () {
      if (state.destroyed) {
        state.destroyed = false;
        state.initialized = false;
      }
      if (state.initialized) {
        debug('init: já inicializado');
        return;
      }
      if (!document.body) {
        debug('init: body ausente, adiar');
        return;
      }

      injectStyles();
      buildDom();
      document.body.appendChild(state.root);
      state.initialized = true;

      if (typeof WebSocket === 'undefined') {
        setConnectionStatus('unavailable');
        appendSystemMessage('WebSocket não suportado neste navegador.', Date.now());
        return;
      }

      SkullChat.connect();
    },

    connect: function () {
      state.clientClosed = false;
      if (!state.initialized) SkullChat.init();
      if (typeof WebSocket === 'undefined') return;
      clearReconnectTimer();
      state.backoffMs = CONFIG.RECONNECT_BASE_MS;
      openWebSocket();
    },

    disconnect: function () {
      state.clientClosed = true;
      clearReconnectTimer();
      stopHeartbeat();
      if (state.ws) {
        try {
          state.ws.close();
        } catch (e) { /* ignore */ }
        state.ws = null;
      }
      setConnectionStatus('offline');
    },

    sendMessage: function (text) {
      if (!state.els.input) return;
      var trimmed = String(text == null ? '' : text).trim();
      if (!trimmed) return;
      if (trimmed.length > CONFIG.MAX_MESSAGE_LENGTH) {
        updateLimitHint();
        return;
      }
      var id = ensureIdentity();
      var ts = Date.now();
      var ok = wsSend({
        type: 'message',
        username: id.username,
        color: id.color,
        text: trimmed,
        timestamp: ts,
      });
      if (ok) {
        state.els.input.value = '';
        writeLocalStorage(LS_DRAFT, '');
        updateLimitHint();
      }
    },

    setUsername: function (name) {
      var s = String(name == null ? '' : name).trim();
      if (!s) return;
      writeLocalStorage(LS_USERNAME, s);
      var col = colorFromUsername(s);
      writeLocalStorage(LS_COLOR, col);
      if (state.ws && state.ws.readyState === WebSocket.OPEN) sendJoin();
    },

    getUsername: function () {
      return ensureIdentity().username;
    },

    getColor: function () {
      return ensureIdentity().color;
    },

    destroy: function () {
      state.destroyed = true;
      state.clientClosed = true;
      clearReconnectTimer();
      stopHeartbeat();
      if (state.ws) {
        try {
          state.ws.close();
        } catch (e) { /* ignore */ }
        state.ws = null;
      }
      if (state.root && state.root.parentNode) {
        state.root.parentNode.removeChild(state.root);
      }
      state.root = null;
      if (state.styleEl && state.styleEl.parentNode) {
        state.styleEl.parentNode.removeChild(state.styleEl);
      }
      state.styleEl = null;
      state.els = {};
      state.initialized = false;
    },
  };

  window.SkullChat = SkullChat;

  function boot() {
    SkullChat.init();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
