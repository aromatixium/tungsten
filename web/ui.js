(() => {
  const WP = (window.WatchParty = window.WatchParty || {});
  const ui = (WP.ui = WP.ui || {});
  const state = WP.state;
  const utils = WP.utils;
  const { PANEL_ID, OSD_BTN_ID, GLOBAL_BTN_ID, STYLE_ID, SYNC_HIDE_STYLE_ID, DEFAULT_WS_URL } = WP.constants;

  // --- Dark Glassmorphic WatchParty UI Styles -------------------------------
  const CSS = `
    #${PANEL_ID} {
      position: fixed; bottom: 88px; right: 22px; width: 332px; max-height: 500px;
      padding: 18px; border-radius: 18px; z-index: 20000;
      background: linear-gradient(155deg, rgba(20, 24, 34, 0.92), rgba(11, 13, 20, 0.96));
      backdrop-filter: blur(24px) saturate(150%); -webkit-backdrop-filter: blur(24px) saturate(150%);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.72), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex; flex-direction: column; box-sizing: border-box;
    }
    #${PANEL_ID}.hide { display: none; }
    .wp-header {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding-bottom: 12px; margin-bottom: 14px; border-bottom: 1px solid rgba(255, 255, 255, 0.09);
    }
    .wp-brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 15px; letter-spacing: -0.01em; min-width: 0; }
    .wp-brand-badge {
      width: 26px; height: 26px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #3b82f6, #06b6d4); color: #fff; flex-shrink: 0;
      box-shadow: 0 4px 12px rgba(59, 130, 246, 0.35);
    }
    .wp-brand-badge .material-icons { font-size: 16px; }
    .wp-room-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .wp-header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .wp-status-pill {
      font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 999px;
      background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.08);
    }
    .wp-status-pill.online { color: #6ee7b7; border-color: rgba(110,231,183,0.28); }
    .wp-status-pill.offline { color: #fca5a5; border-color: rgba(252,165,165,0.28); }
    .wp-close-btn {
      width: 28px; height: 28px; border-radius: 50%; border: none; background: rgba(255,255,255,0.06);
      color: #cbd5e1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; padding: 0;
    }
    .wp-close-btn:hover { background: rgba(255,255,255,0.14); color: #fff; }
    .wp-close-btn .material-icons { font-size: 18px; }

    /* Tabbed Join / Create Switcher */
    .wp-tabs {
      display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 4px;
      border-radius: 11px; background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08); margin-bottom: 14px;
    }
    .wp-tab {
      border: none; border-radius: 8px; padding: 8px 10px; font-size: 12.5px; font-weight: 600;
      color: #94a3b8; background: transparent; cursor: pointer; transition: all 0.15s ease;
    }
    .wp-tab.active {
      background: rgba(59, 130, 246, 0.24); color: #fff;
      box-shadow: inset 0 0 0 1px rgba(96, 165, 250, 0.4);
    }
    .wp-form { display: flex; flex-direction: column; gap: 10px; }
    .wp-field-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; margin-bottom: 4px; display: block; }
    .wp-input {
      width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px;
      border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(6, 8, 14, 0.72);
      color: #f8fafc; font-size: 13.5px; outline: none; transition: border-color 0.15s;
    }
    .wp-input:focus { border-color: #3b82f6; }
    .wp-btn {
      width: 100%; padding: 10px 14px; border: none; border-radius: 10px; font-weight: 600; font-size: 13.5px;
      cursor: pointer; color: #fff; background: linear-gradient(135deg, #2563eb, #0284c7);
      box-shadow: 0 6px 18px rgba(37, 99, 235, 0.3); transition: opacity 0.15s;
    }
    .wp-btn.create { background: linear-gradient(135deg, #059669, #10b981); box-shadow: 0 6px 18px rgba(16, 185, 129, 0.25); }
    .wp-btn.danger { width: auto; padding: 6px 11px; font-size: 12px; background: rgba(239, 68, 68, 0.85); box-shadow: none; }
    .wp-btn:hover { opacity: 0.92; }
    .wp-hint { font-size: 11.5px; color: #94a3b8; line-height: 1.4; margin: 2px 0 0; }
    .wp-error {
      font-size: 12px; line-height: 1.4; color: #fecaca; padding: 8px 10px; border-radius: 9px;
      background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(248, 113, 113, 0.35);
    }
    .wp-error.hide { display: none; }
    .wp-footer { margin-top: 14px; padding-top: 10px; border-top: 1px solid rgba(255,255,255,0.07); font-size: 10.5px; color: #64748b; display: flex; justify-content: space-between; }

    /* Room View */
    .wp-section { margin-bottom: 12px; }
    .wp-sync-status {
      display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: 9px;
      background: rgba(255,255,255,0.05); font-size: 12px; margin-bottom: 10px;
    }
    .wp-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .wp-dot.synced { background: #34d399; }
    .wp-dot.syncing { background: #fbbf24; animation: wp-pulse 1s infinite; }
    .wp-dot.pending { background: #fb923c; animation: wp-pulse 0.6s infinite; }
    .wp-dot.unknown { background: #94a3b8; }
    .wp-spinner { width: 12px; height: 12px; border: 2px solid rgba(255,255,255,0.2); border-top-color: #fb923c; border-radius: 50%; animation: wp-spin 0.8s linear infinite; }
    .wp-participants { max-height: 105px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
    .wp-participant { display: flex; align-items: center; gap: 7px; font-size: 12.5px; padding: 2px 0; }
    .wp-participant-status { margin-left: auto; font-size: 11px; color: #94a3b8; }
    .wp-host-star { font-size: 14px; color: #fbbf24; }
    .wp-checkbox-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #cbd5e1; margin-top: 8px; cursor: pointer; }
    .wp-democratic-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: #6ee7b7; margin-top: 6px; }

    /* Chat */
    .wp-chat { display: flex; flex-direction: column; height: 165px; border-top: 1px solid rgba(255,255,255,0.09); padding-top: 10px; }
    .wp-chat-messages { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; padding-right: 4px; }
    .wp-chat-msg { line-height: 1.35; word-break: break-word; }
    .wp-chat-user { font-weight: 700; color: #60a5fa; margin-right: 6px; }
    .wp-chat-msg.own .wp-chat-user { color: #34d399; }
    .wp-chat-input-row { display: flex; gap: 6px; margin-top: 8px; }
    .wp-chat-input-row input { flex: 1; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.12); background: rgba(6,8,14,0.75); color: #fff; font-size: 12.5px; outline: none; }
    .wp-chat-input-row button { padding: 8px 12px; border: none; border-radius: 8px; background: #2563eb; color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }

    /* Toasts & Countdown */
    .wp-toast-system {
      position: fixed; top: 24px; left: 50%; transform: translateX(-50%); z-index: 30000;
      background: rgba(15, 19, 28, 0.94); backdrop-filter: blur(16px); color: #f8fafc;
      padding: 10px 18px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.14);
      box-shadow: 0 12px 32px rgba(0,0,0,0.6); font-size: 13px; font-weight: 500; cursor: pointer;
    }
    .wp-toast-container { position: fixed; top: 72px; right: 22px; z-index: 30000; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
    .wp-toast-chat {
      background: rgba(15, 19, 28, 0.92); backdrop-filter: blur(14px); color: #f1f5f9;
      padding: 9px 13px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.12);
      font-size: 12.5px; max-width: 290px; pointer-events: auto;
    }
    #wp-countdown {
      position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 30001;
      padding: 22px 32px; border-radius: 20px; text-align: center; pointer-events: none;
      background: rgba(12, 16, 24, 0.88); backdrop-filter: blur(20px);
      border: 1px solid rgba(255,255,255,0.14); color: #fff;
    }
    .wp-countdown-num { font-size: 68px; font-weight: 800; line-height: 1; }
    .wp-countdown-lbl { font-size: 13px; color: #cbd5e1; margin-top: 6px; }
    .wp-global-btn .material-icons { display: inline-block; width: 24px; height: 24px; font-size: 24px; line-height: 24px; text-align: center; }
    .wp-global-btn-standalone {
      width: 48px; height: 48px; padding: 0; display: inline-flex; align-items: center; justify-content: center;
      background: transparent; border: 0; border-radius: 50%; color: inherit; cursor: pointer;
    }
    @keyframes wp-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    @keyframes wp-spin { to { transform: rotate(360deg); } }
  `;

  const injectStyles = () => {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  };

  const applyNativeSyncButtonVisibility = () => {
    const existing = document.getElementById(SYNC_HIDE_STYLE_ID);
    if (state.hideNativeSyncButton) {
      if (existing) return;
      const style = document.createElement('style');
      style.id = SYNC_HIDE_STYLE_ID;
      style.textContent = '.headerSyncButton, .syncButton, [aria-controls="app-sync-play-menu"] { display: none !important; }';
      document.head.appendChild(style);
    } else if (existing) {
      existing.remove();
    }
  };

  const stopPlayerCapture = (el) => {
    if (!el || typeof el.addEventListener !== 'function') return;
    const stop = (e) => e.stopPropagation();
    for (const ev of ['keydown', 'keyup', 'keypress', 'click', 'mousedown']) {
      el.addEventListener(ev, stop);
    }
  };

  const showToast = (message) => {
    if (!document.body) return;
    const toast = document.createElement('div');
    toast.className = 'wp-toast-system';
    toast.textContent = message;
    toast.onclick = () => toast.remove();
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 2200);
  };

  const appendChatMessage = (entry) => {
    const list = document.getElementById('wp-chat-messages');
    if (list) {
      const div = document.createElement('div');
      div.className = `wp-chat-msg${entry.client_id === state.clientId ? ' own' : ''}`;
      div.innerHTML = `<span class="wp-chat-user">${utils.escapeHtml(entry.username)}:</span><span>${utils.escapeHtml(entry.text)}</span>`;
      list.appendChild(div);
      list.scrollTop = list.scrollHeight;
    }
    if (!isPanelOpen() && entry.client_id !== state.clientId && document.body) {
      let box = document.getElementById('wp-toast-container');
      if (!box) {
        box = document.createElement('div');
        box.id = 'wp-toast-container';
        box.className = 'wp-toast-container';
        document.body.appendChild(box);
      }
      const t = document.createElement('div');
      t.className = 'wp-toast-chat';
      t.innerHTML = `<strong style="color:#60a5fa">${utils.escapeHtml(entry.username)}:</strong> ${utils.escapeHtml(entry.text)}`;
      box.appendChild(t);
      setTimeout(() => t.remove(), 4500);
    }
  };

  // --- Countdown Overlay ----------------------------------------------------
  let countdownTimer = null;
  const hideCountdown = () => {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    document.getElementById('wp-countdown')?.remove();
  };

  const ensureCountdownEl = () => {
    let el = document.getElementById('wp-countdown');
    if (!el && document.body) {
      el = document.createElement('div');
      el.id = 'wp-countdown';
      document.body.appendChild(el);
    }
    return el;
  };

  const showStartWaiting = () => {
    hideCountdown();
    const el = ensureCountdownEl();
    if (el) el.innerHTML = '<div class="wp-countdown-lbl">Waiting for everyone to load...</div>';
  };

  const showCountdown = (targetServerTs) => {
    hideCountdown();
    const el = ensureCountdownEl();
    if (!el) return;
    const tick = () => {
      const left = Math.ceil((targetServerTs - utils.getServerNow()) / 1000);
      if (left <= 0) { hideCountdown(); return; }
      el.innerHTML = `<div class="wp-countdown-num">${left}</div><div class="wp-countdown-lbl">Starting together</div>`;
    };
    tick();
    countdownTimer = setInterval(tick, 100);
  };

  // --- Panel & Lobby / Room Rendering ---------------------------------------
  const isPanelOpen = () => {
    const p = document.getElementById(PANEL_ID);
    return !!(p && !p.classList.contains('hide'));
  };

  const hidePanel = () => document.getElementById(PANEL_ID)?.classList.add('hide');

  const togglePanel = (e) => {
    if (e) { e.preventDefault?.(); e.stopPropagation?.(); }
    const p = document.getElementById(PANEL_ID);
    if (!p) return;
    p.classList.toggle('hide');
    if (!p.classList.contains('hide')) {
      render(true);
      WP.actions?.syncAuthIfNeeded?.();
    }
  };

  const showInlineError = (message = '') => {
    state.lastError = message || '';
    const box = document.getElementById('wp-error-box') || document.getElementById(PANEL_ID)?.querySelector?.('#wp-error-box');
    if (!box) return;
    box.textContent = state.lastError;
    if (state.lastError) box.classList.remove('hide');
    else box.classList.add('hide');
  };

  const updateStatusIndicator = () => {
    const el = document.getElementById('wp-ws-indicator');
    if (!el) return;
    const online = !!(state.ws && state.ws.readyState === 1);
    el.className = `wp-status-pill ${online ? 'online' : 'offline'}`;
    el.textContent = online ? 'Online' : 'Offline';
  };

  const updateLatency = (rtt) => {
    const el = document.getElementById('wp-rtt');
    if (el) el.textContent = `${Math.round(rtt)} ms`;
  };

  const describeSync = () => {
    if (state.syncStatus === 'pending_play') {
      const sec = Math.max(0, (state.pendingPlayUntil - utils.getServerNow()) / 1000);
      return { dot: 'pending', label: `Starting in ${sec.toFixed(1)}s`, spin: true };
    }
    if (state.syncStatus === 'synced') return { dot: 'synced', label: 'In sync', spin: false };
    if (state.syncStatus === 'wrong_media') return { dot: 'syncing', label: 'Loading host\u2019s media\u2026', spin: false };
    if (state.syncStatus === 'syncing') return { dot: 'syncing', label: 'Adjusting sync', spin: false };
    return { dot: 'unknown', label: 'Waiting for sync', spin: false };
  };

  const updateSyncIndicator = () => {
    const el = document.getElementById('wp-sync-indicator');
    if (!el || state.isHost) return;
    const info = describeSync();
    el.innerHTML = `${info.spin ? '<div class="wp-spinner"></div>' : `<div class="wp-dot ${info.dot}"></div>`}<span>${info.label}</span>`;
  };

  const PARTICIPANT_STATUS = {
    synced: ['synced', 'In sync'],
    playing: ['synced', 'Playing'],
    syncing: ['syncing', 'Catching up'],
    buffering: ['pending', 'Buffering'],
    loading: ['pending', 'Loading'],
    paused: ['unknown', 'Paused'],
    idle: ['unknown', 'Idle']
  };

  const buildParticipantsHtml = () => {
    const list = Array.isArray(state.participants) ? state.participants : [];
    if (list.length === 0) return `<div class="wp-participant">Online: ${state.participantCount || 1}</div>`;
    return list
      .map((p) => {
        const [dot, label] = PARTICIPANT_STATUS[p.status] || ['unknown', '...'];
        const you = p.id === state.clientId ? ' (you)' : '';
        const star = p.is_host ? '<span class="material-icons wp-host-star" title="Host">star</span>' : '';
        return `<div class="wp-participant"><span class="wp-dot ${dot}"></span><span>${utils.escapeHtml(p.name || 'Someone')}${you}</span>${star}<span class="wp-participant-status">${label}</span></div>`;
      })
      .join('');
  };

  const renderParticipants = () => {
    const el = document.getElementById('wp-participants');
    if (el) el.innerHTML = buildParticipantsHtml();
  };

  const bindEnterSubmit = (inputs, onSubmit) => {
    inputs.forEach((inp) => {
      if (!inp) return;
      stopPlayerCapture(inp);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onSubmit();
        }
      });
    });
  };

  const renderLobby = (panel) => {
    const isJoin = state.activeTab !== 'create';
    const hostDisplay = (state.wsUrl || DEFAULT_WS_URL).replace(/^wss?:\/\//, '').replace('/ws', '');
    panel.innerHTML = `
      <div class="wp-header">
        <div class="wp-brand">
          <span class="wp-brand-badge"><span class="material-icons" aria-hidden="true">groups</span></span>
          <span>WatchParty</span>
        </div>
        <div class="wp-header-actions">
          <span id="wp-ws-indicator" class="wp-status-pill offline">Offline</span>
          <button type="button" class="wp-close-btn" id="wp-btn-close" aria-label="Close WatchParty"><span class="material-icons" aria-hidden="true">close</span></button>
        </div>
      </div>
      <div class="wp-tabs">
        <button type="button" class="wp-tab${isJoin ? ' active' : ''}" id="wp-tab-join">Join Room</button>
        <button type="button" class="wp-tab${!isJoin ? ' active' : ''}" id="wp-tab-create">Create Room</button>
      </div>
      <div id="wp-error-box" class="wp-error${state.lastError ? '' : ' hide'}">${utils.escapeHtml(state.lastError || '')}</div>
      ${
        isJoin
          ? `<div class="wp-form" id="wp-join-form">
               <div>
                 <label class="wp-field-label" for="wp-join-name">Room Name</label>
                 <input type="text" id="wp-join-name" class="wp-input" placeholder="Enter room name" maxlength="100" autocomplete="off">
               </div>
               <div>
                 <label class="wp-field-label" for="wp-join-password">Password</label>
                 <input type="password" id="wp-join-password" class="wp-input" placeholder="Enter room password" autocomplete="off">
               </div>
               <button type="button" class="wp-btn" id="wp-btn-join">Join WatchParty</button>
               <p class="wp-hint">Rooms are private. Enter the exact room name and password shared by the host.</p>
             </div>`
          : `<div class="wp-form" id="wp-create-form">
               <div>
                 <label class="wp-field-label" for="wp-create-name">Room Name</label>
                 <input type="text" id="wp-create-name" class="wp-input" placeholder="Choose a unique room name" maxlength="100" autocomplete="off">
               </div>
               <div>
                 <label class="wp-field-label" for="wp-create-password">Password</label>
                 <input type="password" id="wp-create-password" class="wp-input" placeholder="Required room password" autocomplete="new-password">
               </div>
               <button type="button" class="wp-btn create" id="wp-btn-create">Create WatchParty</button>
               <p class="wp-hint">Share the room name and password with friends so they can join.</p>
             </div>`
      }
      <div class="wp-footer"><span>Server: ${utils.escapeHtml(hostDisplay)}</span><span>Private Rooms</span></div>
    `;

    panel.querySelector('#wp-btn-close')?.addEventListener('click', hidePanel);
    panel.querySelector('#wp-tab-join')?.addEventListener('click', () => {
      state.activeTab = 'join';
      state.lastError = '';
      render(true);
    });
    panel.querySelector('#wp-tab-create')?.addEventListener('click', () => {
      state.activeTab = 'create';
      state.lastError = '';
      render(true);
    });

    if (isJoin) {
      const nameEl = panel.querySelector('#wp-join-name');
      const passEl = panel.querySelector('#wp-join-password');
      const btnEl = panel.querySelector('#wp-btn-join');
      const submitJoin = () => {
        const roomName = (nameEl?.value || '').trim();
        const password = passEl?.value || '';
        if (!roomName) { showInlineError('Please enter a room name'); ui.showToast('Please enter a room name'); return; }
        if (!password) { showInlineError('Please enter the room password'); ui.showToast('Please enter the room password'); return; }
        showInlineError('');
        WP.actions?.joinRoom?.(roomName, password);
      };
      if (btnEl) btnEl.onclick = submitJoin;
      bindEnterSubmit([nameEl, passEl], submitJoin);
    } else {
      const nameEl = panel.querySelector('#wp-create-name');
      const passEl = panel.querySelector('#wp-create-password');
      const btnEl = panel.querySelector('#wp-btn-create');
      const submitCreate = () => {
        const roomName = (nameEl?.value || '').trim();
        const password = passEl?.value || '';
        if (!roomName) { showInlineError('Please enter a room name'); ui.showToast('Please enter a room name'); return; }
        if (!password) { showInlineError('Please enter a room password'); ui.showToast('Please enter a room password'); return; }
        showInlineError('');
        WP.actions?.createRoom?.(roomName, password);
      };
      if (btnEl) btnEl.onclick = submitCreate;
      bindEnterSubmit([nameEl, passEl], submitCreate);
    }
  };

  const renderRoom = (panel) => {
    const syncInfo = describeSync();
    const syncBlock = state.isHost
      ? ''
      : `<div class="wp-sync-status" id="wp-sync-indicator">${syncInfo.spin ? '<div class="wp-spinner"></div>' : `<div class="wp-dot ${syncInfo.dot}"></div>`}<span>${syncInfo.label}</span></div>`;
    const demToggle =
      state.isHost && (state.allowDemocraticMode || state.democraticMode)
        ? `<label class="wp-checkbox-row"><input type="checkbox" id="wp-democratic-toggle"${state.democraticMode ? ' checked' : ''}><span>Everyone can control playback</span></label>`
        : '';
    const demInfo = state.democraticMode
      ? `<div class="wp-democratic-pill"><span class="material-icons" style="font-size:14px" aria-hidden="true">how_to_vote</span><span>Everyone can control playback</span></div>`
      : '';

    panel.innerHTML = `
      <div class="wp-header">
        <div class="wp-brand">
          <span class="wp-brand-badge"><span class="material-icons" aria-hidden="true">groups</span></span>
          <span class="wp-room-title">${utils.escapeHtml(state.roomName || 'WatchParty')}</span>
        </div>
        <div class="wp-header-actions">
          <button type="button" class="wp-btn danger" id="wp-btn-leave">${state.isHost ? 'Close' : 'Leave'}</button>
          <button type="button" class="wp-close-btn" id="wp-btn-close" aria-label="Close WatchParty"><span class="material-icons" aria-hidden="true">close</span></button>
        </div>
      </div>
      <div class="wp-section">
        ${syncBlock}
        <span class="wp-field-label">Participants</span>
        <div class="wp-participants" id="wp-participants">${buildParticipantsHtml()}</div>
        ${demToggle}${demInfo}
      </div>
      <div class="wp-chat">
        <div class="wp-chat-messages" id="wp-chat-messages"></div>
        <div class="wp-chat-input-row">
          <input type="text" id="wp-chat-input" placeholder="Message WatchParty..." maxlength="500">
          <button type="button" id="wp-chat-send">Send</button>
        </div>
      </div>
      <div class="wp-footer"><span>WatchParty</span><span>RTT: <span id="wp-rtt">-</span></span></div>
    `;

    panel.querySelector('#wp-btn-close')?.addEventListener('click', hidePanel);
    const leaveBtn = panel.querySelector('#wp-btn-leave');
    if (leaveBtn) leaveBtn.onclick = () => WP.actions?.leaveRoom?.();
    const demEl = panel.querySelector('#wp-democratic-toggle');
    if (demEl) demEl.onchange = () => WP.actions?.setDemocratic?.(!!demEl.checked);

    const chatInput = panel.querySelector('#wp-chat-input');
    const chatSend = panel.querySelector('#wp-chat-send');
    stopPlayerCapture(chatInput);
    const sendMsg = () => {
      if (chatInput && WP.actions?.sendChat?.(chatInput.value)) chatInput.value = '';
    };
    if (chatSend) chatSend.onclick = sendMsg;
    if (chatInput) {
      chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMsg();
        }
      });
    }
    const chatList = panel.querySelector('#wp-chat-messages');
    if (chatList) {
      for (const entry of state.chatMessages) appendChatMessage(entry);
    }
  };

  const render = (force = false) => {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    if (!force && panel.dataset.inRoom === String(state.inRoom) && panel.children.length > 0) {
      updateStatusIndicator();
      updateSyncIndicator();
      return;
    }
    panel.dataset.inRoom = String(state.inRoom);
    if (state.inRoom) renderRoom(panel);
    else renderLobby(panel);
    updateStatusIndicator();
  };

  // --- Jellyfin Toolbar & OSD Button Injection ------------------------------
  const isRendered = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects?.().length);

  const injectOsdButton = () => {
    if (document.getElementById(OSD_BTN_ID)) return;
    const osd = document.querySelector('.videoOsdBottom .buttons');
    if (!osd) return;
    const btn = document.createElement('button');
    btn.id = OSD_BTN_ID;
    btn.type = 'button';
    btn.className = 'paper-icon-button-light btnWatchParty autoSize';
    btn.title = 'WatchParty';
    btn.setAttribute('aria-label', 'WatchParty');
    btn.innerHTML = '<span class="material-icons groups" aria-hidden="true"></span>';
    btn.onclick = togglePanel;
    const fav = osd.querySelector('[title="Add to favorites"], [title="Remove from favorites"]');
    if (fav) fav.insertAdjacentElement('beforebegin', btn);
    else osd.appendChild(btn);
  };

  const findMuiActionsBox = () => {
    if (document.body?.classList?.contains('dashboardDocument')) return null;
    const avatar = document.querySelector('[aria-controls="app-user-menu"]');
    const toolbar = avatar?.closest?.('.MuiToolbar-root');
    const avatarBox = avatar?.closest?.('.MuiToolbar-root > *');
    const box = avatarBox?.previousElementSibling;
    return box && toolbar?.contains(box) ? box : null;
  };

  const findDonorButton = (box) => {
    const els = box.querySelectorAll?.('button, a') || [];
    for (const el of els) {
      if (el.id !== GLOBAL_BTN_ID && el.classList?.contains('MuiIconButton-root')) return el;
    }
    return null;
  };

  const injectGlobalButton = () => {
    const existing = document.getElementById(GLOBAL_BTN_ID);
    if (existing) {
      if (existing.classList.contains('wp-global-btn-legacy')) {
        if (isRendered(existing) || !findMuiActionsBox()) return;
        existing.remove();
      } else {
        const box = findMuiActionsBox();
        if (!box) { existing.remove(); return; }
        if (existing.parentElement !== box || box.lastElementChild !== existing) box.appendChild(existing);
        return;
      }
    }

    const headerRight = document.querySelector('.headerRight') || document.querySelector('.skinHeader .headerRight');
    if (headerRight && isRendered(headerRight)) {
      const btn = document.createElement('button');
      btn.id = GLOBAL_BTN_ID;
      btn.type = 'button';
      btn.className = 'paper-icon-button-light wp-global-btn wp-global-btn-legacy';
      btn.title = 'WatchParty';
      btn.setAttribute('aria-label', 'WatchParty');
      btn.innerHTML = '<span class="material-icons groups" aria-hidden="true"></span>';
      btn.onclick = togglePanel;
      headerRight.prepend(btn);
      return;
    }

    const box = findMuiActionsBox();
    if (!box) return;
    const donor = findDonorButton(box);
    const btn = document.createElement('button');
    btn.id = GLOBAL_BTN_ID;
    btn.type = 'button';
    btn.title = 'WatchParty';
    btn.setAttribute('aria-label', 'WatchParty');
    btn.className = donor?.className
      ? `${donor.className} wp-global-btn`
      : 'MuiButtonBase-root MuiIconButton-root MuiIconButton-colorInherit MuiIconButton-sizeLarge wp-global-btn wp-global-btn-standalone';
    btn.innerHTML = '<span class="material-icons groups" aria-hidden="true"></span>';
    btn.onclick = togglePanel;
    box.appendChild(btn);
  };

  let observer = null;
  let scheduled = false;
  const observeToolbar = () => {
    if (observer || typeof window.MutationObserver !== 'function' || !document.body) return;
    const raf = window.requestAnimationFrame?.bind(window) || ((cb) => setTimeout(cb, 16));
    observer = new window.MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      raf(() => {
        scheduled = false;
        injectGlobalButton();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  };

  const setupDismiss = () => {
    if (typeof window.addEventListener !== 'function') return;
    window.addEventListener(
      'pointerdown',
      (e) => {
        if (!isPanelOpen()) return;
        if (!e.target?.closest?.(`#${PANEL_ID}, #${OSD_BTN_ID}, #${GLOBAL_BTN_ID}, .wp-toast-system`)) {
          hidePanel();
        }
      },
      true
    );
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && isPanelOpen()) {
          e.preventDefault();
          e.stopPropagation();
          hidePanel();
        }
      },
      true
    );
  };

  Object.assign(ui, {
    injectStyles,
    applyNativeSyncButtonVisibility,
    stopPlayerCapture,
    showToast,
    showInlineError,
    appendChatMessage,
    showStartWaiting,
    showCountdown,
    hideCountdown,
    render,
    isPanelOpen,
    hidePanel,
    togglePanel,
    updateStatusIndicator,
    updateLatency,
    updateSyncIndicator,
    renderParticipants,
    injectOsdButton,
    injectGlobalButton,
    observeToolbar,
    setupDismiss
  });
})();
