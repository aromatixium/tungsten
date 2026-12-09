(() => {
  const WP = (window.WatchParty = window.WatchParty || {});
  const actions = (WP.actions = WP.actions || {});
  const h = (WP._wsHandlers = WP._wsHandlers || {});
  const state = WP.state;
  const utils = WP.utils;
  const C = WP.constants;

  const CLIENT_ID_KEY = 'wp_client_id';
  const RESUME_KEY = 'wp_resume_secret';

  const generateUuid = () => {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  };

  const tabStore = () => {
    try { return window.sessionStorage || globalThis.sessionStorage || null; } catch (_) { return null; }
  };

  const getPersistentClientId = () => {
    const store = tabStore();
    let id = store?.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = state.sessionClientId || generateUuid();
      try { store?.setItem(CLIENT_ID_KEY, id); } catch (_) {}
    }
    state.sessionClientId = id;
    return id;
  };

  const getResumeSecret = () => {
    try { return tabStore()?.getItem(RESUME_KEY) || state.sessionResumeSecret || ''; } catch (_) { return state.sessionResumeSecret || ''; }
  };

  const rememberSession = (clientId, resumeSecret) => {
    if (!clientId) return;
    state.sessionClientId = clientId;
    state.sessionResumeSecret = resumeSecret || '';
    try {
      const store = tabStore();
      if (!store) return;
      store.setItem(CLIENT_ID_KEY, clientId);
      if (resumeSecret) store.setItem(RESUME_KEY, resumeSecret);
      else store.removeItem(RESUME_KEY);
    } catch (_) {}
  };

  // --- Outbound Actions -----------------------------------------------------
  const send = (type, payload = {}, roomOverride = null) => {
    if (!state.ws || state.ws.readyState !== 1) return;
    const room = roomOverride !== null ? roomOverride : state.roomId;
    const msg = { type, ...(room ? { room } : {}), payload, ts: utils.nowMs() };
    if (state.clientId) msg.client = state.clientId;
    state.ws.send(JSON.stringify(msg));
  };

  const reportOfflineError = () => {
    const targetUrl = state.wsUrl || C.DEFAULT_WS_URL;
    const msg = `Cannot reach WatchParty server (${targetUrl}). Check Session Server URL, port 3000, and ALLOWED_ORIGINS.`;
    WP.ui?.showInlineError?.(msg);
    WP.ui?.showToast?.(msg);
    connect();
  };

  const createRoom = async (roomName = '', password = '') => {
    if (!state.ws || state.ws.readyState !== 1) {
      reportOfflineError();
      return;
    }
    const mediaId = await utils.resolveCurrentItemId().catch(() => utils.getCurrentItemId());
    if (!state.ws || state.ws.readyState !== 1) {
      reportOfflineError();
      return;
    }
    const v = utils.getVideo();
    const userName = state.userName || window.ApiClient?._currentUser?.Name || 'Anonymous';
    const payload = {
      start_pos: v ? v.currentTime : 0,
      media_id: mediaId,
      user_name: userName,
      started: !!(v && !v.paused)
    };
    if (typeof roomName === 'string' && roomName.trim()) payload.name = roomName.trim();
    if (password) payload.password = password;
    send('create_room', payload, '');
  };

  const joinRoom = (roomName = '', password = '') => {
    if (!state.ws || state.ws.readyState !== 1) {
      reportOfflineError();
      return;
    }
    state.roomId = '';
    const userName = state.userName || window.ApiClient?._currentUser?.Name || 'Anonymous';
    const payload = { user_name: userName };
    if (typeof roomName === 'string' && roomName.trim()) payload.room_name = roomName.trim();
    if (password) payload.password = password;
    send('join_room', payload, '');
  };

  const resetRoomState = () => {
    state.inRoom = false;
    state.isHost = false;
    state.roomId = '';
    state.roomName = '';
    state.roomMediaId = '';
    state.mediaSwitchPending = false;
    state.mediaSwitchPendingUntil = 0;
    state.readyRoomId = '';
    state.participants = [];
    state.participantCount = 0;
    state.lastReportedStatus = '';
    state.startPending = false;
    state.startQueued = false;
    state.roomStarted = true;
    state.democraticMode = false;
    state.commandGuardUntil = 0;
    state.followerLoadingUntil = 0;
    state.isInitialSync = false;
    state.initialSyncUntil = 0;
    state.initialSyncTargetPos = 0;
    state.syncCooldownUntil = 0;
    state.syncStatus = 'synced';
    state.pendingPlayUntil = 0;
    state.currentDrift = 0;
    state.chatMessages = [];
    state.unreadChat = 0;
    if (state.startSafetyTimer) { clearTimeout(state.startSafetyTimer); state.startSafetyTimer = null; }
    if (state.pendingActionTimer) { clearTimeout(state.pendingActionTimer); state.pendingActionTimer = null; }
    WP.ui?.hideCountdown?.();
  };

  const leaveRoom = () => {
    send('leave_room');
    resetRoomState();
    WP.ui?.render?.(true);
  };

  const setDemocratic = (enabled) => send('set_democratic', { enabled: !!enabled });

  const sendChat = (text) => {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean || !state.inRoom) return false;
    send('chat_message', { text: clean.slice(0, 500) });
    return true;
  };

  // --- Token Auth -----------------------------------------------------------
  const fetchAuthToken = async () => {
    if (!window.ApiClient || typeof window.fetch !== 'function') return null;
    try {
      const apiUrl = window.ApiClient.getUrl('WatchParty/Token');
      const token = window.ApiClient.accessToken?.() || window.ApiClient._serverInfo?.AccessToken;
      if (!token) return null;
      const res = await window.fetch(apiUrl, {
        headers: { Authorization: utils.buildAuthHeader(window.ApiClient, token), 'X-Emby-Token': token }
      });
      if (!res.ok) return null;
      const data = await res.json();
      state.authEnabled = !!data.auth_enabled;
      state.userId = data.user_id || '';
      state.userName = data.user_name || '';
      state.wsUrl = data.session_server_url || '';
      state.hideNativeSyncButton = !!data.hide_native_sync_button;
      state.allowDemocraticMode = !!data.allow_democratic_mode;
      WP.ui?.applyNativeSyncButtonVisibility?.();
      if (data.auth_enabled && data.token) {
        state.authToken = data.token;
        state.tokenExpiresAt = utils.nowMs() + (data.expires_in || 3600) * 1000;
        if (state.tokenRefreshTimer) clearTimeout(state.tokenRefreshTimer);
        state.tokenRefreshTimer = setTimeout(fetchAuthToken, Math.max(60000, ((data.expires_in || 3600) - 300) * 1000));
        return data.token;
      }
      state.authToken = null;
      return null;
    } catch (_) {
      return null;
    }
  };

  // --- Inbound Handlers -----------------------------------------------------
  h.handleClientHello = (msg) => {
    const p = msg.payload || {};
    if (p.client_id) {
      state.clientId = p.client_id;
      rememberSession(p.client_id, p.resume_secret);
      if ('room_id' in p && !p.room_id && state.inRoom) {
        resetRoomState();
        WP.ui?.showToast?.('You are no longer in the WatchParty');
      }
      WP.ui?.render?.();
    }
  };

  h.handlePong = (msg) => {
    const clientTs = msg.payload?.client_ts;
    const serverTs = msg.server_ts;
    if (typeof clientTs !== 'number' || typeof serverTs !== 'number') return;
    const t3 = utils.nowMs();
    const rtt = Math.max(0, t3 - clientTs);
    const offset = serverTs + rtt / 2 - t3;
    state.timeSyncSamples.push({ rtt, offset });
    if (state.timeSyncSamples.length > C.TIME_SYNC_MAX_SAMPLES) state.timeSyncSamples.shift();
    const best = state.timeSyncSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    const prevOffset = state.serverOffsetMs;
    state.serverOffsetMs = state.hasTimeSync
      ? (1 - C.TIME_SYNC_EMA_ALPHA) * state.serverOffsetMs + C.TIME_SYNC_EMA_ALPHA * best.offset
      : best.offset;
    state.hasTimeSync = true;
    state.successfulPings++;
    if (Math.abs(state.serverOffsetMs - prevOffset) > 50 && state.successfulPings >= C.PING_STABLE_AFTER) {
      state.successfulPings = 0;
      schedulePing();
    } else if (state.successfulPings === C.PING_STABLE_AFTER) {
      schedulePing();
    }
    WP.ui?.updateLatency?.(rtt);
  };

  h.handleRoomState = (msg, video) => {
    const adminMoved = !!msg.payload?.admin_moved;
    WP.ui?.showInlineError?.('');
    if (state.inRoom && state.roomId && state.roomId !== msg.room) resetRoomState();
    state.inRoom = true;
    state.roomId = msg.room;
    state.roomName = msg.payload.name;
    state.participantCount = msg.payload.participant_count;
    if (!state.clientId && msg.client) state.clientId = msg.client;
    state.isHost = msg.payload.host_id === state.clientId;
    state.roomMediaId = msg.payload.media_id || '';
    state.lastReportedStatus = '';
    state.roomStarted = msg.payload.started !== false;
    state.democraticMode = msg.payload.democratic === true;
    if (state.isHost && !state.roomStarted && video && !video.paused) state.roomStarted = true;
    if (Array.isArray(msg.payload.chat_history)) {
      state.chatMessages = msg.payload.chat_history.slice(-50);
    }
    if (!state.hasTimeSync && typeof msg.server_ts === 'number') {
      state.serverOffsetMs = msg.server_ts - utils.nowMs();
      state.hasTimeSync = true;
    }
    if (msg.payload?.state) {
      state.lastSyncServerTs = msg.server_ts || utils.getServerNow();
      state.lastSyncPosition = typeof msg.payload.state.position === 'number' ? msg.payload.state.position : 0;
      state.lastSyncPlayState = msg.payload.state.play_state || 'paused';
    }
    WP.ui?.render?.(true);
    if (adminMoved) WP.ui?.showToast?.(`An admin added you to "${msg.payload.name}"`);

    if (video && !state.isHost && msg.payload?.state) {
      const targetPos = utils.adjustedPosition(msg.payload.state.position || 0, msg.server_ts);
      const hostPlaying = msg.payload.state.play_state === 'playing';
      utils.startSyncing();
      if (hostPlaying) {
        const now = utils.nowMs();
        state.isInitialSync = true;
        state.initialSyncUntil = now + C.INITIAL_SYNC_MAX_MS;
        state.syncCooldownUntil = now + C.INITIAL_SYNC_COOLDOWN_MS;
        state.initialSyncTargetPos = targetPos;
      }
      if (Math.abs(video.currentTime - targetPos) > C.SEEK_THRESHOLD) video.currentTime = targetPos;
      if (hostPlaying) video.play().catch(() => {});
      else video.pause();
    }

    if (state.isHost && !msg.payload?.media_id && (video || utils.getVideo())) {
      WP.playback?.beginMediaResolution?.();
    }

    if (!state.isHost && msg.payload?.media_id) {
      const pos = msg.payload.state ? utils.adjustedPosition(msg.payload.state.position || 0, msg.server_ts) : 0;
      WP.playback?.beginFollowerLoad?.(C.FOLLOWER_LOAD_MAX_MS);
      WP.playback?.ensurePlayback?.(msg.payload.media_id, pos);
      WP.playback?.watchReady?.();
    }
  };

  h.handleParticipants = (msg) => {
    if (!Array.isArray(msg.payload?.participants)) return;
    state.participants = msg.payload.participants;
    state.participantCount = state.participants.length;
    if (state.inRoom) WP.ui?.renderParticipants?.();
  };

  h.handleParticipantsUpdate = (msg) => {
    state.participantCount = msg.payload?.participant_count ?? state.participantCount;
    if (state.inRoom) WP.ui?.showToast?.('A participant joined the room');
  };

  h.handleClientLeft = (msg) => {
    state.participantCount = msg.payload?.participant_count ?? state.participantCount;
    if (state.inRoom) WP.ui?.showToast?.('A participant left the room');
  };

  h.handleRoomClosed = (msg) => {
    resetRoomState();
    WP.ui?.showToast?.(msg.payload?.reason || 'The room was closed');
    WP.ui?.render?.(true);
  };

  h.handleHostChanged = (msg) => {
    if (!msg.payload) return;
    const wasHost = state.isHost;
    state.isHost = msg.payload.host_id === state.clientId;
    if (state.isHost && !wasHost) WP.ui?.showToast?.('You are now the host');
    else if (!state.isHost) WP.ui?.showToast?.(`${msg.payload.host_name || 'Someone'} is now the host`);
    WP.ui?.render?.(true);
  };

  h.handleDemocraticChanged = (msg) => {
    const enabled = msg.payload?.enabled === true;
    const changed = enabled !== state.democraticMode;
    state.democraticMode = enabled;
    if (!enabled) state.commandGuardUntil = 0;
    if (changed) {
      const by = (msg.payload?.by || '').trim();
      const what = enabled ? 'everyone can control playback' : 'only the host controls playback';
      WP.ui?.showToast?.(by ? `${by} set: ${what}` : `Democratic mode ${enabled ? 'on' : 'off'}: ${what}`);
    }
    WP.ui?.render?.(true);
  };

  h.handleMediaChanged = (msg) => {
    if (state.isHost) return;
    const mediaId = msg.payload?.media_id;
    if (!mediaId) return;
    state.roomMediaId = mediaId;
    state.readyRoomId = '';
    state.syncStatus = 'unknown';
    state.lastSyncServerTs = msg.server_ts || utils.getServerNow();
    state.lastSyncPosition = typeof msg.payload?.position === 'number' ? msg.payload.position : 0;
    state.lastSyncPlayState = msg.payload?.play_state || 'paused';
    state.isInitialSync = false;
    state.initialSyncUntil = 0;
    state.initialSyncTargetPos = 0;
    state.syncCooldownUntil = 0;
    state.isDriftCorrecting = false;
    state.pendingPlayUntil = 0;
    state.commandGuardUntil = 0;
    if (state.pendingActionTimer) { clearTimeout(state.pendingActionTimer); state.pendingActionTimer = null; }
    WP.ui?.updateSyncIndicator?.();
    WP.ui?.render?.(true);
    WP.ui?.showToast?.('Host switched media');
    const pos = typeof msg.payload?.position === 'number' ? utils.adjustedPosition(msg.payload.position, msg.server_ts) : 0;
    WP.playback?.beginFollowerLoad?.(C.FOLLOWER_LOAD_MAX_MS);
    WP.playback?.ensurePlayback?.(mediaId, pos);
    WP.playback?.watchReady?.();
  };

  h.handleStartPending = () => {
    state.roomStarted = false;
    WP.ui?.showStartWaiting?.();
  };

  h.handlePlayerEvent = (msg, video) => {
    const p = msg.payload || {};
    const action = p.action;
    if (state.isHost) {
      if (state.startPending && action === 'play') {
        const target = p.target_server_ts || msg.server_ts;
        if (state.startSafetyTimer) { clearTimeout(state.startSafetyTimer); state.startSafetyTimer = null; }
        if (p.countdown) WP.ui?.showCountdown?.(target);
        utils.scheduleAt(target, () => {
          state.startPending = false;
          state.roomStarted = true;
          WP.ui?.hideCountdown?.();
          if (!video) return;
          utils.suppress();
          if (typeof p.position === 'number' && Math.abs(video.currentTime - p.position) > C.SEEK_THRESHOLD) {
            video.currentTime = p.position;
          }
          video.play().catch(() => {});
        });
        return;
      }
      if (!state.democraticMode || !['play', 'pause', 'seek'].includes(action)) return;
      if (p.by && p.by === state.clientId) return;
      if (state.mediaSwitchPending || (action === 'play' && video && !video.paused)) return;
    }
    if (!video || !utils.isOnRoomMedia()) return;

    utils.startSyncing();
    if (typeof p.position === 'number') {
      const targetPos = action === 'seek' || action === 'buffering' ? p.position : utils.adjustedPosition(p.position, msg.server_ts);
      if (Math.abs(targetPos - video.currentTime) > C.SEEK_THRESHOLD) {
        video.pause();
        video.currentTime = targetPos;
        state.lastSyncServerTs = utils.getServerNow();
        state.lastSyncPosition = targetPos;
      }
    }

    const quiet = !!(state.isHost || (p.by && p.by === state.clientId));
    const actor = (p.by_name || '').trim() || 'Host';
    if (action === 'play') {
      state.roomStarted = true;
      if (p.countdown) WP.ui?.showCountdown?.(p.target_server_ts || msg.server_ts);
      state.lastSyncPlayState = 'playing';
      state.lastSyncServerTs = msg.server_ts;
      state.lastSyncPosition = p.position;
      state.syncCooldownUntil = utils.nowMs() + 2000;
      const target = p.target_server_ts || msg.server_ts;
      if (target && target > utils.getServerNow()) {
        state.syncStatus = 'pending_play';
        state.pendingPlayUntil = target;
        WP.ui?.updateSyncIndicator?.();
        utils.scheduleAt(target, () => {
          state.syncStatus = 'syncing';
          state.pendingPlayUntil = 0;
          WP.ui?.updateSyncIndicator?.();
          utils.startSyncing();
          video.play().catch(() => {});
        });
      } else {
        state.syncStatus = 'syncing';
        WP.ui?.updateSyncIndicator?.();
        video.play().catch(() => {});
      }
      if (!quiet) WP.ui?.showToast?.(`${actor} resumed playback`);
    } else if (action === 'pause' || action === 'buffering') {
      if (action === 'pause') WP.ui?.hideCountdown?.();
      state.lastSyncPlayState = 'paused';
      state.syncCooldownUntil = 0;
      state.isInitialSync = false;
      state.initialSyncUntil = 0;
      state.initialSyncTargetPos = 0;
      state.syncStatus = action === 'pause' ? 'synced' : 'syncing';
      state.pendingPlayUntil = 0;
      if (state.pendingActionTimer) { clearTimeout(state.pendingActionTimer); state.pendingActionTimer = null; }
      WP.ui?.updateSyncIndicator?.();
      video.pause();
      if (action === 'pause' && !quiet) WP.ui?.showToast?.(`${actor} paused playback`);
    } else if (action === 'seek') {
      const hostPlayState = p.play_state || 'paused';
      state.lastSyncPlayState = hostPlayState;
      if (hostPlayState === 'playing') {
        video.currentTime = p.position + C.SYNC_LEAD_MS / 1000;
        state.lastSyncServerTs = utils.getServerNow();
        state.lastSyncPosition = p.position;
        state.syncCooldownUntil = utils.nowMs() + 2000;
        video.play().catch(() => {});
      }
    }

    if (state.democraticMode && ['play', 'pause', 'seek'].includes(action)) {
      utils.armCommandGuard(
        typeof p.position === 'number' ? p.position : video.currentTime,
        action === 'pause' ? 'paused' : action === 'play' ? 'playing' : p.play_state || state.lastSyncPlayState
      );
    }
  };

  h.handleStateUpdate = (msg, video) => {
    if (state.isHost || !video || !utils.isOnRoomMedia()) return;
    if (utils.commandGuardBlocks(msg)) return;
    const p = msg.payload || {};
    state.lastSyncPlayState = p.play_state || state.lastSyncPlayState;
    if (p.play_state === 'playing' && video.paused) {
      utils.startSyncing();
      video.play().catch(() => {});
      state.lastSyncServerTs = utils.getServerNow();
      state.lastSyncPosition = video.currentTime;
      state.syncCooldownUntil = utils.nowMs() + 2000;
      return;
    }
    if (p.play_state === 'paused' && !video.paused) {
      utils.startSyncing();
      state.syncCooldownUntil = 0;
      state.isInitialSync = false;
      state.initialSyncUntil = 0;
      state.initialSyncTargetPos = 0;
      video.pause();
    }
    if (state.isBuffering || !utils.isVideoReady()) return;
    if (state.syncCooldownUntil && utils.nowMs() < state.syncCooldownUntil) return;
    state.lastSyncServerTs = msg.server_ts || utils.getServerNow();
    if (typeof p.position === 'number') state.lastSyncPosition = p.position;
  };

  h.handleChatMessage = (msg) => {
    const p = msg.payload || {};
    const entry = {
      client_id: msg.client || '',
      username: p.username || 'Someone',
      text: p.text || '',
      server_ts: msg.server_ts || utils.nowMs()
    };
    state.chatMessages.push(entry);
    if (state.chatMessages.length > 50) state.chatMessages.shift();
    WP.ui?.appendChatMessage?.(entry);
  };

  h.handleError = (msg) => {
    const message = msg.payload?.message || 'Unknown error';
    WP.ui?.showInlineError?.(message);
    WP.ui?.showToast?.(message);
    if (msg.payload?.reason === 'room_not_found' && !state.inRoom) state.roomId = '';
  };

  const sendAuthMessage = (token) => {
    if (!state.ws || state.ws.readyState !== 1) return;
    const authPayload = {};
    if (token) authPayload.token = token;
    if (state.userName) authPayload.user_name = state.userName;
    if (state.userId) authPayload.user_id = state.userId;
    if (Object.keys(authPayload).length > 0) {
      authPayload.capabilities = C.CLIENT_CAPABILITIES.slice();
      state.ws.send(JSON.stringify({ type: 'auth', payload: authPayload, ts: utils.nowMs() }));
    }
  };

  const syncAuthIfNeeded = async () => {
    if (state.userId) return;
    const prevUrl = state.wsUrl;
    const token = await fetchAuthToken();
    if (state.wsUrl && state.wsUrl !== prevUrl && state.ws) {
      try { state.ws.close(); } catch (_) {}
      connect();
      return;
    }
    if ((token || state.userId) && state.ws && state.ws.readyState === 1) {
      sendAuthMessage(token || state.authToken);
    }
  };

  // --- Connection Lifecycle -------------------------------------------------
  const schedulePing = () => {
    if (state.intervals.ping) clearInterval(state.intervals.ping);
    const interval = state.successfulPings >= C.PING_STABLE_AFTER ? C.PING_STABLE_MS : C.PING_INIT_MS;
    state.intervals.ping = setInterval(() => {
      if (state.ws && state.ws.readyState === 1) send('ping', { client_ts: utils.nowMs() });
    }, interval);
  };

  const connect = async () => {
    if (state.isConnecting || (state.ws && state.ws.readyState === 1)) return;
    state.isConnecting = true;
    const token = state.authToken || (await fetchAuthToken());
    const baseWs = state.wsUrl || C.DEFAULT_WS_URL;
    const sep = baseWs.includes('?') ? '&' : '?';
    let url = `${baseWs}${sep}client_id=${encodeURIComponent(getPersistentClientId())}`;
    const resume = getResumeSecret();
    if (resume) url += `&resume=${encodeURIComponent(resume)}`;

    try {
      state.ws = new WebSocket(url);
    } catch (_) {
      state.isConnecting = false;
      return;
    }

    state.ws.onopen = () => {
      state.isConnecting = false;
      state.reconnectAttempts = 0;
      WP.ui?.showInlineError?.('');
      utils.flushLogBuffer();
      sendAuthMessage(token);
      send('ping', { client_ts: utils.nowMs() });
      schedulePing();
      WP.ui?.updateStatusIndicator?.();
    };

    state.ws.onerror = () => {
      state.isConnecting = false;
    };

    state.ws.onclose = () => {
      state.isConnecting = false;
      state.successfulPings = 0;
      state.timeSyncSamples = [];
      WP.ui?.updateStatusIndicator?.();
      if (state.autoReconnect) {
        const delay = Math.min(C.RECONNECT_BASE_MS * Math.pow(2, state.reconnectAttempts), C.RECONNECT_MAX_MS);
        state.reconnectAttempts++;
        setTimeout(connect, delay);
      }
    };

    state.ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (state.inRoom && msg.room && msg.room !== state.roomId && msg.type !== 'room_state') return;
        const video = utils.getVideo();
        switch (msg.type) {
          case 'client_hello': h.handleClientHello(msg); break;
          case 'room_state': h.handleRoomState(msg, video); break;
          case 'participants': h.handleParticipants(msg); break;
          case 'participants_update': h.handleParticipantsUpdate(msg); break;
          case 'client_left': h.handleClientLeft(msg); break;
          case 'room_closed': h.handleRoomClosed(msg); break;
          case 'host_changed': h.handleHostChanged(msg); break;
          case 'democratic_changed': h.handleDemocraticChanged(msg); break;
          case 'media_changed': h.handleMediaChanged(msg, video); break;
          case 'player_event': h.handlePlayerEvent(msg, video); break;
          case 'start_pending': h.handleStartPending(msg); break;
          case 'state_update': h.handleStateUpdate(msg, video); break;
          case 'pong': h.handlePong(msg); break;
          case 'chat_message': h.handleChatMessage(msg); break;
          case 'error': h.handleError(msg); break;
        }
      } catch (_) {}
    };
  };

  Object.assign(actions, {
    send,
    createRoom,
    joinRoom,
    leaveRoom,
    resetRoomState,
    setDemocratic,
    sendChat,
    fetchAuthToken,
    syncAuthIfNeeded,
    connect,
    rememberSession
  });
})();
