/**
 * HopeRise A/B Test Engagement & Micro-Conversion Tracker
 *
 * Captures average active stay time, scroll depth, CTA taps and checkout intent.
 *
 * Four rules, each fixing a way the old version lied (audit 2026-11-29):
 *  - Only a real top-level navigation counts as a visit. The server records an impression
 *    on every request that reaches the page route (reloads, back/forward, in-app re-entry),
 *    so ab_visitors read ~10x the actual ad funnel. A non-navigate entry is flagged, not
 *    silently mixed in.
 *  - Bots are flagged on the row and dropped by the summary, never averaged in. The old
 *    Chromium-with-a-real-UA crawlers were the bulk of the "sessions".
 *  - duration accumulates only *visible* time (an invisible tab is not attention) and
 *    stayTime keeps the max for continuity with existing dashboards. A blank-looking close
 *    still reports a real number instead of 0.
 *  - CTA detection is structural, not linguistic. The PT dock button is
 *    `scrollToDonationEngine()` with no id and no "donate" class, so the English-only text
 *    match never matched it and every PT checkout_open was fiction.
 */
(function () {
  const startTime = Date.now();
  let maxScrollPct = 0;
  const sentDepths = new Set();
  let hasSentFinal = false;
  let durationMs = 0;
  let visibleSince = document.visibilityState === 'visible' ? Date.now() : null;

  // 'navigate' = a genuine landing. 'reload'/'back_forward'/'unknown' are still real people
  // but must not inflate the funnel the way a fresh landing does.
  const navType = (function () {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      return nav && nav.type ? nav.type : 'unknown';
    } catch (_) { return 'unknown'; }
  })();
  const isBootstrap = navType === 'navigate';
  const ua = navigator.userAgent || '';
  const iabType = /FBAN|FBAV|FB_IAB|FBIOS/.test(ua)
    ? (/iPhone|iPad|iPod/.test(ua) ? 'ios_fb' : 'android_fb')
    : (/Instagram/.test(ua) ? (/iPhone|iPad|iPod/.test(ua) ? 'ios_ig' : 'android_ig') : 'browser');
  const isBot = /bot|crawler|spider|scraper|scrapy|slackbot|embedly|headless|facebookexternalhit|meta-externalagent|internetmeasurement|whatsapp|puppeteer|playwright|phantomjs/i.test(ua);

  function getVariant() {
    if (window.__AB_VARIANT) return window.__AB_VARIANT;
    const match = document.cookie.match(/(?:^|;\s*)_ab_variant=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : 'control';
  }

  function sendEvent(eventName, data) {
    const payload = JSON.stringify({
      variant: getVariant(),
      eventName: eventName,
      data: Object.assign({ navType: navType, bootstrap: isBootstrap, bot: isBot }, data || {}),
      timestamp: Date.now()
    });

    if (navigator.sendBeacon) {
      const blob = new Blob([payload], { type: 'application/json' });
      navigator.sendBeacon('/api/ab/event', blob);
    } else {
      fetch('/api/ab/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(function () {});
    }
  }

  function accumulateVisible() {
    if (visibleSince === null) return;
    durationMs += Math.max(0, Date.now() - visibleSince);
    visibleSince = null;
  }

  function checkScroll() {
    const docEl = document.documentElement;
    const body = document.body;
    const scrollTop = window.pageYOffset || docEl.scrollTop || body.scrollTop || 0;
    const scrollHeight = Math.max(docEl.scrollHeight, body.scrollHeight) - window.innerHeight;

    if (scrollHeight <= 0) return;
    const currentPct = Math.min(100, Math.round((scrollTop / scrollHeight) * 100));

    if (currentPct > maxScrollPct) {
      maxScrollPct = currentPct;
    }

    [5, 10, 15, 25, 40, 50, 75, 100].forEach(function (threshold) {
      if (maxScrollPct >= threshold && !sentDepths.has(threshold)) {
        sentDepths.add(threshold);
        sendEvent('scroll_depth', { depth: threshold, exactPct: maxScrollPct, ms: Date.now() - startTime });
      }
    });
  }

  function reportStayTime() {
    if (hasSentFinal) return;
    hasSentFinal = true;
    accumulateVisible();
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    if (elapsedSec >= 1) {
      sendEvent('stay_time', {
        seconds: elapsedSec,
        activeMs: durationMs,
        maxScroll: maxScrollPct,
        iab: iabType,
        vw: window.innerWidth || 0,
        vh: window.innerHeight || 0,
        lp: window.__LP_METRICS || null
      });
    }
  }

  // Structural CTA classification: which control was actually tapped.
  // 'dock' = the fixed bottom bar, 'engine_scroll' = any "jump to form" control,
  // 'amount' = an amount chip / open-checkout control inside the form.
  function classifyCta(btn) {
    const onclick = btn.getAttribute('onclick') || '';
    const cls = btn.className || '';
    if (btn.hasAttribute('data-cta')) return btn.getAttribute('data-cta');
    if (btn.closest('#mobile-dock')) return 'dock';
    if (onclick.indexOf('openCheckoutModal') !== -1 || /(^|\s)amount-btn(\s|$)/.test(cls)) return 'amount';
    if (onclick.indexOf('scrollToDonationEngine') !== -1) return 'engine_scroll';
    return null;
  }

  function looksLikeDonate(btn, cta) {
    if (cta) return cta !== 'engine_scroll';
    if (btn.hasAttribute('data-donate')) return true;
    const href = (btn.getAttribute('href') || '').trim();
    if (href && href.startsWith('#')) return false;
    return !!(btn.id && (btn.id === 'give-btn' || btn.id.indexOf('donate') !== -1));
  }

  window.__abSendEngagement = sendEvent;

  // Window Listeners
  window.addEventListener('scroll', checkScroll, { passive: true });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      reportStayTime();
      hasSentFinal = false; // a return to the tab is still the same visit; keep reporting
      accumulateVisible();
    } else {
      visibleSince = Date.now();
    }
  });

  // beforeunload kept only as a backstop; it is unreliable on mobile, visibilitychange is not.
  window.addEventListener('beforeunload', reportStayTime);

  // Every CTA tap is recorded, so the 92% who never scroll still show up as a tap.
  document.addEventListener('click', function (e) {
    const btn = e.target.closest('button, a');
    if (!btn) return;
    const cta = classifyCta(btn);
    if (!looksLikeDonate(btn, cta)) return;
    sendEvent('checkout_open', {
      cta: cta || 'text',
      target: btn.id || null,
      scrollAt: maxScrollPct,
      ms: Date.now() - startTime,
      iab: iabType
    });
  }, { passive: true });

  // Initial Check
  setTimeout(checkScroll, 1000);
})();
