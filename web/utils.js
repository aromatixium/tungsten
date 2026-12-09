(() => {
  const WP = (window.WatchParty = window.WatchParty || {});
  const utils = (WP.utils = WP.utils || {});
  const state = WP.state;
  const C = WP.constants;

  // --- Time & Sync Locking ---------------------------------------------------
  const nowMs = () => Date.now();
  const getServerNow = () => nowMs() + (state.serverOffsetMs || 0);

  const adjustedPosition = (position, serverTs) => {
    const serverNow = getServerNow();
    const ts = typeof serverTs === 'number' ? serverTs : serverNow;
    const elapsed = Math.max(0, serverNow - ts) + C.SYNC_LEAD_MS;
    return position + elapsed / 1000;
  };

  const scheduleAt = (serverTs, fn) => {
    if (state.pendingActionTimer) {
      clearTimeout(state.pendingActionTimer);
      state.pendingActionTimer = null;
    }
    const delay = Math.max(0, serverTs - getServerNow());
    if (delay === 0) {
      fn();
      return;
    }
    state.pendingActionTimer = setTimeout(() => {
      state.pendingActionTimer = null;
      fn();
    }, delay);
  };

  let syncingTimer = null;
  const startSyncing = (ms = C.SUPPRESS_MS) => {
    state.isSyncing = true;
    if (syncingTimer) clearTimeout(syncingTimer);
    syncingTimer = setTimeout(() => {
      syncingTimer = null;
      state.isSyncing = false;
    }, ms);
  };

  const suppress = (ms = C.SUPPRESS_MS) => {
    state.suppressUntil = nowMs() + ms;
  };

  const shouldSend = () => nowMs() >= (state.suppressUntil || 0);

  // --- Formatting & Auth Headers --------------------------------------------
  const escapeHtml = (str) => {
    if (typeof str !== 'string') return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  const stripQuotes = (s) => String(s || '').replace(/"/g, '');

  const buildAuthHeader = (apiClient, token) => {
    const safeCall = (fn) => {
      try {
        return typeof fn === 'function' ? fn.call(apiClient) : null;
      } catch (_) {
        return null;
      }
    };
    const parts = [];
    const client = safeCall(apiClient?.applicationName) || apiClient?._appName;
    const device = safeCall(apiClient?.deviceName) || apiClient?._deviceName;
    const deviceId = safeCall(apiClient?.deviceId) || apiClient?._deviceId;
    const version = safeCall(apiClient?.applicationVersion) || apiClient?._appVersion;
    if (client) parts.push(`Client="${stripQuotes(client)}"`);
    if (device) parts.push(`Device="${stripQuotes(device)}"`);
    if (deviceId) parts.push(`DeviceId="${stripQuotes(deviceId)}"`);
    if (version) parts.push(`Version="${stripQuotes(version)}"`);
    if (token) parts.push(`Token="${stripQuotes(token)}"`);
    return `MediaBrowser ${parts.join(', ')}`;
  };

  const validateWsUrl = (url) => {
    const warnings = [];
    if (!url || !String(url).trim()) return warnings;
    let parsed;
    try {
      parsed = new URL(String(url).trim());
    } catch (_) {
      return ['Session Server URL is not a valid URL.'];
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      warnings.push(`Expected ws:// or wss:// (got ${parsed.protocol})`);
    }
    if (parsed.protocol === 'ws:' && window.location.protocol === 'https:') {
      warnings.push('Using insecure ws:// on an https:// page may be blocked by the browser.');
    }
    if (
      parsed.hostname &&
      !parsed.hostname.includes('.') &&
      parsed.hostname !== 'localhost' &&
      !/^[\d.]+$/.test(parsed.hostname)
    ) {
      warnings.push(`'${parsed.hostname}' looks like an internal Docker hostname.`);
    }
    return warnings;
  };

  // --- Democratic Mode Helpers ----------------------------------------------
  const canControlPlayback = () => state.isHost || (state.democraticMode && state.roomStarted);

  const expectedRoomPosition = () => {
    if (!state.lastSyncServerTs) return null;
    if (state.lastSyncPlayState === 'playing') {
      return state.lastSyncPosition + Math.max(0, getServerNow() - state.lastSyncServerTs) / 1000;
    }
    return state.lastSyncPosition;
  };

  const mirrorRoomState = (position, playState) => {
    state.lastSyncServerTs = getServerNow();
    if (typeof position === 'number') state.lastSyncPosition = position;
    if (playState) state.lastSyncPlayState = playState;
  };

  const armCommandGuard = (position, playState) => {
    state.commandGuardUntil = nowMs() + C.COMMAND_GUARD_MS;
    state.commandGuardPosition = position;
    state.commandGuardPlayState = playState;
    state.commandGuardServerTs = getServerNow();
  };

  const commandGuardBlocks = (msg) => {
    if (!state.democraticMode || !state.commandGuardUntil || nowMs() >= state.commandGuardUntil) {
      state.commandGuardUntil = 0;
      return false;
    }
    const p = msg.payload || {};
    const agreesState = !p.play_state || p.play_state === state.commandGuardPlayState;
    const elapsed = Math.max(0, getServerNow() - (state.commandGuardServerTs || getServerNow())) / 1000;
    const expectedGuardPos =
      state.commandGuardPlayState === 'playing'
        ? state.commandGuardPosition + elapsed
        : state.commandGuardPosition;
    const agreesPos =
      typeof p.position !== 'number' ||
      Math.abs(p.position - expectedGuardPos) <= C.COMMAND_GUARD_TOLERANCE_SEC;
    if (agreesState && agreesPos) {
      state.commandGuardUntil = 0;
      return false;
    }
    return true;
  };

  const isEchoOfRoomState = (action, video) => {
    if (!state.lastSyncServerTs || !video) return false;
    if (action === 'play') return state.lastSyncPlayState === 'playing';
    if (action === 'pause') return state.lastSyncPlayState === 'paused';
    if (action === 'seek') {
      const expected = expectedRoomPosition();
      return expected !== null && Math.abs(video.currentTime - expected) < C.SEEK_THRESHOLD;
    }
    return false;
  };

  // --- Video & Native Desktop (mpv) Adapter ---------------------------------
  const NATIVE_POLL_MS = 250;
  const NATIVE_SEEK_JUMP_SEC = 1.0;
  const NATIVE_SEEK_SETTLE_MS = 300;
  let nativeAdapter = null;
  let nativeInstance = null;

  const createNativeAdapter = (instance) => {
    const listeners = { waiting: [], canplay: [], loadeddata: [], playing: [], play: [], pause: [], seeked: [] };
    const data = {
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      readyState: 0,
      seeking: false,
      lastPollTs: Date.now(),
      seekSettleTimer: null,
      loadedFired: false
    };
    const fire = (type) => {
      for (const fn of listeners[type] || []) {
        try { fn(); } catch (_) {}
      }
    };
    const poll = () => {
      let rawMs, isPaused, rate;
      try {
        rawMs = instance.currentTime();
        isPaused = instance.paused();
        rate = typeof instance.getPlaybackRate === 'function' ? instance.getPlaybackRate() : 1;
      } catch (_) {
        return;
      }
      if (typeof rawMs !== 'number') return;
      const now = Date.now();
      const elapsedSec = Math.max(0, now - data.lastPollTs) / 1000;
      data.lastPollTs = now;
      const newTime = rawMs / 1000;
      if (!data.loadedFired) {
        data.loadedFired = true;
        data.readyState = 4;
        fire('loadeddata');
        fire('canplay');
      }
      if (!data.seeking) {
        const expected = data.paused ? data.currentTime : data.currentTime + elapsedSec * (data.playbackRate || 1);
        data.currentTime = newTime;
        if (Math.abs(newTime - expected) > NATIVE_SEEK_JUMP_SEC) fire('seeked');
      } else {
        data.currentTime = newTime;
      }
      if (isPaused !== data.paused) {
        data.paused = isPaused;
        fire(isPaused ? 'pause' : 'play');
        if (!isPaused) fire('playing');
      }
      data.playbackRate = rate;
    };
    const intervalId = setInterval(poll, NATIVE_POLL_MS);
    poll();
    return {
      __wpNativeAdapter: true,
      get currentTime() { return data.currentTime; },
      set currentTime(val) {
        data.currentTime = val;
        data.seeking = true;
        try { instance.currentTime(val * 1000); } catch (_) {}
        if (data.seekSettleTimer) clearTimeout(data.seekSettleTimer);
        data.seekSettleTimer = setTimeout(() => { data.seeking = false; }, NATIVE_SEEK_SETTLE_MS);
      },
      get paused() { return data.paused; },
      get playbackRate() { return data.playbackRate; },
      set playbackRate(val) {
        data.playbackRate = val;
        try { instance.setPlaybackRate(val); } catch (_) {}
      },
      get readyState() { return data.readyState; },
      get networkState() { return 0; },
      get seeking() { return data.seeking; },
      play() {
        try {
          if (typeof instance.unpause === 'function') instance.unpause();
          else if (typeof instance.resume === 'function') instance.resume();
        } catch (_) {}
        return Promise.resolve();
      },
      pause() { try { instance.pause(); } catch (_) {} },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter((f) => f !== fn);
      },
      __destroy() {
        clearInterval(intervalId);
        if (data.seekSettleTimer) clearTimeout(data.seekSettleTimer);
      }
    };
  };

  const teardownNative = () => {
    if (nativeAdapter) nativeAdapter.__destroy();
    nativeAdapter = null;
    nativeInstance = null;
  };

  const getVideo = () => {
    const real = document.querySelector('video');
    if (real) {
      teardownNative();
      return real;
    }
    const instance = window._mpvVideoPlayerInstance;
    if (!instance || typeof instance.currentTime !== 'function' || typeof instance.paused !== 'function') {
      teardownNative();
      return null;
    }
    if (nativeAdapter && nativeInstance !== instance) teardownNative();
    if (!nativeAdapter) {
      nativeAdapter = createNativeAdapter(instance);
      nativeInstance = instance;
    }
    return nativeAdapter;
  };

  const isVideoReady = () => {
    const v = getVideo();
    return !!(v && v.readyState >= 3);
  };

  const isBuffering = () => {
    const v = getVideo();
    return !!(v && (v.readyState < 3 || (v.networkState === 2 && v.readyState < 4)));
  };

  const isSeeking = () => {
    const v = getVideo();
    return !!(v && v.seeking);
  };

  const getPlaybackManager = () => window.playbackManager || window.PlaybackManager || window.app?.playbackManager;

  // --- Jellyfin Media & Session Detection -----------------------------------
  const normalizeItemId = (id) => {
    if (typeof id !== 'string') return null;
    const clean = id.replace(/-/g, '').trim().toLowerCase();
    return /^[0-9a-f]{32}$/.test(clean) ? clean : null;
  };

  const getCurrentItem = () => {
    const pm = getPlaybackManager();
    if (!pm) return null;
    if (typeof pm.getCurrentItem === 'function') return pm.getCurrentItem();
    if (typeof pm.currentItem === 'function') return pm.currentItem();
    return pm.currentItem || pm._currentItem || window.NowPlayingItem || null;
  };

  const getItemIdFromGlobals = () => {
    try {
      if (window.NowPlayingItem?.Id) return window.NowPlayingItem.Id;
      if (window.Emby?.Page?.currentItem?.Id) return window.Emby.Page.currentItem.Id;
      if (window.appRouter?.currentRouteInfo?.options?.item?.Id) {
        return window.appRouter.currentRouteInfo.options.item.Id;
      }
      const playbackInfo = globalThis.sessionStorage?.getItem?.('playbackInfo');
      if (playbackInfo) {
        const info = JSON.parse(playbackInfo);
        if (info?.ItemId && /^[a-f0-9-]{32,36}$/i.test(info.ItemId)) return info.ItemId;
      }
    } catch (_) {}
    const item = getCurrentItem();
    return item?.Id || null;
  };

  const isOnHiddenPage = (el) => typeof el?.closest === 'function' && !!el.closest('.page.hide');

  const firstOnVisiblePage = (selector) => {
    if (typeof document.querySelectorAll !== 'function') {
      const el = document.querySelector?.(selector);
      return el && !isOnHiddenPage(el) ? el : null;
    }
    const list = document.querySelectorAll(selector);
    for (let i = 0; i < list.length; i++) {
      if (!isOnHiddenPage(list[i])) return list[i];
    }
    return null;
  };

  const getItemIdFromDom = () => {
    const titleEl = firstOnVisiblePage('.osdTitle[data-id], .videoOsdTitle[data-id], [class*="osd"] [data-id]');
    const titleId = normalizeItemId(titleEl?.dataset?.id || titleEl?.getAttribute?.('data-id'));
    if (titleId) return titleId;

    const selectors = [
      '.videoOsd [data-itemid]',
      '.videoOsdBottom [data-itemid]',
      '.videoOsdBottom [data-id]',
      '.page:not(.hide) [data-itemid]',
      '.page:not(.hide) [data-id]'
    ];
    for (const sel of selectors) {
      const el = firstOnVisiblePage(sel);
      const id = el?.getAttribute?.('data-itemid') || el?.getAttribute?.('data-id');
      const n = normalizeItemId(id);
      if (n) return n;
    }
    return null;
  };

  const getItemIdFromUrl = () => {
    const hash = window.location?.hash || '';
    const patterns = [
      /[?&]id=([0-9a-fA-F-]{32,36})/,
      /\/items\/([0-9a-fA-F-]{32,36})/i,
      /\/videos\/([0-9a-fA-F-]{32,36})/i,
      /id=([0-9a-fA-F-]{32,36})/
    ];
    for (const pattern of patterns) {
      const match = hash.match(pattern);
      if (match) {
        const n = normalizeItemId(match[1]);
        if (n) return n;
      }
    }
    return null;
  };

  const getCurrentItemId = () =>
    normalizeItemId(getItemIdFromGlobals()) ||
    getItemIdFromDom() ||
    getItemIdFromUrl() ||
    normalizeItemId(state.serverNowPlayingId);

  const isOnRoomMedia = () => {
    const roomMedia = normalizeItemId(state.roomMediaId);
    if (!roomMedia) return true;
    return normalizeItemId(getCurrentItemId()) === roomMedia;
  };

  const apiFetch = (path, options = {}) => {
    const apiClient = window.ApiClient;
    if (!apiClient || typeof window.fetch !== 'function') return Promise.resolve(null);
    const token = apiClient.accessToken?.() || apiClient._serverInfo?.AccessToken || '';
    const baseUrl = apiClient.serverAddress?.() || apiClient._serverAddress || '';
    const authHeader = buildAuthHeader(apiClient, token);
    const headers = {
      Authorization: authHeader,
      ...(token ? { 'X-Emby-Token': token } : {}),
      ...(options.headers || {})
    };
    const url = path.startsWith('http') ? path : `${baseUrl}${path}`;
    return window.fetch(url, { ...options, headers });
  };

  const getOwnSession = async () => {
    const apiClient = window.ApiClient;
    if (!apiClient) return null;
    const deviceId = apiClient.deviceId?.() || apiClient._deviceId;
    if (!deviceId) return null;
    const res = await apiFetch(`/Sessions?deviceId=${encodeURIComponent(deviceId)}`);
    if (!res || !res.ok) return null;
    const sessions = await res.json();
    if (!Array.isArray(sessions)) return null;
    const userId = normalizeItemId(apiClient.getCurrentUserId?.() || apiClient._currentUserId || state.userId || '');
    const own = sessions.filter((s) => s && s.DeviceId === deviceId);
    const s = own.find((x) => userId && normalizeItemId(x.UserId) === userId) || own[0] || sessions[0] || null;
    if (!s) return null;
    return {
      id: s.Id,
      nowPlayingItemId: normalizeItemId(s.NowPlayingItem?.Id)
    };
  };

  const refreshServerNowPlaying = async () => {
    try {
      const s = await getOwnSession();
      const id = s?.nowPlayingItemId || null;
      if (id) state.serverNowPlayingId = id;
      return id;
    } catch (_) {
      return null;
    }
  };

  const clearServerNowPlaying = () => {
    state.serverNowPlayingId = '';
  };

  const resolveCurrentItemId = async ({ retries = 4, delayMs = 500 } = {}) => {
    const local = normalizeItemId(getItemIdFromGlobals()) || getItemIdFromDom() || getItemIdFromUrl();
    if (local) return local;
    for (let i = 0; i <= retries; i++) {
      const id = await refreshServerNowPlaying();
      if (id) return id;
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
    }
    return normalizeItemId(state.serverNowPlayingId);
  };

  // --- Logging --------------------------------------------------------------
  const log = (category, data) => {
    const parts = Object.entries(data || {}).map(([k, v]) =>
      typeof v === 'number' ? `${k}=${Number.isInteger(v) ? v : v.toFixed(2)}` : `${k}=${v}`
    );
    const message = parts.join(' ');
    console.log(`[WP:${category}] ${message}`);
    if (state.ws && state.ws.readyState === 1 && WP.actions?.send) {
      WP.actions.send('client_log', { category, message });
    } else if (state.logBuffer.length < state.logBufferMax) {
      state.logBuffer.push({ category, message });
    }
  };

  const flushLogBuffer = () => {
    if (!state.ws || state.ws.readyState !== 1 || !WP.actions?.send) return;
    while (state.logBuffer.length > 0) {
      const entry = state.logBuffer.shift();
      WP.actions.send('client_log', entry);
    }
  };

  Object.assign(utils, {
    nowMs,
    getServerNow,
    adjustedPosition,
    scheduleAt,
    startSyncing,
    suppress,
    shouldSend,
    escapeHtml,
    buildAuthHeader,
    validateWsUrl,
    canControlPlayback,
    expectedRoomPosition,
    mirrorRoomState,
    armCommandGuard,
    commandGuardBlocks,
    isEchoOfRoomState,
    getVideo,
    isVideoReady,
    isBuffering,
    isSeeking,
    getPlaybackManager,
    normalizeItemId,
    getCurrentItem,
    getCurrentItemId,
    isOnRoomMedia,
    apiFetch,
    getOwnSession,
    refreshServerNowPlaying,
    clearServerNowPlaying,
    resolveCurrentItemId,
    log,
    flushLogBuffer
  });
})();
