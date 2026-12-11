const express = require('express');
const path = require('path');
const fs = require('fs');
const { resolveVariant, recordImpression, getAbSeedConfig, VARIANTS } = require('../lib/ab-testing');

module.exports = function createPagesRouter(ctx) {
  const router = express.Router();
  const { getTrackingConfig, getCachedCampaignJSON, ACTIVE_CAMPAIGN, ACTIVE_CURRENCY } = ctx;

  function buildPixelScripts() {
    const trackingConfig = getTrackingConfig();
    let pixelScripts = '';

    if (trackingConfig.enabled) {
      if (trackingConfig.fbPixelId) {
        pixelScripts += `
  <script>
    !function(f,b,e,v,n,t,s)
    {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
    n.callMethod.apply(n,arguments):n.queue.push(arguments)};
    if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
    n.queue=[];t=b.createElement(e);t.async=!0;
    t.src=v;s=b.getElementsByTagName(e)[0];
    s.parentNode.insertBefore(t,s)}(window, document,'script',
    'https://connect.facebook.net/en_US/fbevents.js');
    fbq('init', '${trackingConfig.fbPixelId}');
  </script>
  <script src="/js/meta-unlock.js"></script>
  <script>window.MetaUnlock.start();</script>
  <script>
    /* Landing Page View + first-party click id, fired inline at init.
       The template's own Tracking.trackPageView() sits behind three trailing /js/*.js
       downloads plus an awaited /api/tracking/config round-trip (measured: PageView at
       ~4-5.6s, domContentLoaded at 1.4-2.6s on mobile). Anyone who bounced before that
       never produced a PageView, so Meta could not count the landing page view. */
    (function () {
      var DAYS = 90 * 86400;
      var ck = function (n) {
        var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : null;
      };
      var pvId = 'PageView_' + Date.now() + '_' + Math.random().toString(36).substring(2, 11);
      window.__hrPageViewId = pvId;

      // _fbc must exist before the pixel builds its beacon, or Meta cannot tie the click
      // to this load and the view never qualifies as a landing page view.
      try {
        var clid = (window.location.search.match(/[?&]fbclid=([^&#]+)/) || [])[1];
        if (clid) {
          clid = decodeURIComponent(clid);
          var cur = ck('_fbc') || '';
          if (clid && cur.indexOf(clid) === -1) {
            var fbc = 'fb.1.' + Date.now() + '.' + clid;
            document.cookie = '_fbc=' + encodeURIComponent(fbc) + '; max-age=' + DAYS + '; path=/; SameSite=Lax';
            document.cookie = '_fbclid=' + encodeURIComponent(clid) + '; max-age=' + DAYS + '; path=/; SameSite=Lax';
          }
        }
      } catch (_) {}

      try { fbq('track', 'PageView', {}, { eventID: pvId }); } catch (_) {}

      // Best-effort record; keepalive survives an immediate bounce away.
      try {
        window.__hrPageViewSent = true;
        fetch('/api/track', {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'PageView',
            eventId: pvId,
            sourceUrl: window.location.href,
            cookies: { fbp: ck('_fbp'), fbc: ck('_fbc'), ttp: ck('_ttp'), ttclid: ck('_ttclid') },
            clientLocation: null,
            data: {}
          })
        });
      } catch (_) { window.__hrPageViewSent = false; }
    })();
  </script>
  <noscript><img height="1" width="1" style="display:none"
  src="https://www.facebook.com/tr?id=${trackingConfig.fbPixelId}&ev=PageView&noscript=1"/></noscript>`;
      }

      if (trackingConfig.tiktokPixelId) {
        pixelScripts += `
  <script>
    !function (w, d, t) {
      w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];
      ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"];
      ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};
      for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);
      ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e};
      ttq.load=function(e,n){var i="https://analytics.tiktok.com/i18n/pixel/events.js";
      ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=i,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};
      var o=document.createElement("script");o.type="text/javascript",o.async=!0,o.src=i+"?sdkid="+e+"&lib="+t;
      var a=document.getElementsByTagName("script")[0];a.parentNode.insertBefore(o,a)};
      ttq.load('${trackingConfig.tiktokPixelId}');
    }(window, document, 'ttq');
  </script>`;
      }
    }
    return pixelScripts;
  }

  function handlePetition(req, res, pixelScripts, assignedVariant) {
    const templatePath = path.join(__dirname, '..', 'public', 'petition', 'index.html');
    if (!fs.existsSync(templatePath)) {
      return res.status(404).send('Petition template not found');
    }
    let html = fs.readFileSync(templatePath, 'utf8');
    html = html.replace('<!-- TRACKING_PIXELS_PLACEHOLDER -->', pixelScripts);
    const cachedCampaignJSON = getCachedCampaignJSON();
    if (cachedCampaignJSON) {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__CAMPAIGN_DATA=${cachedCampaignJSON};window.__AB_VARIANT="${assignedVariant}";</script>`);
    } else {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__AB_VARIANT="${assignedVariant}";</script>`);
    }
    return res.send(html);
  }

  router.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'index.html'));
  });

  router.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'login.html'));
  });

  router.get(['/petition', '/petition/', '/petition2', '/petition2/'], (req, res) => {
    const pixelScripts = buildPixelScripts();
    const assignedVariant = resolveVariant(req, res);
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
    const ua = req.headers['user-agent'] || '';
    const activeSlug = typeof ACTIVE_CAMPAIGN === 'string' ? ACTIVE_CAMPAIGN : (ACTIVE_CAMPAIGN?.id || 'sanctuary-defense-408');
    try { recordImpression(assignedVariant, ua, ip, activeSlug, req, res); } catch (_) {}
    return handlePetition(req, res, pixelScripts, assignedVariant);
  });

  function serveStandaloneCampaign(templateFile, req, res) {
    const templatePath = path.join(__dirname, '..', 'public', templateFile);
    if (!fs.existsSync(templatePath)) {
      return null;
    }
    const pixelScripts = buildPixelScripts();
    const assignedVariant = resolveVariant(req, res);
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
    const ua = req.headers['user-agent'] || '';
    const activeSlug = typeof ACTIVE_CAMPAIGN === 'string' ? ACTIVE_CAMPAIGN : (ACTIVE_CAMPAIGN?.id || 'unknown');
    const abSeed = getAbSeedConfig(activeSlug, assignedVariant);
    const isFirstVisit = !(req.cookies && req.cookies._ab_sid);
    const { isBotUserAgent } = require('../lib/bot-filter');
    try { recordImpression(assignedVariant, ua, ip, activeSlug, req, res); } catch (_) {}
    if (isFirstVisit && !isBotUserAgent(ua)) {
      try {
        const { logFunnelEvent } = require('../lib/db/funnel');
        const fullUrl = `${req.protocol}://${req.get('host') || 'localhost'}${req.originalUrl || '/'}`;
        logFunnelEvent({
          campaignSlug: activeSlug,
          eventType: 'AB_Visit',
          visitor: { ipAddress: ip, userAgent: ua, country: req.headers['cf-ipcountry'] || null },
          currency: ACTIVE_CURRENCY && ACTIVE_CURRENCY.code ? ACTIVE_CURRENCY.code : null,
          sourceUrl: fullUrl,
          extra: {
            variant: assignedVariant,
            utm_content: req.query?.utm_content || null,
            utm_campaign: req.query?.utm_campaign || null,
            utm_source: req.query?.utm_source || null,
            utm_medium: req.query?.utm_medium || null,
            ab_seed: abSeed.amount
          }
        });
      } catch (_) {}
    }

    let html = fs.readFileSync(templatePath, 'utf8');
    html = html.replace('<!-- TRACKING_PIXELS_PLACEHOLDER -->', pixelScripts);

    const cachedCampaignJSON = getCachedCampaignJSON();
    if (cachedCampaignJSON) {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__CAMPAIGN_DATA=${cachedCampaignJSON};window.__AB_VARIANT="${assignedVariant}";window.__AB_SEED=${JSON.stringify(abSeed)};</script>`);
    } else {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__AB_VARIANT="${assignedVariant}";window.__AB_SEED=${JSON.stringify(abSeed)};</script>`);
    }
    return res.send(html);
  }

  const STANDALONE_CAMPAIGN_MAP = {
    'glioblastoma-grace': 'grace.html',
    'glioblastoma-mariana': 'mariana.html',
    'glioblastoma-ciara': 'ciara.html',
    'glioblastoma-hannah': 'hannah.html',
    'glioblastoma-serafina': 'serafina.html',
    'glioblastoma-lucia': 'lucia.html',
    'glioblastoma-olivia': 'olivia.html',
    'glioblastoma-mia': 'mia.html',
    'glejak-natalia': 'natalia.html',
    'leucemia-carmen': 'carmen.html',
    'dipg-willow': 'willow.html',
    'glioblastoma-sofia': 'sofia.html',
    'glioblastome-chloe': 'chloe.html',
    'glioblastome-claire': 'claire.html',
    'glioblastom-anna': 'anna.html',
    'glioblastoma-emily': 'emily.html'
  };

  router.get('*', (req, res) => {
    const activeSlug = typeof ACTIVE_CAMPAIGN === 'string' ? ACTIVE_CAMPAIGN : (ACTIVE_CAMPAIGN?.id || 'glioblastoma-grace');

    const standaloneFile = STANDALONE_CAMPAIGN_MAP[activeSlug];
    if (standaloneFile) {
      const result = serveStandaloneCampaign(standaloneFile, req, res);
      if (result) return;
    }

    const pixelScripts = buildPixelScripts();
    const assignedVariant = resolveVariant(req, res);
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
    const ua = req.headers['user-agent'] || '';
    try { recordImpression(assignedVariant, ua, ip, activeSlug, req, res); } catch (_) {}

    const cachedCampaignJSON = getCachedCampaignJSON();
    let campaignData = null;
    try { if (cachedCampaignJSON) campaignData = JSON.parse(cachedCampaignJSON); } catch (_) {}

    const isPetition = activeSlug === 'sanctuary-defense-408' ||
                       campaignData?.template === 'petition' ||
                       campaignData?.template === 'advocacy-dossier' ||
                       campaignData?.template === 'petition2' ||
                       req.query.petition === '1' ||
                       req.query.p2 === '1';

    if (isPetition) {
      return handlePetition(req, res, pixelScripts, assignedVariant);
    }

    const templatePath = path.join(__dirname, '..', 'public', 'index.html');

    let html = fs.readFileSync(templatePath, 'utf8');
    html = html.replace('<!-- TRACKING_PIXELS_PLACEHOLDER -->', pixelScripts);
    html = html.replace('<!-- GOOGLE_PAY_SDK_PLACEHOLDER -->', '');
    html = html.replace('<!-- PAYMENT_SCRIPT_PLACEHOLDER -->', '');

    if (cachedCampaignJSON) {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__CAMPAIGN_DATA=${cachedCampaignJSON};window.__AB_VARIANT="${assignedVariant}";</script>`);
    } else {
      html = html.replace('<!-- CAMPAIGN_DATA_PLACEHOLDER -->', `<script>window.__AB_VARIANT="${assignedVariant}";</script>`);
    }

    res.send(html);
  });

  return router;
};
