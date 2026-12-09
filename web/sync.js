(() => {
  const WP = (window.WatchParty = window.WatchParty || {});
  const playback = (WP.playback = WP.playback || {});
  const state = WP.state;
  const utils = WP.utils;
  const C = WP.constants;

  const TICKS_PER_SECOND = 10_000_000;
  const PLAY_COMMAND_GUARD_MS = 15000;
  const STATUS_REPORT_MIN_MS = 1000;
  const GUEST_PAUSE_TOAST_COOLDOWN_MS = 10000;
  const NOW_PLAYING_REFRESH_DELAY_MS = 1500;
  const MEDIA_SWITCH_PENDING_TIMEOUT_MS = 5000;
  let nowPlayingTimer = null;

  // --- Guest Playback Launching ---------------------------------------------
  const toStartTicks = (pos) => {
    const s = Number(pos);
    return Number.isFinite(s) && s > 0 ? Math.floor(s * TICKS_PER_SECOND) : 0;
  };

  const playViaDetailsPage = (itemId) => {
    const serverId = window.ApiClient?.serverId?.() || window.ApiClient?._serverInfo?.Id || '';
    if (window.Emby?.Page?.show) {
      try {
        window.Emby.Page.show(`/details?id=${itemId}${serverId ? `&serverId=${serverId}` : ''}`);
      } catch (_) {
        window.location.hash = `#/details?id=${itemId}&serverId=${serverId}`;
      }
    } else {
      window.location.hash = `#/details?id=${itemId}&serverId=${serverId}`;
    }
    let attempts = 0;
    const timer = setInterval(() => {
      attempts++;
      const title = document.querySelector('.itemName bdi, .itemName');
      const btn = document.querySelector(
        '.mainDetailButtons .btnPlay, .mainDetailButtons button[data-action="resume"], .mainDetailButtons button[data-action="play"], .detailPagePrimaryContainer .btnPlay, button[data-action="play"]'
      );
      if (btn && (!title || title.textContent.trim())) {
        clearInterval(timer);
        btn.click();
      } else if (attempts >= 50) {
        clearInterval(timer);
      }
    }, 100);
    return true;
  };

  const playViaSessionCommand = async (itemId, startPos = 0) => {
    const now = utils.nowMs();
    if (state.playCommandItemId === itemId && now < state.playCommandUntil) return { ok: true, forbidden: false };
    const session = await utils.getOwnSession().catch(() => null);
    if (!session?.id) return { ok: false, forbidden: false };
    if (session.nowPlayingItemId === itemId) {
      state.serverNowPlayingId = itemId;
      return { ok: true, forbidden: false };
    }
    const params = new URLSearchParams({
      playCommand: 'PlayNow',
      itemIds: itemId,
      startPositionTicks: String(toStartTicks(startPos))
    });
    const res = await utils.apiFetch(`/Sessions/${encodeURIComponent(session.id)}/Playing?${params}`, {
      method: 'POST'
    }).catch(() => null);
    if (!res?.ok) {
      return { ok: false, forbidden: res?.status === 401 || res?.status === 403 };
    }
    state.playCommandItemId = itemId;
    state.playCommandUntil = utils.nowMs() + PLAY_COMMAND_GUARD_MS;
    return { ok: true, forbidden: false };
  };

  const tryPlayMethods = (pm, item, startPositionTicks) => {
    if (typeof pm.play === 'function') {
      try { pm.play({ items: [item], startPositionTicks }); return true; } catch (_) {}
      try { pm.play({ item, startPositionTicks }); return true; } catch (_) {}
      const id = item?.Id || item?.id;
      if (id) {
        try { pm.play({ ids: [id], startPositionTicks }); return true; } catch (_) {}
      }
    }
    if (typeof pm.playItems === 'function') {
      try { pm.playItems([item], startPositionTicks); return true; } catch (_) {}
    }
    return false;
  };

  const ensurePlayback = (itemId, startPos = 0, attempt = 0) => {
    const cleanId = utils.normalizeItemId(itemId);
    if (!cleanId || !window.ApiClient) return;
    if (utils.normalizeItemId(utils.getCurrentItemId()) === cleanId) return;
    if (state.joiningItemId === cleanId) return;

    const retry = () => {
      if (attempt < 5) setTimeout(() => ensurePlayback(cleanId, startPos, attempt + 1), 500);
    };

    const pm = utils.getPlaybackManager();
    if (!pm) {
      state.joiningItemId = cleanId;
      playViaSessionCommand(cleanId, startPos)
        .then((res) => {
          if (res?.ok) {
            setTimeout(() => utils.refreshServerNowPlaying?.(), 1500);
            return;
          }
          if (!res?.forbidden && attempt < 2) retry();
          else if (!playViaDetailsPage(cleanId) && WP.ui?.showToast) {
            WP.ui.showToast('Failed to start playback. Try refreshing the page.');
          }
        })
        .finally(() => {
          state.joiningItemId = '';
        });
      return;
    }

    const userId = window.ApiClient.getCurrentUserId?.() || window.ApiClient._currentUserId;
    if (!userId) {
      retry();
      return;
    }
    state.joiningItemId = cleanId;
    window.ApiClient.getItem(userId, cleanId)
      .then((item) => {
        if (!tryPlayMethods(pm, item, toStartTicks(startPos))) retry();
      })
      .catch(retry)
      .finally(() => {
        state.joiningItemId = '';
      });
  };

  // --- Ready & Drift Correction Loop ----------------------------------------
  const notifyReady = () => {
    if (!state.inRoom || !state.roomId || state.readyRoomId === state.roomId) return;
    if (!utils.isOnRoomMedia()) return;
    if (!WP.actions?.send) return;
    state.readyRoomId = state.roomId;
    WP.actions.send('ready', { room: state.roomId, media_id: utils.getCurrentItemId() });
  };

  const watchReady = () => {
    const video = utils.getVideo();
    if (!video) return;
    if (video.readyState >= 2) {
      notifyReady();
      return;
    }
    const onReady = () => {
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('loadeddata', onReady);
      notifyReady();
    };
    video.addEventListener('canplay', onReady);
    video.addEventListener('loadeddata', onReady);
  };

  const goQuiet = (video) => {
    state.isDriftCorrecting = false;
    if (video.playbackRate !== 1) video.playbackRate = 1;
    if (state.syncStatus !== 'synced') {
      state.syncStatus = 'synced';
      state.currentDrift = 0;
      WP.ui?.updateSyncIndicator?.();
    }
  };

  const checkInitialSync = (abs, drift, expected, video, serverNow) => {
    if (!state.isInitialSync) return false;
    const now = utils.nowMs();
    if (state.initialSyncTargetPos && abs > C.INITIAL_SYNC_DRIFT_THRESHOLD) {
      utils.suppress();
      video.currentTime = expected;
      state.lastSyncServerTs = serverNow;
      state.lastSyncPosition = expected;
      state.initialSyncTargetPos = 0;
      return true;
    }
    if (abs > C.INITIAL_SYNC_MAX_DRIFT) {
      utils.suppress();
      video.currentTime = expected;
      state.lastSyncServerTs = serverNow;
      state.lastSyncPosition = expected;
      state.initialSyncTargetPos = 0;
      return true;
    }
    if (abs < C.INITIAL_SYNC_DRIFT_THRESHOLD || (state.initialSyncUntil && now >= state.initialSyncUntil)) {
      state.isInitialSync = false;
      state.initialSyncUntil = 0;
      state.initialSyncTargetPos = 0;
    }
    return false;
  };

  const applySyncCorrection = (drift, abs, video, expected, serverNow) => {
    if (!state.isDriftCorrecting) {
      if (abs < C.DRIFT_CORRECTION_ENTER_SEC) {
        goQuiet(video);
        return;
      }
      state.isDriftCorrecting = true;
      state.syncStatus = 'syncing';
      WP.ui?.updateSyncIndicator?.();
    } else if (abs < C.DRIFT_CORRECTION_EXIT_SEC) {
      goQuiet(video);
      return;
    }

    state.currentDrift = drift;
    if (abs >= C.DRIFT_SOFT_MAX_SEC) {
      const inCooldown = state.syncCooldownUntil && utils.nowMs() < state.syncCooldownUntil;
      if (!state.isInitialSync && !inCooldown) {
        utils.log('SYNC', { type: 'HARD_SEEK', expected, actual: video.currentTime, drift });
        utils.suppress();
        video.currentTime = expected;
        state.lastSyncServerTs = serverNow;
        state.lastSyncPosition = expected;
        state.isDriftCorrecting = false;
        if (video.playbackRate !== 1) video.playbackRate = 1;
        return;
      }
    }
    const sign = drift > 0 ? 1 : -1;
    const rate = Math.min(Math.max(1 + sign * Math.sqrt(abs) * C.DRIFT_GAIN, C.PLAYBACK_RATE_MIN), C.PLAYBACK_RATE_MAX);
    video.playbackRate = rate;
  };

  const computeOwnStatus = () => {
    const video = state.currentVideoElement || utils.getVideo();
    if (!video) return 'idle';
    if (state.isBuffering) return 'buffering';
    if (state.isHost) return video.paused ? 'paused' : 'playing';
    switch (state.syncStatus) {
      case 'synced':
        return 'synced';
      case 'pending_play':
      case 'wrong_media':
        return 'loading';
      default:
        return 'syncing';
    }
  };

  const reportOwnStatus = () => {
    if (!state.inRoom || !WP.actions?.send) return;
    const status = computeOwnStatus();
    if (status === state.lastReportedStatus) return;
    const now = utils.nowMs();
    if (now - state.lastStatusReportAt < STATUS_REPORT_MIN_MS) return;
    state.lastReportedStatus = status;
    state.lastStatusReportAt = now;
    WP.actions.send('client_status', { status });
  };

  const syncLoop = () => {
    const video = state.currentVideoElement || utils.getVideo();
    if (!video) return;
    if (!state.inRoom || state.isHost) {
      state.isDriftCorrecting = false;
      if (video.playbackRate !== 1) video.playbackRate = 1;
      return;
    }
    if (state.readyRoomId !== state.roomId && video.readyState >= 2 && utils.isOnRoomMedia()) {
      notifyReady();
    }
    if (!utils.isOnRoomMedia()) {
      state.isDriftCorrecting = false;
      if (video.playbackRate !== 1) video.playbackRate = 1;
      if (state.syncStatus !== 'wrong_media') {
        state.syncStatus = 'wrong_media';
        WP.ui?.updateSyncIndicator?.();
      }
      return;
    }
    if (!state.lastSyncServerTs || state.lastSyncPlayState !== 'playing') {
      state.isDriftCorrecting = false;
      if (video.playbackRate !== 1) video.playbackRate = 1;
      return;
    }
    if (state.isBuffering || !utils.isVideoReady()) return;
    if (video.paused) {
      state.isDriftCorrecting = false;
      if (video.playbackRate !== 1) video.playbackRate = 1;
      return;
    }
    const serverNow = utils.getServerNow();
    const elapsed = Math.max(0, serverNow - state.lastSyncServerTs) / 1000;
    const expected = state.lastSyncPosition + elapsed;
    const drift = expected - video.currentTime;
    const abs = Math.abs(drift);
    if (checkInitialSync(abs, drift, expected, video, serverNow)) return;
    applySyncCorrection(drift, abs, video, expected, serverNow);
  };

  // --- Video Event Binding & Track Switch Suppression -----------------------
  const isMediaSwitchPending = () => {
    if (!state.mediaSwitchPending) return false;
    if (state.mediaSwitchPendingUntil && utils.nowMs() > state.mediaSwitchPendingUntil) {
      state.mediaSwitchPending = false;
      return false;
    }
    return true;
  };

  const beginFollowerLoad = (ms) => {
    if (!state.isHost && state.inRoom) {
      state.followerLoadingUntil = utils.nowMs() + ms;
    }
  };

  const settleFollowerLoad = () => {
    if (state.followerLoadingUntil) {
      state.followerLoadingUntil = Math.min(state.followerLoadingUntil, utils.nowMs() + C.SUPPRESS_MS);
    }
  };

  const isFollowerLoading = () => !!state.followerLoadingUntil && utils.nowMs() < state.followerLoadingUntil;

  const sendStateUpdate = (video) => {
    if (!state.isHost || !WP.actions?.send) return;
    if (state.isSyncing || isMediaSwitchPending() || state.startPending) return;
    if (!state.roomMediaId && state.inRoom) {
      maybeSendSetMedia();
    }
    if (utils.isSeeking() || state.isBuffering || !utils.isVideoReady()) return;
    const now = utils.nowMs();
    if (now - state.lastStateSentAt < C.STATE_UPDATE_MS) return;
    state.lastStateSentAt = now;
    if (!video.paused) state.roomStarted = true;
    const playState = video.paused ? 'paused' : 'playing';
    WP.actions.send('state_update', { position: video.currentTime, play_state: playState });
    utils.mirrorRoomState(video.currentTime, playState);
  };

  const sendStart = (video) => {
    state.startQueued = false;
    WP.actions.send('player_event', { action: 'play', position: video.currentTime, play_state: 'playing' });
  };

  const requestStart = (video) => {
    utils.suppress();
    video.pause();
    state.startPending = true;
    WP.ui?.showStartWaiting?.();
    if (isMediaSwitchPending()) state.startQueued = true;
    else sendStart(video);

    if (state.startSafetyTimer) clearTimeout(state.startSafetyTimer);
    state.startSafetyTimer = setTimeout(() => {
      state.startSafetyTimer = null;
      if (!state.startPending) return;
      state.startPending = false;
      state.startQueued = false;
      state.roomStarted = true;
      WP.ui?.hideCountdown?.();
      video.play().catch(() => {});
    }, C.START_SAFETY_MS);
  };

  const sendGuestCommand = (action, video) => {
    if (!['play', 'pause', 'seek'].includes(action)) return;
    if (!state.inRoom || state.startPending || !utils.isOnRoomMedia() || isFollowerLoading()) return;
    if (!state.lastSyncServerTs) return;
    if (action === 'seek' && !utils.isVideoReady()) return;
    if (action === 'pause' && state.isBuffering) return;
    if (action !== 'seek' && utils.isSeeking()) return;
    if (utils.isEchoOfRoomState(action, video)) return;
    if (action === 'seek') {
      const now = utils.nowMs();
      if (now - state.lastSeekSentAt < 250) return;
      state.lastSeekSentAt = now;
      state.lastSentPosition = video.currentTime;
    }
    const playState = video.paused ? 'paused' : 'playing';
    WP.actions.send('player_event', { action, position: video.currentTime, play_state: playState });
    utils.mirrorRoomState(video.currentTime, playState);
    utils.armCommandGuard(video.currentTime, playState);
  };

  const onHostEvent = (action, video) => {
    if (!WP.actions?.send || !utils.shouldSend() || state.isSyncing) return;
    if (!state.isHost) {
      if (utils.canControlPlayback()) sendGuestCommand(action, video);
      return;
    }
    if (action === 'play' && state.inRoom && (state.startPending || !state.roomStarted)) {
      if (state.startPending) {
        utils.suppress();
        video.pause();
        return;
      }
      requestStart(video);
      return;
    }
    if (isMediaSwitchPending()) return;
    if (action === 'seek' && !utils.isVideoReady()) return;
    if (state.democraticMode && state.inRoom && utils.isEchoOfRoomState(action, video)) return;
    if (action === 'pause' && (state.isBuffering || utils.isSeeking())) return;
    if (action === 'play' && utils.isSeeking()) return;
    if (action === 'seek') {
      const now = utils.nowMs();
      if (now - state.lastSeekSentAt < 250) return;
      if (Math.abs(video.currentTime - state.lastSentPosition) < C.SEEK_THRESHOLD) return;
      state.lastSeekSentAt = now;
      state.lastSentPosition = video.currentTime;
    }
    const playState = video.paused ? 'paused' : 'playing';
    WP.actions.send('player_event', { action, position: video.currentTime, play_state: playState });
    if (action === 'play' || action === 'pause' || action === 'seek') {
      WP.actions.send('state_update', { position: video.currentTime, play_state: playState });
      state.lastStateSentAt = utils.nowMs();
      utils.mirrorRoomState(video.currentTime, playState);
    }
  };

  const onGuestPause = () => {
    if (state.isHost || !state.inRoom || state.democraticMode) return;
    if (state.lastSyncPlayState !== 'playing') return;
    const now = utils.nowMs();
    if (now - state.lastGuestPauseToastAt < GUEST_PAUSE_TOAST_COOLDOWN_MS) return;
    state.lastGuestPauseToastAt = now;
    WP.ui?.showToast?.('Only the host controls playback');
  };

  const maybeSendSetMedia = () => {
    state.mediaSwitchPending = false;
    if (!state.isHost || !state.inRoom) return;
    const localOrServer = utils.normalizeItemId(utils.getCurrentItemId()) || utils.normalizeItemId(state.serverNowPlayingId);
    if (!localOrServer) {
      if (utils.refreshServerNowPlaying) {
        Promise.resolve(utils.refreshServerNowPlaying()).then((id) => {
          const resolved = utils.normalizeItemId(id);
          if (!resolved || !state.isHost || !state.inRoom) return;
          if (resolved === utils.normalizeItemId(state.roomMediaId)) return;
          state.roomMediaId = resolved;
          const v = utils.getVideo();
          WP.actions?.send?.('set_media', {
            media_id: resolved,
            position: v ? v.currentTime : 0,
            play_state: v && !v.paused ? 'playing' : 'paused'
          });
        });
      }
      return;
    }
    if (localOrServer === utils.normalizeItemId(state.roomMediaId)) return;
    state.roomMediaId = localOrServer;
    const video = utils.getVideo();
    WP.actions?.send?.('set_media', {
      media_id: localOrServer,
      position: video ? video.currentTime : 0,
      play_state: video && !video.paused ? 'playing' : 'paused'
    });
  };

  const beginMediaResolution = () => {
    if (state.isHost && state.inRoom) {
      state.mediaSwitchPending = true;
      state.mediaSwitchPendingUntil = utils.nowMs() + MEDIA_SWITCH_PENDING_TIMEOUT_MS;
    }
    if (nowPlayingTimer) clearTimeout(nowPlayingTimer);
    nowPlayingTimer = setTimeout(() => {
      nowPlayingTimer = null;
      Promise.resolve(utils.refreshServerNowPlaying()).finally(() => {
        maybeSendSetMedia();
        if (state.startQueued && state.startPending) {
          const v = state.currentVideoElement || utils.getVideo();
          if (v) sendStart(v);
        }
      });
    }, NOW_PLAYING_REFRESH_DELAY_MS);
  };

  const suppressTrackReload = () => {
    if (!state.inRoom || !utils.canControlPlayback()) return;
    utils.startSyncing(C.TRACK_SWITCH_SUPPRESS_MS);
    const v = state.currentVideoElement || utils.getVideo();
    if (!v) return;
    const settle = () => {
      v.removeEventListener('canplay', settle);
      v.removeEventListener('playing', settle);
      utils.startSyncing(C.SUPPRESS_MS);
    };
    v.addEventListener('canplay', settle);
    v.addEventListener('playing', settle);
  };

  const patchTrackSwitching = () => {
    const pm = utils.getPlaybackManager();
    if (!pm || pm.__wpTracksPatched) return;
    pm.__wpTracksPatched = true;
    for (const method of ['setAudioStreamIndex', 'setSubtitleStreamIndex']) {
      if (typeof pm[method] === 'function') {
        const orig = pm[method];
        pm[method] = function (...args) {
          suppressTrackReload();
          return orig.apply(this, args);
        };
      }
    }
  };

  const cleanupVideoListeners = () => {
    if (state.currentVideoElement && state.videoListeners) {
      for (const [ev, fn] of Object.entries(state.videoListeners)) {
        state.currentVideoElement.removeEventListener(ev, fn);
      }
    }
    state.currentVideoElement = null;
    state.videoListeners = null;
  };

  const bindVideo = () => {
    const video = utils.getVideo();
    if (!video) return;
    if (state.bound && state.currentVideoElement === video) {
      if (state.isHost && state.inRoom && !state.roomMediaId && !isMediaSwitchPending()) {
        beginMediaResolution();
      }
      return;
    }
    cleanupVideoListeners();
    state.bound = true;
    state.currentVideoElement = video;
    const listeners = {
      waiting: () => {
        state.isBuffering = true;
        if (state.isHost) WP.actions?.send?.('player_event', { action: 'buffering', position: video.currentTime });
      },
      canplay: () => {
        state.isBuffering = false;
        settleFollowerLoad();
        if (!state.isHost && state.inRoom && state.roomMediaId && !utils.isOnRoomMedia()) {
          utils.refreshServerNowPlaying?.();
        }
      },
      playing: () => {
        const was = state.isBuffering;
        state.isBuffering = false;
        settleFollowerLoad();
        if (was && state.isHost) WP.actions?.send?.('player_event', { action: 'play', position: video.currentTime });
      },
      play: () => onHostEvent('play', video),
      pause: () => {
        onHostEvent('pause', video);
        onGuestPause();
      },
      seeked: () => onHostEvent('seek', video),
      loadstart: () => {
        if (!utils.getPlaybackManager()) suppressTrackReload();
        beginFollowerLoad(C.FOLLOWER_LOAD_MAX_MS);
        beginMediaResolution();
      }
    };
    state.videoListeners = listeners;
    for (const [ev, fn] of Object.entries(listeners)) {
      video.addEventListener(ev, fn);
    }
    beginFollowerLoad(utils.isVideoReady() ? C.SUPPRESS_MS : C.FOLLOWER_LOAD_MAX_MS);
    beginMediaResolution();
    if (state.isHost && state.inRoom && !state.roomStarted && !state.startPending && !video.paused) {
      requestStart(video);
    }
    if (state.intervals.stateUpdate) clearInterval(state.intervals.stateUpdate);
    state.intervals.stateUpdate = setInterval(() => {
      const current = state.currentVideoElement || utils.getVideo();
      if (current && state.isHost && state.inRoom) sendStateUpdate(current);
    }, C.STATE_UPDATE_MS);
  };

  Object.assign(playback, {
    ensurePlayback,
    playViaSessionCommand,
    watchReady,
    syncLoop,
    computeOwnStatus,
    reportOwnStatus,
    bindVideo,
    cleanupVideoListeners,
    patchTrackSwitching,
    beginFollowerLoad,
    beginMediaResolution,
    maybeSendSetMedia
  });
})();
