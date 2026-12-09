(() => {
  const WP = (window.WatchParty = window.WatchParty || {});
  const state = WP.state;
  const ui = WP.ui;
  const utils = WP.utils;
  const playback = WP.playback;
  const C = WP.constants;

  let hadVideoElement = false;

  const clearAllIntervals = () => {
    for (const k of Object.keys(state.intervals)) {
      if (state.intervals[k]) {
        clearInterval(state.intervals[k]);
        state.intervals[k] = null;
      }
    }
  };

  const onVideoPlayerExit = () => {
    ui.hidePanel?.();
    const switchingMedia = !!(
      state.joiningItemId ||
      state.mediaSwitchPending ||
      (state.followerLoadingUntil && utils.nowMs() < state.followerLoadingUntil)
    );
    if (state.inRoom && !state.isHost && !switchingMedia) {
      WP.actions?.leaveRoom?.();
    }
    playback?.cleanupVideoListeners?.();
    utils?.clearServerNowPlaying?.();
    state.playCommandItemId = '';
    state.playCommandUntil = 0;
    state.bound = false;
  };

  const createPanel = () => {
    if (document.getElementById(C.PANEL_ID) || !document.body) return;
    const panel = document.createElement('div');
    panel.id = C.PANEL_ID;
    panel.className = 'hide';
    document.body.appendChild(panel);
    ui.stopPlayerCapture(panel);
  };

  const init = () => {
    if (state.initialized) return;
    state.initialized = true;
    console.log('%c WatchParty Loaded ', 'background:#2563eb;color:#fff;padding:2px 6px;border-radius:4px');
    clearAllIntervals();
    ui.injectStyles();
    createPanel();
    ui.setupDismiss();
    ui.observeToolbar();
    WP.actions?.connect?.();

    state.intervals.ui = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const video = utils.getVideo();
      if (hadVideoElement && !video) {
        hadVideoElement = false;
        onVideoPlayerExit();
        return;
      }
      if (video) {
        hadVideoElement = true;
        ui.injectOsdButton();
        playback.bindVideo();
        playback.patchTrackSwitching();
      }
      ui.injectGlobalButton();
    }, C.UI_CHECK_MS);

    state.intervals.sync = setInterval(() => {
      if (state.inRoom && !state.isHost) playback.syncLoop();
      if (state.inRoom) playback.reportOwnStatus();
    }, C.SYNC_LOOP_MS);
  };

  WP.app = { init, onVideoPlayerExit, clearAllIntervals };
})();
