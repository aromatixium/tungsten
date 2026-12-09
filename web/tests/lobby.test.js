const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const WP = require('./setup.js');

require('../ui.js');
require('../sync.js');
require('../ws.js');
require('../app.js');

function makeElement(id = '') {
  const listeners = {};
  return {
    id,
    value: '',
    innerHTML: '',
    className: '',
    title: '',
    type: '',
    offsetWidth: 0,
    offsetHeight: 0,
    dataset: {},
    children: [],
    parentElement: null,
    style: {},
    listeners,
    onclick: null,
    onchange: null,
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); },
      toggle(c) { this.set.has(c) ? this.set.delete(c) : this.set.add(c); }
    },
    setAttribute(k, v) { this[k] = v; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    appendChild(c) { this.children.push(c); c.parentElement = this; },
    prepend(c) { this.children.unshift(c); c.parentElement = this; },
    insertAdjacentElement(_, c) { this.children.push(c); c.parentElement = this; },
    remove() { this.parentElement = null; },
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    getClientRects() { return this.offsetWidth ? [{}] : []; },
    querySelector: () => null,
    querySelectorAll: () => []
  };
}

describe('WatchParty private lobby, UI branding, and auth/resume', () => {
  let panel;
  let els;
  let toasts;
  let sent;
  let storageMap;

  beforeEach(() => {
    toasts = [];
    sent = [];
    storageMap = new Map();
    globalThis.sessionStorage = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    };

    els = {
      '#wp-btn-close': makeElement(),
      '#wp-tab-join': makeElement(),
      '#wp-tab-create': makeElement(),
      '#wp-error-box': makeElement(),
      '#wp-join-name': makeElement(),
      '#wp-join-password': makeElement(),
      '#wp-btn-join': makeElement(),
      '#wp-create-name': makeElement(),
      '#wp-create-password': makeElement(),
      '#wp-btn-create': makeElement()
    };

    panel = makeElement(WP.constants.PANEL_ID);
    panel.querySelector = (sel) => els[sel] || null;

    globalThis.document = {
      body: makeElement('body'),
      getElementById: (id) => (id === WP.constants.PANEL_ID ? panel : null),
      createElement: () => makeElement(),
      querySelector: () => null
    };

    Object.assign(WP.state, {
      inRoom: false,
      activeTab: 'join',
      roomId: '',
      roomName: '',
      isHost: false,
      autoReconnect: false,
      wsUrl: '',
      ws: { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) }
    });
    globalThis.WebSocket = function MockWs() {
      return { readyState: 0, send() {}, close() {} };
    };
    window.NowPlayingItem = { Id: '0123456789abcdef0123456789abcdef' };
    WP.ui.showToast = (m) => toasts.push(m);
  });

  afterEach(() => {
    delete window.NowPlayingItem;
    delete globalThis.WebSocket;
    WP.state.ws = null;
    WP.state.isConnecting = false;
  });

  it('renders tabbed WatchParty lobby without any public room list', () => {
    WP.ui.render(true);
    assert.match(panel.innerHTML, /WatchParty/);
    assert.match(panel.innerHTML, /id="wp-join-name"/);
    assert.match(panel.innerHTML, /id="wp-join-password"/);
    assert.doesNotMatch(panel.innerHTML, /room-list/);

    // Switch to Create Room tab
    els['#wp-tab-create'].listeners.click[0]();
    assert.equal(WP.state.activeTab, 'create');
    assert.match(panel.innerHTML, /id="wp-create-name"/);
    assert.match(panel.innerHTML, /id="wp-create-password"/);
  });

  it('validates and sends room_name + password on Join WatchParty', () => {
    WP.ui.render(true);
    els['#wp-btn-join'].onclick();
    assert.deepEqual(toasts, ['Please enter a room name']);

    toasts.length = 0;
    els['#wp-join-name'].value = 'Friday Film';
    els['#wp-btn-join'].onclick();
    assert.deepEqual(toasts, ['Please enter the room password']);

    els['#wp-join-password'].value = 's3cret';
    els['#wp-btn-join'].onclick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'join_room');
    assert.equal(sent[0].room, undefined);
    assert.equal(sent[0].payload.room_name, 'Friday Film');
    assert.equal(sent[0].payload.password, 's3cret');
  });

  it('validates and sends name + password on Create WatchParty', async () => {
    WP.state.activeTab = 'create';
    WP.ui.render(true);
    els['#wp-create-name'].value = 'Cozy Room';
    els['#wp-create-password'].value = 'pass123';
    els['#wp-btn-create'].onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'create_room');
    assert.equal(sent[0].payload.name, 'Cozy Room');
    assert.equal(sent[0].payload.password, 'pass123');
    assert.equal(sent[0].payload.media_id, '0123456789abcdef0123456789abcdef');
  });

  it('names OSD and global toolbar buttons WatchParty', () => {
    const osd = makeElement();
    const headerRight = makeElement();
    headerRight.offsetWidth = 120;
    headerRight.offsetHeight = 40;
    globalThis.document.querySelector = (sel) => {
      if (sel === '.videoOsdBottom .buttons') return osd;
      if (sel === '.headerRight') return headerRight;
      return null;
    };

    WP.ui.injectOsdButton();
    WP.ui.injectGlobalButton();

    assert.equal(osd.children[0].title, 'WatchParty');
    assert.equal(osd.children[0]['aria-label'], 'WatchParty');
    assert.equal(headerRight.children[0].title, 'WatchParty');
    assert.equal(headerRight.children[0]['aria-label'], 'WatchParty');
  });

  it('persists wp_client_id and rotating wp_resume_secret in sessionStorage', () => {
    WP._wsHandlers.handleClientHello({
      type: 'client_hello',
      payload: { client_id: 'cid-1', resume_secret: 'sec-1' }
    });
    assert.equal(storageMap.get('wp_client_id'), 'cid-1');
    assert.equal(storageMap.get('wp_resume_secret'), 'sec-1');
  });

  it('surfaces inline error when joining while WebSocket is offline', () => {
    WP.ui.render(true);
    WP.state.ws = { readyState: 3 };
    els['#wp-join-name'].value = 'Friday Film';
    els['#wp-join-password'].value = 's3cret';
    els['#wp-btn-join'].onclick();
    assert.match(WP.state.lastError, /Cannot reach WatchParty server/);
    assert.equal(toasts.length, 1);
  });

  it('does not auto-leave room on player exit while switching to host media', () => {
    Object.assign(WP.state, {
      inRoom: true,
      isHost: false,
      roomId: 'r1',
      joiningItemId: '0123456789abcdef0123456789abcdef'
    });
    WP.app.onVideoPlayerExit();
    assert.equal(sent.length, 0);
    assert.equal(WP.state.inRoom, true);
  });
});
