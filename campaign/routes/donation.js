const express = require('express');
const crypto = require('crypto');

function normalizeHost(host) {
  if (!host) return '';
  return host.toLowerCase().replace(/^www\./, '').split(':')[0];
}

function getAllowedHosts(req) {
  const envList = (process.env.ALLOWED_CAMPAIGN_HOSTS || '')
    .split(',').map(h => normalizeHost(h.trim())).filter(Boolean);
  const selfHost = normalizeHost(req.get('host') || '');
  if (selfHost) envList.push(selfHost);
  return new Set(envList);
}

function hostMatches(sourceUrl, req) {
  if (!sourceUrl) return true;
  try {
    const srcHost = normalizeHost(new URL(sourceUrl).host);
    const allowed = getAllowedHosts(req);
    return allowed.has(srcHost);
  } catch (_) {
    return false;
  }
}

const { logFunnelEvent } = require('../lib/db/funnel');
const { parseUserAgent } = require('../lib/userAgentParser');

module.exports = function createDonationRouter(ctx) {
  const router = express.Router();
  const {
    ACTIVE_CAMPAIGN,
    ACTIVE_CURRENCY,
    CALLBACK_SECRET,
    JourneyLog,
    fmtCurrency,
    getOrCreateVisitor,
    getClientInfo,
    isTrackingEnabled,
    getTrackingConfig,
    trackEvent,
    trackPurchase,
    trackSubscribe,
    getNextStore,
    createDonationToken,
    loadCampaignFromFile
  } = ctx;

  // "Android FB app", "iOS IG app", "desktop": same labels as the store logs (store/lib/payment-forensics.js).
  function deviceLabel(ua) {
    ua = String(ua || '');
    const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : ua ? 'desktop' : '?';
    return os + (/FBAN|FBAV|FB_IAB|FBIOS/.test(ua) ? ' FB app' : /Instagram/.test(ua) ? ' IG app' : '');
  }

  router.post('/api/init-donation', async (req, res) => {
    const clientInfo = getClientInfo(req);
    const { amount, tip = 0, isAnonymous = false, donorEmail = null, tracking = null, clientLocation = null } = req.body;
    const t0 = Date.now();
    const timings = {};
    // A Donate tap that never reaches checkout: logged + saved, since the donor only sees an error toast.
    const fail = (status, error, reason) => {
      const { visitor } = getOrCreateVisitor(clientInfo.ipAddress, clientLocation || clientInfo.clientLocation);
      JourneyLog.initDonation(visitor.id, Date.now() - t0, reason);
      logFunnelEvent({ campaignSlug: req.body.campaign || ACTIVE_CAMPAIGN, eventType: 'Redirect_Failed', visitor, amount, currency: ACTIVE_CURRENCY.code,
        deviceType: deviceLabel(clientInfo.userAgent), extra: { reason, status, ms: Date.now() - t0, timings } });
      return res.status(status).json({ error });
    };

    try {
      const minAmount = ACTIVE_CURRENCY.stripeMin || 0.50;
      if (!amount || parseFloat(amount) < minAmount) {
        return fail(400, `Invalid donation amount (minimum ${minAmount} ${ACTIVE_CURRENCY.code})`, `invalid amount ${amount}`);
      }

      let tStep = Date.now();
      const store = await getNextStore();
      timings.store_ms = Date.now() - tStep;
      if (!store) {
        return fail(503, 'No active stores available', 'no active store');
      }

      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      const targetSlug = req.body.campaign || ACTIVE_CAMPAIGN;
      const campaign = loadCampaignFromFile(targetSlug);
      const campaignHost = req.get('host') || '';
      const campaignProto = req.protocol || 'https';
      const campaignOrigin = `${campaignProto}://${campaignHost}`;
      const rawImage = campaign?.images?.[0]?.thumb || campaign?.images?.[0]?.url || null;
      const absoluteImage = rawImage && rawImage.startsWith('/') ? `${campaignOrigin}${rawImage}` : rawImage;

      const campaignDisplay = campaign ? {
        title: campaign.title,
        organizer: campaign.organizer?.name,
        image: absoluteImage,
        raised: campaign.raised || 0,
        goal: campaign.goal || 0,
        donorCount: campaign.donorCount || 0,
        beneficiary: campaign.beneficiary || (campaign.title || '').replace(/^(Help|Aidez|Ajude|Aiuta|Pomóż|Ayuda)\s+/i, '').split(/\s+(Fight|à|a|contro|walczyć|luchar)/i)[0].trim()
      } : {};

      const pixelConfig = getTrackingConfig();
      const { getDefaultAbVariant } = require('../lib/ab-testing');
      const variant = tracking?.variant || req.cookies?._ab_variant || getDefaultAbVariant();
      const isSanctuary = targetSlug === 'sanctuary-defense-408';
      const enrichedTracking = {
        ...(tracking || {}),
        variant,
        abSid: tracking?.abSid || req.cookies?._ab_sid || null,
        campaignDisplay,
        template: campaign?.template || tracking?.template || (isSanctuary ? 'petition2' : 'standard'),
        causeType: isSanctuary ? 'animal-welfare' : 'medical',
        theme: isSanctuary ? 'sanctuary' : 'default',
        cadence: tracking?.cadence || (isSanctuary ? 'monthly' : 'once'),
        emailTemplate: isSanctuary ? 'sanctuary' : 'default',
        signer: req.body.donorInfo || {},
        metaPixelId: pixelConfig.fbPixelId || null,
        tiktokPixelId: pixelConfig.tiktokPixelId || null,
        clientLocation: clientLocation || clientInfo.clientLocation || null,
        campaignOrigin
      };

      // The campaign's visitor id + market go to the store, so both services log the same donor id.
      const { visitor } = getOrCreateVisitor(clientInfo.ipAddress, enrichedTracking.clientLocation);
      // Device is stamped here so later journey lines can carry it. The source URL is only known
      // further down (resolvedSourceUrl is declared inside the later /api/track branch), so it is
      // not referenced here — doing that threw "Cannot access before initialization" on every
      // Donate tap after the 2026-11-29 18:19 deploy.
      visitor.deviceType = deviceLabel(clientInfo.userAgent);
      enrichedTracking.visitorId = visitor.id;
      enrichedTracking.market = JourneyLog.market;

      const resolvedEmail = donorEmail || req.body.donorInfo?.email || null;
      const targetCurrency = req.body.currency || campaign?.currency || (isSanctuary ? 'USD' : ACTIVE_CURRENCY.code);
      const targetLanguage = req.body.language || campaign?.language || (isSanctuary ? 'en' : ctx.DEFAULT_LANGUAGE);

      tStep = Date.now();
      const session = await createDonationToken({
        token,
        amount: parseFloat(amount),
        currency: targetCurrency,
        campaignSlug: targetSlug,
        storeId: store.id,
        language: targetLanguage,
        tipAmount: parseFloat(tip),
        isAnonymous,
        donorEmail: resolvedEmail,
        tracking: enrichedTracking,
        ipAddress: clientInfo.ipAddress,
        userAgent: clientInfo.userAgent,
        expiresAt
      });

      timings.token_ms = Date.now() - tStep;
      if (!session) {
        return fail(503, 'Failed to initialize donation', 'checkout session not saved (Supabase)');
      }

      const tipNum = parseFloat(tip) || 0;
      const abTag = variant === 'variant_b' ? '[B]' : '[A]';
      const creativeTag = enrichedTracking.utm_content ? ` [${enrichedTracking.utm_content}]` : '';
      JourneyLog.paymentEvent(visitor, 'redirect_initiated',
        `${abTag}${creativeTag} ${fmtCurrency(amount)}${tipNum > 0 ? ' + ' + fmtCurrency(tipNum) + ' tip' : ''} → ${String(store.domain).replace(/^www\./, '')}`);

      logFunnelEvent({
        campaignSlug: enrichedTracking.campaignSlug || ACTIVE_CAMPAIGN,
        eventType: 'Redirect',
        visitor,
        amount,
        currency: ACTIVE_CURRENCY.code,
        cadence: enrichedTracking.cadence,
        storeDomain: store.domain,
        eventId: enrichedTracking.eventId,
        deviceType: deviceLabel(clientInfo.userAgent),
        extra: Object.assign({
          ms: Date.now() - t0,
          cta: tracking?.ctaSource || null,
          lp: tracking?.lpMetrics || null,
          variant,
          utm_content: enrichedTracking.utm_content || null,
          utm_campaign: enrichedTracking.utm_campaign || null,
          utm_source: enrichedTracking.utm_source || null,
          utm_medium: enrichedTracking.utm_medium || null
        }, timings)
      });
      JourneyLog.initDonation(visitor.id, Date.now() - t0, null);

      try {
        const { recordEngagementEvent } = require('../lib/ab-testing');
        recordEngagementEvent(variant, 'checkout_initiated', {
          amount,
          tip,
          utm_content: enrichedTracking.utm_content || null,
          utm_campaign: enrichedTracking.utm_campaign || null
        }, clientInfo.ipAddress, req);
      } catch (_) {}

      const storeBase = process.env.DEV_STORE_URL || `https://${store.domain}`;
      const redirectUrl = `${storeBase}/s/${token}`;
      res.json({ redirectUrl });
    } catch (error) {
      console.error('Init donation error:', error);
      fail(500, 'Failed to initialize donation', `exception: ${String(error && error.message || error).slice(0, 120)}`);
    }
  });

  router.post('/api/payment-callback', async (req, res) => {
    const { secret, tokenId, paymentData } = req.body;

    if (secret !== CALLBACK_SECRET) {
      console.warn(`[payment-callback] 403 secret mismatch tokenId=${tokenId} from=${req.ip} amount=${paymentData?.amount} store=${paymentData?.storeDomain}`);
      return res.status(403).json({ error: 'Invalid callback secret' });
    }

    res.json({ success: true });

    setImmediate(async () => {
      try {
        if (!paymentData) return;

        const tracking = paymentData.tracking || {};
        const abVariant = tracking.variant || 'control';
        const abExtra = {
          variant: abVariant,
          utm_content: tracking.utm_content || null,
          utm_campaign: tracking.utm_campaign || null,
          tip: paymentData.tip != null ? Number(paymentData.tip) : null,
          total: paymentData.totalAmount != null ? Number(paymentData.totalAmount) : null,
          method: paymentData.walletType || paymentData.paymentMethodType || null
        };
        try {
          const { recordConversion } = require('../lib/ab-testing');
          recordConversion({
            variant: abVariant,
            amount: paymentData.amount,
            currency: paymentData.currency,
            campaignSlug: tracking.campaignSlug || ACTIVE_CAMPAIGN,
            ip: paymentData.ipAddress || null,
            sid: tracking.abSid || null,
            utmContent: tracking.utm_content || null
          });
        } catch (_) {}

        if (!isTrackingEnabled()) return;
        const sourceUrl = tracking.sourceUrl || '';

        if (!hostMatches(sourceUrl, req)) {
          console.warn(`[payment-callback] Skipping CAPI: sourceUrl host mismatch (src=${sourceUrl}, self=${req.get('host')})`);
          const { visitor } = getOrCreateVisitor(paymentData?.ipAddress || 'unknown', tracking.clientLocation || null);
          JourneyLog.purchase(visitor, { amount: paymentData?.amount, tip: paymentData?.tip, total: paymentData?.totalAmount, store: paymentData?.storeDomain, name: paymentData?.cardHolderName }, { meta: 'SKIP(host)', tiktok: 'SKIP(host)' });
          logFunnelEvent({ campaignSlug: ACTIVE_CAMPAIGN, eventType: 'Purchase', visitor, amount: paymentData.amount, currency: paymentData.currency, cadence: tracking.cadence, storeDomain: paymentData.storeDomain, capiStatus: { meta: 'SKIP(host)', tiktok: 'SKIP(host)' }, extra: abExtra });
          return;
        }

        if (!tracking.eventId) {
          console.error(`[payment-callback] Missing tracking.eventId for token ${tokenId}; CAPI Purchase skipped to avoid dedup break.`);
          const { visitor } = getOrCreateVisitor(paymentData?.ipAddress || 'unknown', tracking.clientLocation || null);
          JourneyLog.purchase(visitor, { amount: paymentData?.amount, tip: paymentData?.tip, total: paymentData?.totalAmount, store: paymentData?.storeDomain, name: paymentData?.cardHolderName }, { meta: 'SKIP(no-eid)', tiktok: 'SKIP(no-eid)' });
          logFunnelEvent({ campaignSlug: ACTIVE_CAMPAIGN, eventType: 'Purchase', visitor, amount: paymentData.amount, currency: paymentData.currency, cadence: tracking.cadence, storeDomain: paymentData.storeDomain, capiStatus: { meta: 'SKIP(no-eid)', tiktok: 'SKIP(no-eid)' }, extra: abExtra });
          return;
        }

        const clientInfo = {
          ipAddress: paymentData.ipAddress || 'unknown',
          userAgent: paymentData.userAgent || 'unknown',
          clientLocation: tracking.clientLocation || null
        };

        const trackingData = {
          eventId: tracking.eventId,
          sourceUrl,
          fbp: tracking.fbp || null,
          fbc: tracking.fbc || (tracking.fbclid ? `fb.1.${Date.now()}.${tracking.fbclid}` : null), // cookie missed; rebuild from the click id
          ttp: tracking.ttp || null,
          ttclid: tracking.ttclid || null
        };

        let capiResult = { meta: '-', tiktok: '-' };
        try {
          capiResult = await trackPurchase({
            amount: paymentData.totalAmount ?? paymentData.amount, // donation + tip
            currency: paymentData.currency,
            donationType: tracking.cadence === 'monthly' ? 'monthly' : 'one-time',
            campaignSlug: tracking.campaignSlug || ACTIVE_CAMPAIGN,
            captureId: paymentData.stripeChargeId,
            cardHolderName: paymentData.cardHolderName,
            donorNameReal: paymentData.donorNameReal,
            donorEmail: paymentData.donorEmail,
            donorPhone: paymentData.donorPhone || null,
            donorPostalCode: paymentData.donorPostalCode || null,
            donorBillingCountry: paymentData.donorBillingCountry || null,
            customerId: paymentData.customerId,
            eventTime: paymentData.eventTime || undefined
          }, trackingData, clientInfo);
        } catch (err) {
          console.error('CAPI tracking error (non-critical):', err.message);
        }

        const { visitor } = getOrCreateVisitor(paymentData?.ipAddress || 'unknown', tracking.clientLocation || null);
        JourneyLog.purchase(
          tracking.visitorId ? { ...visitor, id: tracking.visitorId } : visitor, // same id as the store's log lines
          { amount: paymentData?.amount, tip: paymentData?.tip, total: paymentData?.totalAmount, store: paymentData?.storeDomain, name: paymentData?.cardHolderName },
          capiResult
        );
        JourneyLog.paymentEvent(
          tracking.visitorId ? { ...visitor, id: tracking.visitorId } : visitor,
          'ab_converted',
          `[${abVariant === 'variant_b' ? 'B' : 'A'}]${tracking.utm_content ? ' [' + tracking.utm_content + ']' : ''} ${fmtCurrency(paymentData?.amount, paymentData?.currency)}${paymentData?.tip > 0 ? ' + ' + fmtCurrency(paymentData.tip, paymentData?.currency) + ' tip' : ''}${abExtra.method ? ' · ' + abExtra.method : ''}`,
          capiResult
        );

        logFunnelEvent({
          campaignSlug: tracking.campaignSlug || ACTIVE_CAMPAIGN,
          eventType: 'Purchase',
          visitor: tracking.visitorId ? { ...visitor, id: tracking.visitorId } : visitor, // the id the funnel started with, not an IP lookup
          amount: paymentData.amount,
          currency: paymentData.currency,
          cadence: tracking.cadence,
          storeDomain: paymentData.storeDomain,
          eventId: tracking.eventId,
          capiStatus: capiResult,
          extra: abExtra
        });
      } catch (error) {
        console.error('Payment callback async error:', error);
      }
    });
  });

  // Store → campaign: donor accepted the post-donation monthly upsell (store/routes/stripe.js).
  router.post('/api/subscription-callback', async (req, res) => {
    const { secret, subscription, donor = {}, tracking = {} } = req.body || {};
    if (secret !== CALLBACK_SECRET) return res.status(403).json({ error: 'Invalid callback secret' });
    if (!subscription || !subscription.id) return res.status(400).json({ error: 'Missing subscription' });
    res.json({ success: true });

    setImmediate(async () => {
      try {
        const { visitor } = getOrCreateVisitor(donor.ipAddress || 'unknown', tracking.clientLocation || null);
        const label = `${fmtCurrency(subscription.monthly)}/month · first charge in 30 days`;
        let capiStatus = { meta: '-', tiktok: '-' };
        if (isTrackingEnabled() && subscription.livemode !== false && tracking.sourceUrl) {
          capiStatus = await trackSubscribe(subscription, donor, tracking, {
            ipAddress: donor.ipAddress || 'unknown',
            userAgent: donor.userAgent || 'unknown',
            clientLocation: tracking.clientLocation || null
          });
        }
        JourneyLog.paymentEvent(tracking.visitorId ? { ...visitor, id: tracking.visitorId } : visitor, 'subscribed', label, capiStatus);
        logFunnelEvent({
          campaignSlug: subscription.campaign || ACTIVE_CAMPAIGN,
          eventType: 'Subscribe',
          visitor,
          amount: subscription.monthly,
          currency: subscription.currency,
          cadence: 'monthly',
          eventId: `Subscribe_${subscription.id}`,
          capiStatus
        });
      } catch (err) {
        console.error('Subscription callback async error:', err.message);
      }
    });
  });

  router.post('/api/track', async (req, res) => {
    if (!isTrackingEnabled()) {
      return res.json({ success: true, message: 'Tracking not configured' });
    }

    const { event, eventId, sourceUrl, cookies, clientLocation, data, storeProxy } = req.body;

    const isTrustedStore = storeProxy && storeProxy.secret === CALLBACK_SECRET;

    const defaultClientInfo = getClientInfo(req);
    const clientInfo = isTrustedStore
      ? {
          ipAddress: storeProxy.ipAddress || defaultClientInfo.ipAddress,
          userAgent: storeProxy.userAgent || defaultClientInfo.userAgent,
          referer: defaultClientInfo.referer,
          clientLocation: clientLocation || defaultClientInfo.clientLocation
        }
      : defaultClientInfo;

    if (!isTrustedStore && !hostMatches(sourceUrl, req)) {
      console.warn(`[/api/track] Cross-host event rejected: ${event} src=${sourceUrl} self=${req.get('host')}`);
      return res.status(403).json({ success: false, error: 'Host mismatch' });
    }

    const { visitor } = getOrCreateVisitor(clientInfo.ipAddress, clientInfo.clientLocation);

    const userData = {
      email: isTrustedStore ? (storeProxy.email || null) : null,
      emailHash: data?.emailHash || null,
      fbp: cookies?.fbp || null,
      fbc: cookies?.fbc || null,
      ttp: cookies?.ttp || null,
      ttclid: cookies?.ttclid || null,
      externalId: null
    };

    const resolvedSourceUrl = sourceUrl || `${req.protocol}://${req.get('host')}/`;

    // Stamped on create only, so every later line for this visitor carries the device even
    // though /api/track has no per-event device argument.
    if (!visitor.deviceType) visitor.deviceType = deviceLabel(clientInfo.userAgent);
    if (!visitor.sourceUrl) visitor.sourceUrl = resolvedSourceUrl;

    const eventData = {
      eventId,
      sourceUrl: resolvedSourceUrl,
      value: data?.value,
      currency: data?.currency || ACTIVE_CURRENCY.code,
      contentName: data?.contentName,
      contentType: data?.contentType
    };

    try {
      if (event === 'PageView') {
        // TikTok skips PageView (see lib/tracking/index.js) and returns null there, so the
        // status is never a real send. Only reconcile to CAPI where a pixel is configured,
        // otherwise using it would just mark every view '✗'. A plain GET on a link-preview
        // fetcher still gets intent forwarded as 2 PageView events; Meta dedups on event_id
        // and reconciles only the attributed one, so this is cheap and accurate.
        const hasPixel = Boolean((process.env.FB_PIXEL_ID || '').trim());
        const capiStatus = hasPixel
          ? await trackEvent(event, eventData, userData, clientInfo)
          : { meta: null, tiktok: null };

        logFunnelEvent({
          campaignSlug: ACTIVE_CAMPAIGN,
          eventType: 'PageView',
          visitor,
          eventId,
          capiStatus,
          sourceUrl: resolvedSourceUrl,
          deviceType: parseUserAgent(clientInfo.userAgent).deviceType
        });

        // The stdout journal is the only place the CAPI result for a view is visible; persist it
        // too, or a DB reader sees a session with no page-view and no tracking status at all.
        // newVisitor (not ViewContent) is now the visit line, since pages no longer send ViewContent.
        JourneyLog.newVisitor(visitor, resolvedSourceUrl, capiStatus);

        return res.json({ success: true, capi: capiStatus });
      }

      const capiStatus = await trackEvent(event, eventData, userData, clientInfo);

      if (event === 'ViewContent') {
        // Only reached when a page still sends ViewContent; visit lines come from the PageView branch.
      } else {
        const eventMessages = {
          'Lead': 'Petition signed',
          'AddToCart': 'Opened donation modal',
          'InitiateCheckout': `Started checkout (${fmtCurrency(data?.value || '?')})`,
          'AddPaymentInfo': 'Entering payment details',
          'Purchase': 'Completed donation'
        };
        JourneyLog.event(visitor, event, eventMessages[event] || event, capiStatus);
      }

      if (event === 'ViewContent') {
        JourneyLog.newVisitor(visitor, resolvedSourceUrl, capiStatus);
      }

      logFunnelEvent({
        campaignSlug: ACTIVE_CAMPAIGN, // contentName is 'One-time Donation' on checkout events, not a slug
        eventType: event,
        visitor,
        amount: data?.value,
        currency: data?.currency || ACTIVE_CURRENCY.code,
        eventId,
        capiStatus,
        sourceUrl: resolvedSourceUrl
      });

      res.json({ success: true });
    } catch (error) {
      res.json({ success: false, error: error.message });
    }
  });

  // Campaign-page browser errors (public/js/page-monitor.js): JS errors, failed Donate taps, failed resources.
  router.post('/api/client/error', express.text({ type: '*/*', limit: '4kb' }), (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const kind = String(body?.kind || 'js').replace(/[^\w]/g, '').slice(0, 20);
    const msg = String(body?.msg || '').replace(/\s+/g, ' ').slice(0, 200);
    if (!msg) return res.status(204).end();
    const clientInfo = getClientInfo(req);
    const { visitor } = getOrCreateVisitor(clientInfo.ipAddress, clientInfo.clientLocation);
    const device = deviceLabel(clientInfo.userAgent);
    const src = String(body.src || '').replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '').slice(0, 80);
    const sig = `${kind}|${msg.replace(/\d+/g, '#')}|${src}`;
    JourneyLog.clientError(visitor.id, sig, `${kind}: ${msg}${body.code ? ' [' + String(body.code).slice(0, 40) + ']' : ''}${src ? ' · ' + src + (body.line ? ':' + Number(body.line) : '') : ''} · ${device}`);
    logFunnelEvent({ campaignSlug: ACTIVE_CAMPAIGN, eventType: 'Page_Error', visitor, deviceType: device,
      extra: { kind, msg, code: String(body.code || '').slice(0, 40) || null, src: src || null, line: Number(body.line) || null, secs: Number(body.secs) || 0, ms: Number(body.ms) || null } });
    res.status(204).end();
  });

  router.post('/api/track/payment-event', (req, res) => {
    const clientInfo = getClientInfo(req);
    const { eventType, details, amount, paymentMethod, clientLocation } = req.body;

    const { visitor } = getOrCreateVisitor(clientInfo.ipAddress, clientLocation);

    let detailStr = details || '';
    if (amount) {
      detailStr = `${fmtCurrency(amount)}${paymentMethod ? ` via ${paymentMethod}` : ''}${details ? ` - ${details}` : ''}`;
    }

    JourneyLog.paymentEvent(visitor, eventType, detailStr);

    logFunnelEvent({
      campaignSlug: ACTIVE_CAMPAIGN,
      eventType: `PaymentEvent_${eventType}`,
      visitor,
      amount,
      currency: ACTIVE_CURRENCY.code,
      extra: { paymentMethod, details }
    });

    res.json({ success: true });
  });

  return router;
};
