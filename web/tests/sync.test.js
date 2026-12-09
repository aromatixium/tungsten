const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const WP = require('./setup.js');

require('../sync.js');
require('../ws.js');

describe('WatchParty sync engine', () => {
  let video;
  let sent;

  beforeEach(() => {
    sent = [];
    video = {
      currentTime: 10,
      paused: false,
      playbackRate: 1,
      readyState: 4,
      networkState: 1,
      seeking: false,
      play: () => Promise.resolve(),
      pause: () => {},
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    globalThis.document.querySelector = (sel) => (sel === 'video' ? video : null);
    Object.assign(WP.state, {
      inRoom: true,
      roomId: 'r1',
      readyRoomId: 'r1',
      roomMediaId: '',
      isHost: false,
      isBuffering: false,
      isSyncing: false,
      isInitialSync: false,
      isDriftCorrecting: false,
      syncCooldownUntil: 0,
      serverOffsetMs: 0,
      hasTimeSync: true,
      timeSyncSamples: [],
      successfulPings: 0,
      lastSyncServerTs: Date.now(),
      lastSyncPosition: 10,
      lastSyncPlayState: 'playing',
      syncStatus: 'synced',
      ws: { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) }
    });
  });

  it('keeps 1x playback rate inside hysteresis enter threshold', () => {
    video.currentTime = 9.85; // 0.15s behind (< 0.3s enter)
    WP.playback.syncLoop();
    assert.equal(video.playbackRate, 1);
    assert.equal(WP.state.isDriftCorrecting, false);
  });

  it('speeds up using sqrt curve once drift exceeds 0.3s and holds hysteresis until < 0.1s', () => {
    video.currentTime = 9.0; // +1.0s behind
    WP.playback.syncLoop();
    assert.equal(WP.state.isDriftCorrecting, true);
    assert.ok(Math.abs(video.playbackRate - 1.5) < 0.05, `expected ~1.5x, got ${video.playbackRate}`);

    // Now at 0.2s drift (between 0.1s exit and 0.3s enter) -> keeps correcting
    WP.state.lastSyncServerTs = Date.now();
    WP.state.lastSyncPosition = 10;
    video.currentTime = 9.8;
    WP.playback.syncLoop();
    assert.equal(WP.state.isDriftCorrecting, true);
    assert.ok(video.playbackRate > 1);

    // Under 0.1s -> snaps back to 1x
    WP.state.lastSyncServerTs = Date.now();
    WP.state.lastSyncPosition = 10;
    video.currentTime = 9.95;
    WP.playback.syncLoop();
    assert.equal(WP.state.isDriftCorrecting, false);
    assert.equal(video.playbackRate, 1);
  });

  it('hard-seeks when drift reaches >= 2.0s outside cooldown', () => {
    video.currentTime = 5.0;
    WP.playback.syncLoop();
    assert.ok(Math.abs(video.currentTime - 10) < 0.2);
    assert.equal(video.playbackRate, 1);
    assert.equal(WP.state.isDriftCorrecting, false);
  });

  it('updates clock offset using lowest RTT sample + EMA', () => {
    WP.state.hasTimeSync = false;
    const t1 = Date.now() - 20;
    WP._wsHandlers.handlePong({
      type: 'pong',
      payload: { client_ts: t1 },
      server_ts: t1 + 110 // server 100ms ahead (rtt ~20ms -> offset ~100ms)
    });
    assert.equal(WP.state.hasTimeSync, true);
    assert.ok(WP.state.serverOffsetMs > 80 && WP.state.serverOffsetMs < 120);
  });

  it('suppresses host broadcasts during track switching', () => {
    WP.state.isHost = true;
    let origCalled = false;
    window.playbackManager = {
      setAudioStreamIndex: () => { origCalled = true; }
    };
    WP.playback.patchTrackSwitching();
    window.playbackManager.setAudioStreamIndex(2);
    assert.equal(origCalled, true);
    assert.equal(WP.state.isSyncing, true);
    delete window.playbackManager;
  });

  it('detects Jellyfin 12 media IDs via playbackInfo / visible OSD and ignores hidden pages', () => {
    const idHidden = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const idVisible = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const hiddenEl = { dataset: { id: idHidden }, closest: (s) => (s === '.page.hide' ? {} : null), getAttribute: () => idHidden };
    const visibleEl = { dataset: { id: idVisible }, closest: () => null, getAttribute: () => idVisible };
    globalThis.document.querySelectorAll = (sel) => (sel.includes('osd') ? [hiddenEl, visibleEl] : []);
    WP.state.roomMediaId = idVisible;
    assert.equal(WP.utils.getCurrentItemId(), idVisible);
    assert.equal(WP.utils.isOnRoomMedia(), true);

    delete globalThis.document.querySelectorAll;
    globalThis.sessionStorage = {
      getItem: (k) => (k === 'playbackInfo' ? JSON.stringify({ ItemId: idVisible }) : null)
    };
    assert.equal(WP.utils.getCurrentItemId(), idVisible);
    delete globalThis.sessionStorage;
  });

  it('emits set_media for host and auto-starts host media for joining guest', async () => {
    const hostId = 'cccccccccccccccccccccccccccccccc';
    WP.state.isHost = true;
    WP.state.roomMediaId = '';
    WP.state.serverNowPlayingId = hostId;
    video.currentTime = 42.5;
    video.paused = false;
    WP.playback.maybeSendSetMedia();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'set_media');
    assert.equal(sent[0].payload.media_id, hostId);
    assert.equal(sent[0].payload.play_state, 'playing');

    // Now test guest receiving room_state with host media_id
    WP.state.isHost = false;
    WP.state.serverNowPlayingId = '';
    let played = null;
    window.playbackManager = {
      play: (opts) => { played = opts; }
    };
    window.ApiClient = {
      _currentUserId: 'u2',
      getItem: async (_uid, id) => ({ Id: id })
    };
    WP._wsHandlers.handleRoomState({
      type: 'room_state',
      room: 'r2',
      client: 'c2',
      server_ts: Date.now(),
      payload: {
        name: 'Party',
        host_id: 'h1',
        media_id: hostId,
        participant_count: 2,
        started: true,
        state: { position: 42.5, play_state: 'playing' }
      }
    }, null);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(WP.state.roomMediaId, hostId);
    assert.equal(played.items[0].Id, hostId);
    assert.ok(played.startPositionTicks >= 425000000);
    delete window.playbackManager;
    delete window.ApiClient;
  });
});
