// Checkout monitor: reports (1) initial load diagnostics, (2) ordered user action timeline & furthest stage
// reached on exit or mid-payment suspension, (3) wallet availability, and (4) browser-side errors.
// Sent to /api/client/report -> funnel_events + hourly StoreLog summary.
(function () {
  var ENDPOINT = '/api/client/report';
  var ORDER = [
    'page_loaded', 'form_loading', 'form_ready', 'amount_changed', 'tip_changed',
    'name_focused', 'email_focused', 'email_typing', 'email_valid', 'pe_visible',
    'method_selected', 'card_typing', 'card_complete', 'pay_tapped',
    'intent_created', 'confirm_started', 'declined', 'paid'
  ];
  var furthest = 'page_loaded';
  var paid = false;
  var sentExit = false;
  var sentErrors = {};
  var errorCount = 0;
  var startedAt = Date.now();
  var maxScrollPct = 0;
  var timeline = [[0, 'page_loaded']];
  var lastTag = 'page_loaded';
  var ua = navigator.userAgent || '';
  var iab = /FBAN|FBAV|FB_IAB|FBIOS/.test(ua)
    ? (/iPhone|iPad|iPod/.test(ua) ? 'ios_fb' : 'android_fb')
    : (/Instagram/.test(ua) ? (/iPhone|iPad|iPod/.test(ua) ? 'ios_ig' : 'android_ig') : 'browser');

  var state = {
    method: null,
    express_wallets: null,
    pe_visible_ms: null,
    current_amount: null,
    current_tip: null,
    anon: null,
    email_state: 'empty',
    email_errs: 0,
    form_errs: 0,
    pay_taps: 0,
    amount_changes: 0,
    tip_changes: 0
  };

  var abVariant = null;
  function getVariant() {
    if (abVariant) return abVariant;
    var bv = document.body && document.body.getAttribute('data-ab-variant');
    abVariant = window.__AB_VARIANT || bv || 'control';
    return abVariant;
  }

  function send(payload) {
    if (payload && typeof payload === 'object') {
      if (!payload.ab_variant) payload.ab_variant = getVariant();
      var meta = window.__CHECKOUT_META;
      if (meta && !payload._m) {
        var curAmt = (window.__ptCheckout && Number.isFinite(Number(window.__ptCheckout.amount)))
          ? Number(window.__ptCheckout.amount)
          : (state.current_amount != null ? state.current_amount : meta.amt);
        payload._m = {
          ref: meta.ref || null,
          sid: meta.sid || null,
          vid: meta.vid || null,
          cur: meta.cur || null,
          lang: meta.lang || null,
          amt: curAmt,
          initAmt: meta.initAmt != null ? meta.initAmt : null,
          utm_content: meta.utm_content || null,
          utm_campaign: meta.utm_campaign || null
        };
      }
    }
    var body = JSON.stringify(payload);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }))) return;
    } catch (_) {}
    try { fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }); } catch (_) {}
  }

  function secsSince() {
    return Math.round((Date.now() - startedAt) / 100) / 10;
  }

  function trace(tag) {
    var s = String(tag || '').slice(0, 32);
    if (!s || timeline.length >= 35) return;
    if (s === lastTag && timeline.length > 0) return;
    lastTag = s;
    timeline.push([secsSince(), s]);
  }

  function stage(name) {
    if (name === 'paid') { paid = true; furthest = 'paid'; trace('paid'); return; }
    trace(name);
    var idx = ORDER.indexOf(name);
    if (idx > ORDER.indexOf(furthest)) furthest = name;
  }

  function setState(patch) {
    if (!patch || typeof patch !== 'object') return;
    Object.keys(patch).forEach(function (k) {
      if (patch[k] !== undefined) state[k] = patch[k];
    });
  }

  function bump(field, tag) {
    if (typeof state[field] === 'number') state[field] += 1;
    if (tag) trace(tag);
  }

  function checkScroll() {
    var docEl = document.documentElement;
    var body = document.body;
    var scrollTop = window.pageYOffset || docEl.scrollTop || (body && body.scrollTop) || 0;
    var h = Math.max(docEl.scrollHeight || 0, (body && body.scrollHeight) || 0) - window.innerHeight;
    if (h <= 0) return;
    var pct = Math.min(100, Math.round((scrollTop / h) * 100));
    if (pct > maxScrollPct) maxScrollPct = pct;
  }
  window.addEventListener('scroll', checkScroll, { passive: true });

  // kind: js | promise | stripe_load | stripe_submit | stripe_confirm | create_payment | confirm_payment | validation | amount_sync
  function error(kind, message, extra) {
    var msg = String(message || '').slice(0, 300);
    if (!msg) return;
    if (/^Script error\.?$|ResizeObserver loop|Error invoking postMessage:\s*Java object is gone|chrome-extension:|moz-extension:|safari-extension:|webkit-masked-url/i.test(msg + ' ' + (extra && extra.src || ''))) return;
    if (kind === 'validation') { state.email_errs += 1; trace('err_email'); }
    else if (kind === 'amount_sync' || kind === 'form') { state.form_errs += 1; trace('err_form'); }
    else { trace('err_' + String(kind || 'js').slice(0, 20)); }
    var key = kind + '|' + msg;
    if (sentErrors[key] || errorCount >= 15) return;
    sentErrors[key] = 1;
    errorCount += 1;
    send({
      t: 'error', kind: kind, msg: msg,
      src: extra && extra.src ? String(extra.src).slice(0, 200) : '',
      line: extra && extra.line || 0,
      code: extra && extra.code ? String(extra.code).slice(0, 60) : '',
      stage: furthest, secs: Math.round((Date.now() - startedAt) / 1000)
    });
  }

  window.addEventListener('error', function (e) {
    if (e.target && e.target !== window && (e.target.src || e.target.href)) {
      error('resource', 'failed to load ' + (e.target.tagName || '').toLowerCase(), { src: e.target.src || e.target.href });
      return;
    }
    error('js', e.message, { src: e.filename, line: e.lineno });
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    error('promise', r && r.message ? r.message : String(r), { src: r && r.stack ? String(r.stack).split('\n')[1] : '' });
  });

  function snapshotPayload(type) {
    checkScroll();
    return Object.assign({
      t: type,
      stage: furthest,
      secs: Math.round((Date.now() - startedAt) / 1000),
      max_scroll_pct: maxScrollPct,
      iab: iab,
      timeline: timeline
    }, state);
  }

  function reportExit() {
    if (paid || sentExit) return;
    sentExit = true;
    send(snapshotPayload('exit'));
  }

  var sentProgress = false;
  window.addEventListener('pagehide', reportExit);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden') return;
    // During an active payment / 3DS / MB WAY app switch, record a non-terminal snapshot in case
    // the OS kills the WebView cleanly without firing pagehide, instead of losing all session telemetry.
    if (furthest === 'pay_tapped' || furthest === 'intent_created' || furthest === 'confirm_started') {
      if (!paid && !sentProgress) {
        sentProgress = true;
        send(snapshotPayload('progress'));
      }
      return;
    }
    reportExit();
  });

  var attempts = 0;
  function attempt(result, ms, pi, extra) {
    if (attempts >= 8) return;
    attempts += 1;
    extra = extra || {};
    trace('att_' + String(result || '').slice(0, 18));
    send({
      t: 'attempt', result: result, ms: Math.round(ms || 0), pi: pi || '',
      pi_status: extra.pi_status || '',
      method: extra.method || state.method || '',
      decline_code: extra.decline_code || '', code: extra.code || '', error_type: extra.error_type || ''
    });
  }

  var sentMethods = false;
  function methods(info) {
    if (sentMethods) return;
    sentMethods = true;
    if (info && Array.isArray(info.express_wallets)) state.express_wallets = info.express_wallets;
    send(Object.assign({ t: 'methods', ready_ms: Date.now() - startedAt }, info || {}));
  }

  function sendLoaded() {
    var payAmt = document.getElementById('payment-amount');
    var tipEl = document.getElementById('selected-tip-amount');
    var perfMs = null;
    try {
      var nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (nav && nav.domInteractive) perfMs = Math.round(nav.domInteractive);
    } catch (_) {}
    send({
      t: 'loaded',
      vw: window.innerWidth || 0,
      vh: window.innerHeight || 0,
      dpr: window.devicePixelRatio || 1,
      iab: iab,
      stripe_js: typeof window.Stripe === 'function',
      init_amount: payAmt ? (parseInt(payAmt.value || '0', 10) / 100) : null,
      init_tip: tipEl ? parseFloat(tipEl.value || '0') : null,
      ab_variant: getVariant(),
      perf_ms: perfMs
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sendLoaded, { once: true });
  } else {
    setTimeout(sendLoaded, 0);
  }

  window.CheckoutMonitor = {
    stage: stage,
    trace: trace,
    setState: setState,
    bump: bump,
    error: error,
    attempt: attempt,
    methods: methods
  };
})();
