(() => {
  if (window.WatchParty && window.WatchParty.__loaded) return;
  const WP = (window.WatchParty = window.WatchParty || {});
  WP.__loaded = true;

  const currentScript = document.currentScript;
  let cacheBust = '';
  let basePrefix = '';
  if (currentScript && currentScript.src) {
    try {
      const url = new URL(currentScript.src, window.location.href);
      cacheBust = url.searchParams.get('v') || '';
      const suffix = '/WatchParty/ClientScript';
      if (url.pathname.endsWith(suffix)) {
        basePrefix = url.pathname.slice(0, -suffix.length);
      }
    } catch (_) {}
  }
  if (!cacheBust) cacheBust = String(Date.now());

  const base = `${basePrefix}/WatchParty/Client`;
  const TIMEOUT_MS = 10000;

  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `${base}/${src}?v=${cacheBust}`;
      s.async = false;
      const timer = setTimeout(() => reject(new Error(`Timeout loading ${src}`)), TIMEOUT_MS);
      s.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      s.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Failed loading ${src}`));
      };
      document.head.appendChild(s);
    });

  (async () => {
    await loadScript('state.js');
    await loadScript('utils.js');
    await loadScript('ui.js');
    await loadScript('sync.js');
    await loadScript('ws.js');
    await loadScript('app.js');
    if (WP.app && typeof WP.app.init === 'function') {
      WP.app.init();
    }
  })().catch((err) => {
    console.error('[WatchParty] Loader error:', err);
  });
})();
