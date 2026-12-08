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
});
