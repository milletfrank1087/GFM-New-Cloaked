const crypto = require('crypto');
const { sendMetaEvent } = require('./meta');
const { sendTikTokEvent } = require('./tiktok');
const { sanitizeContentName, sanitizeContentType } = require('./contentName');

function getConfig() {
  return {
    TRACKING_ENABLED: process.env.TRACKING_ENABLED === 'true',
    FB_PIXEL_ID: process.env.FB_PIXEL_ID,
    FB_ACCESS_TOKEN: process.env.FB_ACCESS_TOKEN,
    TIKTOK_PIXEL_ID: process.env.TIKTOK_PIXEL_ID,
    TIKTOK_ACCESS_TOKEN: process.env.TIKTOK_ACCESS_TOKEN
  };
}

function hashSHA256(value) {
  if (!value) return null;
  const normalized = String(value).toLowerCase().trim();
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function parseName(fullName) {
  if (!fullName) return { firstName: null, lastName: null };
  const parts = fullName.trim().split(/\s+/);
  if (parts.length === 0) return { firstName: null, lastName: null };
  if (parts.length === 1) return { firstName: parts[0], lastName: null };
  return {
    firstName: parts[0],
    lastName: parts[parts.length - 1]
  };
}

const helpers = { getConfig, hashSHA256 };

const EVENT_MAP = {
  PageView: { meta: 'PageView', tiktok: 'Pageview' },
  ViewContent: { meta: 'ViewContent', tiktok: 'ViewContent' },
  Lead: { meta: 'Lead', tiktok: 'SubmitForm' },
  AddToCart: { meta: 'AddToCart', tiktok: 'AddToCart' },
  InitiateCheckout: { meta: 'InitiateCheckout', tiktok: 'InitiateCheckout' },
  AddPaymentInfo: { meta: 'AddPaymentInfo', tiktok: 'AddPaymentInfo' },
  Purchase: { meta: 'Purchase', tiktok: 'CompletePayment' },
  Subscribe: { meta: 'Subscribe', tiktok: 'Subscribe' }
};

async function trackEvent(eventName, eventData, userData, clientInfo) {
  const mapping = EVENT_MAP[eventName];
  if (!mapping) {
    console.warn(`Unknown event: ${eventName}`);
    return { meta: null, tiktok: null };
  }

  const metaCustomData = {};
  const tiktokProperties = {};

  if (eventData.value !== undefined) {
    metaCustomData.value = eventData.value;
    metaCustomData.currency = eventData.currency || 'EUR';
    tiktokProperties.value = eventData.value;
    tiktokProperties.currency = eventData.currency || 'EUR';
  }

  // Meta Business Tools Terms: content_name must not carry health information.
  // Sanitize at the single choke point so browser, server and CAPI all agree.
  if (eventData.contentName) {
    const safeName = sanitizeContentName(eventData.contentName);
    metaCustomData.content_name = safeName;
    metaCustomData.content_ids = [safeName];
  }

  if (eventData.contentType) {
    metaCustomData.content_type = sanitizeContentType(eventData.contentType);
  }

  tiktokProperties.content_type = 'product';
  tiktokProperties.content_id = eventData.contentId || 'donation';
  tiktokProperties.contents = [{
    content_id: eventData.contentId || 'donation',
    content_type: 'product',
    content_name: sanitizeContentName(eventData.contentName) || 'Donation',
    quantity: 1,
    price: eventData.value || 0
  }];

  if (eventData.orderId) {
    metaCustomData.order_id = eventData.orderId;
  }

  const metaEventData = {
    eventId: eventData.eventId,
    sourceUrl: eventData.sourceUrl,
    eventTime: eventData.eventTime,
    customData: Object.keys(metaCustomData).length > 0 ? metaCustomData : undefined
  };

  const tiktokEventData = {
    eventId: eventData.eventId,
    sourceUrl: eventData.sourceUrl,
    eventTime: eventData.eventTime,
    properties: Object.keys(tiktokProperties).length > 0 ? tiktokProperties : undefined
  };

  const tiktokPromise = eventName === 'PageView' 
    ? Promise.resolve(null)
    : sendTikTokEvent(mapping.tiktok, tiktokEventData, userData, clientInfo, helpers);

  const [metaResult, tiktokResult] = await Promise.all([
    sendMetaEvent(mapping.meta, metaEventData, userData, clientInfo, helpers),
    tiktokPromise
  ]);

  return { 
    meta: metaResult?.events_received ? '✓' : '✗',
    tiktok: eventName === 'PageView' ? '-' : (tiktokResult?.code === 0 ? '✓' : '✗'),
    rawMeta: metaResult,
    rawTiktok: tiktokResult
  };
}

async function trackPurchase(paymentData, trackingData, clientInfo) {
  if (!trackingData || !trackingData.eventId) {
    throw new Error('trackPurchase requires trackingData.eventId for dedup integrity');
  }
  if (!trackingData.sourceUrl) {
    throw new Error('trackPurchase requires trackingData.sourceUrl');
  }

  const { firstName, lastName } = parseName(paymentData.cardHolderName || paymentData.donorNameReal);

  const userData = {
    email: paymentData.donorEmail || paymentData.payerEmail || null,
    phone: paymentData.donorPhone || null,
    postalCode: paymentData.donorPostalCode || null,
    country: paymentData.donorBillingCountry || null,
    firstName: firstName,
    lastName: lastName,
    externalId: paymentData.customerId || null,
    fbp: trackingData.fbp || null,
    fbc: trackingData.fbc || null,
    ttp: trackingData.ttp || null,
    ttclid: trackingData.ttclid || null
  };

  const eventData = {
    eventId: trackingData.eventId,
    sourceUrl: trackingData.sourceUrl,
    eventTime: paymentData.eventTime,
    value: paymentData.amount,
    currency: paymentData.currency || 'EUR',
    contentName: paymentData.campaignSlug
      ? sanitizeContentName(paymentData.campaignSlug)
      : `${paymentData.donationType === 'monthly' ? 'Monthly' : 'One-time'} Donation`,
    contentType: 'product',
    orderId: paymentData.captureId
  };

  return trackEvent('Purchase', eventData, userData, clientInfo);
}

// Monthly gift accepted on the post-donation upsell. Server-side only (the checkout domain can't
// fire the pixel); value = monthly amount. Renewals are not sent: they aren't new ad conversions.
async function trackSubscribe(sub, donor, trackingData, clientInfo) {
  const { firstName, lastName } = parseName(donor.name);
  const userData = {
    email: donor.email || null,
    firstName,
    lastName,
    externalId: sub.id,
    fbp: trackingData.fbp || null,
    fbc: trackingData.fbc || (trackingData.fbclid ? `fb.1.${Date.now()}.${trackingData.fbclid}` : null),
    ttp: trackingData.ttp || null,
    ttclid: trackingData.ttclid || null
  };
  const eventData = {
    eventId: `Subscribe_${sub.id}`,
    sourceUrl: trackingData.sourceUrl,
    value: sub.monthly,
    currency: sub.currency || 'EUR',
    contentName: sub.campaign
      ? sanitizeContentName(sub.campaign)
      : 'Monthly Donation',
    contentType: 'product',
    orderId: sub.id
  };
  return trackEvent('Subscribe', eventData, userData, clientInfo);
}

function getTrackingConfig() {
  const { TRACKING_ENABLED, FB_PIXEL_ID, TIKTOK_PIXEL_ID } = getConfig();
  return {
    fbPixelId: TRACKING_ENABLED ? (FB_PIXEL_ID || null) : null,
    tiktokPixelId: TRACKING_ENABLED ? (TIKTOK_PIXEL_ID || null) : null,
    enabled: TRACKING_ENABLED && !!(FB_PIXEL_ID || TIKTOK_PIXEL_ID)
  };
}

function isTrackingEnabled() {
  const { TRACKING_ENABLED, FB_PIXEL_ID, TIKTOK_PIXEL_ID } = getConfig();
  return TRACKING_ENABLED && !!(FB_PIXEL_ID || TIKTOK_PIXEL_ID);
}

module.exports = {
  trackEvent,
  trackPurchase,
  trackSubscribe,
  getTrackingConfig,
  isTrackingEnabled
};
