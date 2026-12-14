'use strict';

const fs = require('fs');
const path = require('path');
const { isZeroDwellDesktopBot } = require('./bot-filter');

const KNOWN_MARKETS = [
  { slug: 'glioblastoma-grace', label: 'UK · Grace (GBP)', currency: 'GBP' },
  { slug: 'glioblastoma-mariana', label: 'PT · Mariana (EUR)', currency: 'EUR' },
  { slug: 'glioblastoma-ciara', label: 'IE · Ciara (EUR)', currency: 'EUR' },
  { slug: 'glioblastoma-mia', label: 'AU · Mia (AUD)', currency: 'AUD' },
  { slug: 'glioblastoma-hannah', label: 'NZ · Hannah (NZD)', currency: 'NZD' },
  { slug: 'glioblastoma-olivia', label: 'CA · Olivia (CAD)', currency: 'CAD' },
  { slug: 'glioblastoma-lucia', label: 'ES · Lucia (EUR)', currency: 'EUR' },
  { slug: 'glioblastoma-serafina', label: 'IT · Serafina (EUR)', currency: 'EUR' },
  { slug: 'glioblastome-chloe', label: 'FR · Chloe (EUR)', currency: 'EUR' },
];

const MARKET_LABEL_MAP = Object.fromEntries(KNOWN_MARKETS.map((m) => [m.slug, m.label]));

const PRESET_BUCKETS = [
  { key: '<=5', label: '<=5', test: (a) => a <= 5 },
  { key: '10', label: '10', test: (a) => a > 5 && a <= 12 },
  { key: '15', label: '15', test: (a) => a > 12 && a <= 17 },
  { key: '20', label: '20', test: (a) => a > 17 && a <= 22 },
  { key: '25', label: '25', test: (a) => a > 22 && a <= 28 },
  { key: '30-35', label: '30-35', test: (a) => a > 28 && a <= 42 },
  { key: '50', label: '50', test: (a) => a > 42 && a <= 62 },
  { key: '75', label: '75', test: (a) => a > 62 && a <= 88 },
  { key: '100', label: '100', test: (a) => a > 88 && a <= 140 },
  { key: '150-200', label: '150-200', test: (a) => a > 140 && a <= 240 },
  { key: '250-300', label: '250-300', test: (a) => a > 240 && a <= 380 },
  { key: '500+', label: '500+', test: (a) => a > 380 },
];

function bucketForAmount(amount) {
  const n = Number(amount) || 0;
  for (const b of PRESET_BUCKETS) {
    if (b.test(n)) return b.key;
  }
  return '<=5';
}

function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z > 0 ? 1 - p : p;
}

function twoSampleWelch(samplesA, nTotalA, samplesB, nTotalB) {
  if (nTotalA < 2 || nTotalB < 2) {
    return { tStat: 0, pValue: 1, confidence: 0, isSignificant: false, winner: 'inconclusive' };
  }
  const summarize = (vals, nTotal) => {
    let sum = 0;
    let sumSq = 0;
    for (const v of vals) {
      sum += v;
      sumSq += v * v;
    }
    const mean = sum / nTotal;
    const variance = Math.max(0, (sumSq - (sum * sum) / nTotal) / (nTotal - 1));
    return { mean, variance };
  };
  const a = summarize(samplesA, nTotalA);
  const b = summarize(samplesB, nTotalB);
  const se = Math.sqrt(a.variance / nTotalA + b.variance / nTotalB);
  if (se <= 0 || !Number.isFinite(se)) {
    return { tStat: 0, pValue: 1, confidence: 0, isSignificant: false, winner: 'inconclusive' };
  }
  const t = (b.mean - a.mean) / se;
  const p = Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(t)))));
  const confidence = Math.round((1 - p) * 1000) / 10;
  const isSignificant = confidence >= 95;
  const winner = isSignificant ? (t > 0 ? 'variant_b' : 'control') : 'inconclusive';
  return {
    tStat: Math.round(t * 100) / 100,
    pValue: Math.round(p * 10000) / 10000,
    confidence,
    isSignificant,
    winner,
  };
}

function computeWinsorCap(allUsdTotals) {
  if (!Array.isArray(allUsdTotals) || allUsdTotals.length < 20) return null;
  const sorted = [...allUsdTotals].sort((a, b) => a - b);
  const idx = Math.floor(0.99 * (sorted.length - 1));
  return Math.max(250, Math.round(sorted[idx] * 100) / 100);
}

function normalizeRail(pmType, walletType) {
  const w = String(walletType || '').toLowerCase();
  const m = String(pmType || '').toLowerCase();
  if (w === 'apple_pay') return 'apple_pay';
  if (w === 'google_pay') return 'google_pay';
  if (w) return w;
  if (m === 'card' || !m) return 'card';
  return m;
}

async function fetchPaginated(queryBuilder, pageSize = 1000, maxRows = 10000) {
  const rows = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const { data, error } = await queryBuilder(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
}

function makeEmptyArm(id, name) {
  return {
    id,
    name,
    visitors: 0,
    avgStayTime: 0,
    avgActiveTime: 0,
    avgScrollDepth: 0,
    ctaRate: 0,
    checkoutOpens: 0,
    checkoutInits: 0,
    checkoutsLoaded: 0,
    amountChangeSessions: 0,
    upgradesCount: 0,
    downgradesCount: 0,
    unchangedPaidCount: 0,
    tipZeroedSessions: 0,
    tipRescuedSessions: 0,
    tipRescuedPaidCount: 0,
    payAttempts: 0,
    declinesCount: 0,
    donations: 0,
    attributedTagCount: 0,
    legacyUntaggedCount: 0,
    conversionRate: 0,
    checkoutToPaidRate: 0,
    gross: 0,
    baseUsd: 0,
    tipUsd: 0,
    stripeFees: 0,
    net: 0,
    avgDonation: 0,
    avgTotalUsd: 0,
    avgTip: 0,
    avgTipPct: 0,
    zeroTipOrders: 0,
    zeroTipRate: 0,
    revenuePerVisitor: 0,
    revenuePerCheckout: 0,
    winsorizedGrossUsd: 0,
    winsorizedRpv: 0,
    winsorizedRpc: 0,
    winsorizedAov: 0,
    rails: {
      apple_pay: { count: 0, grossUsd: 0, aovUsd: 0 },
      google_pay: { count: 0, grossUsd: 0, aovUsd: 0 },
      card: { count: 0, grossUsd: 0, aovUsd: 0 },
      other: { count: 0, grossUsd: 0, aovUsd: 0 },
    },
    presetHistogram: Object.fromEntries(PRESET_BUCKETS.map((b) => [b.key, 0])),
    ctaBreakdown: {},
    devices: { mobile: 0, desktop: 0, tablet: 0 },
    _paidTotalsUsd: [],
    _paidWinsorUsd: [],
    _paidBasesUsd: [],
    _staySum: 0,
    _activeSum: 0,
    _scrollSum: 0,
    _loadedSids: new Set(),
    _amtChangeSids: new Set(),
    _tipZeroSids: new Set(),
    _tipRescueSids: new Set(),
    _attemptSids: new Set(),
    _declineSids: new Set(),
  };
}

function getAllKnownCampaigns() {
  const result = new Map(KNOWN_MARKETS.map((m) => [m.slug, m]));
  try {
    const dir = path.join(__dirname, '..', 'campaigns');
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
          if (d && d.id && !d.archived && !result.has(d.id)) {
            result.set(d.id, { slug: d.id, label: d.title || d.id, currency: d.currency || 'USD' });
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return Array.from(result.values());
}

const DEFAULT_SPLIT_EPOCH = process.env.AB_TEST_START || '2026-12-10T14:25:00.000Z';

async function detectSplitStartISO(supabase) {
  if (process.env.AB_TEST_START) return process.env.AB_TEST_START;
  if (!supabase) return DEFAULT_SPLIT_EPOCH;
  try {
    const [{ data: fRows }, { data: vRows }] = await Promise.all([
      supabase
        .from('funnel_events')
        .select('created_at')
        .eq('event_type', 'AB_Visit')
        .contains('extra', { variant: 'variant_b' })
        .gte('created_at', DEFAULT_SPLIT_EPOCH)
        .order('created_at', { ascending: true })
        .limit(1),
      supabase
        .from('ab_visitors')
        .select('created_at')
        .eq('variant', 'variant_b')
        .eq('is_bot', false)
        .gte('created_at', DEFAULT_SPLIT_EPOCH)
        .order('created_at', { ascending: true })
        .limit(1),
    ]);
    const candidates = [fRows?.[0]?.created_at, vRows?.[0]?.created_at].filter(Boolean).sort();
    return candidates[0] || DEFAULT_SPLIT_EPOCH;
  } catch (_) {
    return DEFAULT_SPLIT_EPOCH;
  }
}

async function buildAbTestReport({
  supabase,
  fetchRates,
  convertCurrency,
  convertToBase,
  calculateDateBounds,
  calculateZScore,
  abResetTimestamp,
  getAbSeedConfig,
  VARIANT_NAMES,
  campaignSlug = null,
  dateRange = null,
  rangeKey = 'allTime',
  tzOffset = 0,
}) {
  const toUsd = (amt, cur) => {
    const n = Number(amt) || 0;
    const c = (cur || 'USD').toUpperCase();
    if (c === 'USD') return n;
    if (typeof convertCurrency === 'function') {
      return convertCurrency(n, c, 'USD', rates);
    }
    if (typeof convertToBase === 'function') {
      const eurAmt = convertToBase(n, c, rates);
      const usdPerEur = rates?.USD || 1.08;
      return eurAmt * usdPerEur;
    }
    return n;
  };
  const rates = await fetchRates();
  const splitStartedAt = await detectSplitStartISO(supabase);

  let effectiveStartISO;
  let effectiveEndISO;
  if (rangeKey === 'since_split') {
    if (splitStartedAt) {
      effectiveStartISO = splitStartedAt;
    } else {
      const todayBounds = calculateDateBounds(null, 'today', tzOffset);
      effectiveStartISO = todayBounds.startDateISO;
    }
    effectiveEndISO = new Date(Date.now() + 60_000).toISOString();
  } else {
    const bounds = calculateDateBounds(dateRange, rangeKey, tzOffset);
    let effectiveStartTime = bounds.startTime;
    if (abResetTimestamp > 0 && (!dateRange || rangeKey === 'today' || rangeKey === 'allTime')) {
      effectiveStartTime = Math.max(effectiveStartTime, abResetTimestamp);
    }
    effectiveStartISO = new Date(effectiveStartTime).toISOString();
    effectiveEndISO = bounds.endDateISO;
  }

  const filterSlug = campaignSlug && campaignSlug !== 'all' ? campaignSlug : null;

  let visitorRows = [];
  let paymentRows = [];
  let sessionRows = [];
  let funnelRows = [];

  if (supabase) {
    try {
      const buildQuery = (tbl, cols, slugCol, extraFilterFn) => (from, to) => {
        let q = supabase.from(tbl).select(cols);
        if (typeof extraFilterFn === 'function') q = extraFilterFn(q);
        q = q.gte('created_at', effectiveStartISO).lte('created_at', effectiveEndISO);
        if (filterSlug) q = q.eq(slugCol, filterSlug);
        return q.order('created_at', { ascending: false }).range(from, to);
      };

      const [vRes, pRes, sRes, fRes] = await Promise.all([
        fetchPaginated(buildQuery(
          'ab_visitors',
          'session_id, variant, campaign_slug, stay_time, active_ms, scroll_depth, checkout_opened, checkout_initiated, cta, is_mobile, device_type, user_agent, donated, bootstrap, is_bot, ip_address, created_at',
          'campaign_slug',
          (q) => q.eq('is_bot', false)
        )),
        fetchPaginated(buildQuery(
          'payments',
          'id, amount, service_fee, total_amount, stripe_fee, net_amount, currency, source_ref, user_agent, created_at, ip_address, payment_method, card_brand, stripe_response, utm_source, utm_campaign, utm_content',
          'source_ref',
          (q) => q.eq('status', 'completed')
        )),
        fetchPaginated(buildQuery(
          'checkout_sessions',
          'id, amount, service_fee, currency, source_ref, tracking, ip_address, created_at',
          'source_ref'
        )),
        fetchPaginated(buildQuery(
          'funnel_events',
          'id, created_at, campaign_slug, event_type, visitor_id, ip_address, country, amount, currency, store_domain, device_type, extra',
          'campaign_slug',
          (q) => q.in('event_type', [
            'AB_Visit',
            'Redirect',
            'Checkout_PageLoaded',
            'Checkout_Methods',
            'Checkout_AmountChanged',
            'Checkout_Attempt',
            'Checkout_Snapshot',
            'Checkout_Exit',
            'Checkout_Error',
            'Purchase',
          ])
        ), 1000, 15000),
      ]);
      visitorRows = vRes;
      paymentRows = pRes;
      sessionRows = sRes;
      funnelRows = fRes;
    } catch (e) {
      console.error('[ab-analytics] query error:', e.message);
    }
  }

  // Index lookup helpers so payments & funnel rows attribute accurately
  const sessionById = new Map();
  for (const s of sessionRows) {
    sessionById.set(s.id, s);
  }
  const funnelBySidPrefix = new Map();
  const funnelByVisitorId = new Map();
  for (const ev of funnelRows) {
    const ex = ev.extra || {};
    if (ex.session && !funnelBySidPrefix.has(ex.session)) {
      funnelBySidPrefix.set(ex.session, ev);
    }
    if (ev.visitor_id && ex.variant && !funnelByVisitorId.has(ev.visitor_id)) {
      funnelByVisitorId.set(ev.visitor_id, ev);
    }
  }

  const arms = {
    control: makeEmptyArm('control', VARIANT_NAMES.control || 'Control (Original)'),
    variant_b: makeEmptyArm('variant_b', VARIANT_NAMES.variant_b || 'Variant B (GoFundMe Tiers)'),
  };

  const marketStats = new Map();
  const ensureMarket = (slug) => {
    const key = slug || 'unknown';
    if (!marketStats.has(key)) {
      marketStats.set(key, {
        slug: key,
        label: MARKET_LABEL_MAP[key] || key,
        control: { visitors: 0, checkouts: 0, paid: 0, grossUsd: 0, baseUsd: 0, tipUsd: 0, aovUsd: 0, rpvUsd: 0, crPct: 0, _checkouts: new Set() },
        variant_b: { visitors: 0, checkouts: 0, paid: 0, grossUsd: 0, baseUsd: 0, tipUsd: 0, aovUsd: 0, rpvUsd: 0, crPct: 0, _checkouts: new Set() },
      });
    }
    return marketStats.get(key);
  };

  const creativeStats = new Map();
  const ensureCreative = (creative) => {
    const key = creative || '(direct / no utm_content)';
    if (!creativeStats.has(key)) {
      creativeStats.set(key, {
        creative: key,
        control: { visits: 0, redirects: 0, checkouts: 0, paid: 0, grossUsd: 0, baseUsd: 0, aovUsd: 0, rpvUsd: 0, crPct: 0, _checkouts: new Set(), _paidSids: new Set() },
        variant_b: { visits: 0, redirects: 0, checkouts: 0, paid: 0, grossUsd: 0, baseUsd: 0, aovUsd: 0, rpvUsd: 0, crPct: 0, _checkouts: new Set(), _paidSids: new Set() },
      });
    }
    return creativeStats.get(key);
  };

  // 1. Aggregate bootstrapped human LP visitors (excluding zero-dwell desktop scanners/bots)
  let filteredBotsCount = 0;
  for (const v of visitorRows) {
    if (isZeroDwellDesktopBot(v)) {
      filteredBotsCount += 1;
      continue;
    }
    const armKey = v.variant === 'variant_b' ? 'variant_b' : 'control';
    const arm = arms[armKey];
    const mkt = ensureMarket(v.campaign_slug)[armKey];
    const isBoot = v.bootstrap !== false;
    if (isBoot) {
      arm.visitors += 1;
      mkt.visitors += 1;
      arm._staySum += Number(v.stay_time) || 0;
      arm._activeSum += Math.round((Number(v.active_ms) || 0) / 1000);
      arm._scrollSum += Number(v.scroll_depth) || 0;
      if (v.is_mobile || v.device_type === 'mobile') arm.devices.mobile += 1;
      else if (v.device_type === 'tablet') arm.devices.tablet += 1;
      else arm.devices.desktop += 1;
    }
    if (v.checkout_opened) arm.checkoutOpens += 1;
    if (v.checkout_initiated) arm.checkoutInits += 1;
    if (v.cta) arm.ctaBreakdown[v.cta] = (arm.ctaBreakdown[v.cta] || 0) + 1;
  }

  // 2. Process funnel_events for behavioral waterfall & creative attribution
  const rescuedSids = new Set();
  const latestAmountChangeBySid = new Map();

  for (const ev of funnelRows) {
    const ex = ev.extra || {};
    const armKey = ex.variant === 'variant_b' ? 'variant_b' : 'control';
    const arm = arms[armKey];
    const sid = ex.session || ev.visitor_id || `${ev.ip_address || 'x'}_${ev.created_at}`;
    const mkt = ensureMarket(ev.campaign_slug)[armKey];
    const crName = ex.utm_content || null;

    if (ev.event_type === 'AB_Visit' && crName) {
      ensureCreative(crName)[armKey].visits += 1;
    } else if (ev.event_type === 'Redirect' && crName) {
      ensureCreative(crName)[armKey].redirects += 1;
    } else if (ev.event_type === 'Checkout_PageLoaded') {
      if (!arm._loadedSids.has(sid)) {
        arm._loadedSids.add(sid);
        arm.checkoutsLoaded += 1;
      }
      if (!mkt._checkouts.has(sid)) {
        mkt._checkouts.add(sid);
        mkt.checkouts += 1;
      }
      if (crName) {
        const cr = ensureCreative(crName)[armKey];
        if (!cr._checkouts.has(sid)) {
          cr._checkouts.add(sid);
          cr.checkouts += 1;
        }
      }
    } else if (ev.event_type === 'Checkout_AmountChanged') {
      if (ex.session && !latestAmountChangeBySid.has(ex.session)) {
        latestAmountChangeBySid.set(ex.session, ex);
      }
      arm._amtChangeSids.add(sid);
      if (ex.reason === 'tip_zero' || ex.to_tip === 0 || ex.tip_pct === 0) {
        arm._tipZeroSids.add(sid);
      }
      if (ex.rescued || /^tip_rescue_/.test(String(ex.reason || ''))) {
        arm._tipRescueSids.add(sid);
        if (ex.session) rescuedSids.add(ex.session);
      }
    } else if (ev.event_type === 'Checkout_Attempt') {
      arm._attemptSids.add(sid);
      if (ex.result === 'declined') arm._declineSids.add(sid);
    }
  }

  for (const armKey of ['control', 'variant_b']) {
    const arm = arms[armKey];
    arm.amountChangeSessions = arm._amtChangeSids.size;
    arm.tipZeroedSessions = arm._tipZeroSids.size;
    arm.tipRescuedSessions = arm._tipRescueSids.size;
    arm.payAttempts = arm._attemptSids.size;
    arm.declinesCount = arm._declineSids.size;
  }

  // 3. Attribute completed payments with explicit priority
  const attributedPayments = [];
  for (const p of paymentRows) {
    const sr = p.stripe_response || {};
    const sid = sr.sessionId || null;
    const sidPrefix = sid ? String(sid).slice(0, 12) : null;
    const sess = sid ? sessionById.get(sid) : null;
    const fMatch = (sidPrefix && funnelBySidPrefix.get(sidPrefix)) || (sr.visitorId && funnelByVisitorId.get(sr.visitorId)) || null;

    let armKey = null;
    let attributedVia = 'legacy_default';
    if (sr.abVariant === 'variant_b' || sr.abVariant === 'control') {
      armKey = sr.abVariant;
      attributedVia = 'stripe_response';
    } else if (sess?.tracking?.variant === 'variant_b' || sess?.tracking?.variant === 'control') {
      armKey = sess.tracking.variant;
      attributedVia = 'checkout_session';
    } else if (fMatch?.extra?.variant === 'variant_b' || fMatch?.extra?.variant === 'control') {
      armKey = fMatch.extra.variant;
      attributedVia = 'funnel_event';
    } else {
      armKey = 'control';
    }

    const cur = (p.currency || 'USD').toUpperCase();
    const baseOrig = Number(p.amount) || 0;
    const tipOrig = Number(p.service_fee) || 0;
    const totalOrig = Number(p.total_amount) || baseOrig + tipOrig;
    const feeOrig = Number(p.stripe_fee) || 0;
    const netOrig = Number(p.net_amount) || Math.max(0, totalOrig - feeOrig);

    const baseUsd = toUsd(baseOrig, cur);
    const tipUsd = toUsd(tipOrig, cur);
    const totalUsd = toUsd(totalOrig, cur);
    const feeUsd = toUsd(feeOrig, cur);
    const netUsd = toUsd(netOrig, cur);

    const initialAmt = sr.initialAmount != null
      ? Number(sr.initialAmount)
      : (getAbSeedConfig ? getAbSeedConfig(p.source_ref, armKey).amount : baseOrig);
    const shiftDir = baseOrig > initialAmt ? 'upgrade' : (baseOrig < initialAmt ? 'downgrade' : 'same');
    const creative = p.utm_content || sr.utmContent || sess?.tracking?.utm_content || null;
    const rail = normalizeRail(p.payment_method || sr.paymentMethodType, sr.walletType);
    const wasRescued = !!(sidPrefix && rescuedSids.has(sidPrefix));

    attributedPayments.push({
      raw: p,
      armKey,
      attributedVia,
      sid,
      sidPrefix,
      cur,
      baseOrig,
      tipOrig,
      totalOrig,
      baseUsd,
      tipUsd,
      totalUsd,
      feeUsd,
      netUsd,
      initialAmt,
      shiftDir,
      creative,
      rail,
      wasRescued,
    });
  }

  // Compute 99th-percentile Winsorization cap across pooled payments in window
  const allPaidUsd = attributedPayments.map((x) => x.totalUsd);
  const winsorCapUsd = computeWinsorCap(allPaidUsd);

  for (const item of attributedPayments) {
    const arm = arms[item.armKey];
    const mkt = ensureMarket(item.raw.source_ref)[item.armKey];
    const winTotalUsd = winsorCapUsd != null ? Math.min(item.totalUsd, winsorCapUsd) : item.totalUsd;

    arm.donations += 1;
    if (item.attributedVia === 'legacy_default') arm.legacyUntaggedCount += 1;
    else arm.attributedTagCount += 1;

    arm.baseUsd += item.baseUsd;
    arm.tipUsd += item.tipUsd;
    arm.gross += item.totalUsd;
    arm.stripeFees += item.feeUsd;
    arm.net += item.netUsd;
    arm.winsorizedGrossUsd += winTotalUsd;
    arm._paidTotalsUsd.push(item.totalUsd);
    arm._paidWinsorUsd.push(winTotalUsd);
    arm._paidBasesUsd.push(item.baseUsd);

    if (item.tipOrig <= 0) arm.zeroTipOrders += 1;
    if (item.wasRescued) arm.tipRescuedPaidCount += 1;
    if (item.shiftDir === 'upgrade') arm.upgradesCount += 1;
    else if (item.shiftDir === 'downgrade') arm.downgradesCount += 1;
    else arm.unchangedPaidCount += 1;

    const bucketKey = bucketForAmount(item.baseOrig);
    arm.presetHistogram[bucketKey] = (arm.presetHistogram[bucketKey] || 0) + 1;

    const railKey = arm.rails[item.rail] ? item.rail : 'other';
    arm.rails[railKey].count += 1;
    arm.rails[railKey].grossUsd += item.totalUsd;

    mkt.paid += 1;
    mkt.grossUsd += item.totalUsd;
    mkt.baseUsd += item.baseUsd;
    mkt.tipUsd += item.tipUsd;

    if (item.creative) {
      const cr = ensureCreative(item.creative)[item.armKey];
      cr.paid += 1;
      cr.grossUsd += item.totalUsd;
      cr.baseUsd += item.baseUsd;
    }
  }

  // Finalize per-arm ratios & averages
  for (const armKey of ['control', 'variant_b']) {
    const a = arms[armKey];
    const vDen = Math.max(0, a.visitors);
    const cDen = Math.max(0, a.checkoutsLoaded);
    const pDen = Math.max(0, a.donations);

    a.avgStayTime = vDen > 0 ? Math.round(a._staySum / vDen) : 0;
    a.avgActiveTime = vDen > 0 ? Math.round(a._activeSum / vDen) : 0;
    a.avgScrollDepth = vDen > 0 ? Math.round(a._scrollSum / vDen) : 0;
    a.ctaRate = vDen > 0 ? Math.round(((a.checkoutInits || a.checkoutOpens) / vDen) * 1000) / 10 : 0;
    a.conversionRate = vDen > 0 ? Math.round((pDen / vDen) * 1000) / 10 : 0;
    a.checkoutToPaidRate = cDen > 0 ? Math.round((pDen / cDen) * 1000) / 10 : 0;

    a.gross = Math.round(a.gross * 100) / 100;
    a.baseUsd = Math.round(a.baseUsd * 100) / 100;
    a.tipUsd = Math.round(a.tipUsd * 100) / 100;
    a.stripeFees = Math.round(a.stripeFees * 100) / 100;
    a.net = Math.round(a.net * 100) / 100;
    a.winsorizedGrossUsd = Math.round(a.winsorizedGrossUsd * 100) / 100;

    a.avgDonation = pDen > 0 ? Math.round((a.baseUsd / pDen) * 100) / 100 : 0;
    a.avgTotalUsd = pDen > 0 ? Math.round((a.gross / pDen) * 100) / 100 : 0;
    a.avgTip = pDen > 0 ? Math.round((a.tipUsd / pDen) * 100) / 100 : 0;
    a.avgTipPct = a.baseUsd > 0 ? Math.round((a.tipUsd / a.baseUsd) * 1000) / 10 : 0;
    a.zeroTipRate = pDen > 0 ? Math.round((a.zeroTipOrders / pDen) * 1000) / 10 : 0;

    a.revenuePerVisitor = vDen > 0 ? Math.round((a.gross / vDen) * 100) / 100 : 0;
    a.revenuePerCheckout = cDen > 0 ? Math.round((a.gross / cDen) * 100) / 100 : 0;
    a.winsorizedRpv = vDen > 0 ? Math.round((a.winsorizedGrossUsd / vDen) * 100) / 100 : 0;
    a.winsorizedRpc = cDen > 0 ? Math.round((a.winsorizedGrossUsd / cDen) * 100) / 100 : 0;
    a.winsorizedAov = pDen > 0 ? Math.round((a.winsorizedGrossUsd / pDen) * 100) / 100 : 0;

    for (const rk of Object.keys(a.rails)) {
      const r = a.rails[rk];
      r.grossUsd = Math.round(r.grossUsd * 100) / 100;
      r.aovUsd = r.count > 0 ? Math.round((r.grossUsd / r.count) * 100) / 100 : 0;
    }
  }

  // Statistical significance
  const crStat = calculateZScore(
    arms.control.donations,
    arms.control.visitors,
    arms.variant_b.donations,
    arms.variant_b.visitors
  );
  const rpvStat = twoSampleWelch(
    arms.control._paidWinsorUsd,
    arms.control.visitors,
    arms.variant_b._paidWinsorUsd,
    arms.variant_b.visitors
  );
  const aovStat = twoSampleWelch(
    arms.control._paidWinsorUsd,
    arms.control.donations,
    arms.variant_b._paidWinsorUsd,
    arms.variant_b.donations
  );

  // Finalize per-market and per-creative summary rows
  const byMarket = Array.from(marketStats.values())
    .map((m) => {
      for (const ak of ['control', 'variant_b']) {
        const s = m[ak];
        s.grossUsd = Math.round(s.grossUsd * 100) / 100;
        s.baseUsd = Math.round(s.baseUsd * 100) / 100;
        s.tipUsd = Math.round(s.tipUsd * 100) / 100;
        s.aovUsd = s.paid > 0 ? Math.round((s.grossUsd / s.paid) * 100) / 100 : 0;
        s.rpvUsd = s.visitors > 0 ? Math.round((s.grossUsd / s.visitors) * 100) / 100 : 0;
        s.crPct = s.visitors > 0 ? Math.round((s.paid / s.visitors) * 1000) / 10 : 0;
        delete s._checkouts;
      }
      const liftRpvPct = m.control.rpvUsd > 0
        ? Math.round(((m.variant_b.rpvUsd - m.control.rpvUsd) / m.control.rpvUsd) * 1000) / 10
        : null;
      return { ...m, liftRpvPct };
    })
    .filter((m) => (m.control.visitors + m.variant_b.visitors + m.control.paid + m.variant_b.paid + m.control.checkouts + m.variant_b.checkouts) > 0)
    .sort((a, b) => (b.control.grossUsd + b.variant_b.grossUsd) - (a.control.grossUsd + a.variant_b.grossUsd));

  const byCreative = Array.from(creativeStats.values())
    .map((c) => {
      for (const ak of ['control', 'variant_b']) {
        const s = c[ak];
        s.grossUsd = Math.round(s.grossUsd * 100) / 100;
        s.baseUsd = Math.round(s.baseUsd * 100) / 100;
        s.aovUsd = s.paid > 0 ? Math.round((s.grossUsd / s.paid) * 100) / 100 : 0;
        s.rpvUsd = s.visits > 0 ? Math.round((s.grossUsd / s.visits) * 100) / 100 : 0;
        s.crPct = s.visits > 0 ? Math.round((s.paid / s.visits) * 1000) / 10 : 0;
        delete s._checkouts;
        delete s._paidSids;
      }
      const liftRpvPct = c.control.rpvUsd > 0
        ? Math.round(((c.variant_b.rpvUsd - c.control.rpvUsd) / c.control.rpvUsd) * 1000) / 10
        : null;
      return { ...c, liftRpvPct };
    })
    .sort((a, b) => (b.control.visits + b.variant_b.visits + b.control.paid + b.variant_b.paid) - (a.control.visits + a.variant_b.visits + a.control.paid + a.variant_b.paid));

  // Build detailed chronological logs (payments + key funnel events)
  const paymentLogs = attributedPayments.slice(0, 120).map((item) => {
    const p = item.raw;
    const tipPct = item.baseOrig > 0 ? Math.round((item.tipOrig / item.baseOrig) * 1000) / 10 : 0;
    return {
      ts: p.created_at,
      kind: 'payment',
      eventType: 'Paid',
      variant: item.armKey,
      campaign: p.source_ref,
      marketLabel: MARKET_LABEL_MAP[p.source_ref] || p.source_ref,
      amount: item.baseOrig,
      tip: item.tipOrig,
      total: item.totalOrig,
      currency: item.cur,
      usdAmount: Math.round(item.totalUsd * 100) / 100,
      tipPct,
      initialAmount: item.initialAmt,
      direction: item.shiftDir,
      rescued: item.wasRescued,
      method: item.rail,
      creative: item.creative,
      attributedVia: item.attributedVia,
      session: item.sidPrefix || null,
      ip: p.ip_address || null,
      detail: `${item.attributedVia} · seed ${item.initialAmt} -> ${item.baseOrig} (${item.shiftDir})`,
    };
  });

  const eventLogs = funnelRows.slice(0, 220).map((ev) => {
    const ex = ev.extra || {};
    const armKey = ex.variant === 'variant_b' ? 'variant_b' : 'control';
    let detail = '';
    if (ev.event_type === 'Checkout_AmountChanged') {
      detail = `${ex.from_amount ?? '?'} -> ${ex.to_amount ?? ev.amount ?? '?'} | tip ${ex.from_tip ?? '?'} -> ${ex.to_tip ?? '?'} (${ex.tip_pct ?? '?'}%) | ${ex.reason || 'edit'}${ex.rescued ? ' [RESCUED]' : ''}`;
    } else if (ev.event_type === 'Checkout_Attempt') {
      detail = `${ex.result || '?'} via ${ex.method || 'card'}${ex.decline_code ? ' (' + ex.decline_code + ')' : ''} · ${ex.ms || 0}ms`;
    } else if (ev.event_type === 'Checkout_Exit' || ev.event_type === 'Checkout_Snapshot') {
      detail = `stage=${ex.stage || '?'} · amt=${ex.current_amount ?? '?'} tip=${ex.current_tip ?? '?'} · ${ex.secs || 0}s`;
    } else if (ev.event_type === 'Checkout_PageLoaded') {
      detail = `seed=${ex.init_amount ?? ev.amount ?? '?'} tip=${ex.init_tip ?? '?'} · ${ex.iab || ev.device_type || ''} · ${ex.perf_ms || 0}ms`;
    } else if (ev.event_type === 'Checkout_Methods') {
      detail = `wallets=[${(ex.wallets || []).join(',')}] express=[${(ex.express_wallets || []).join(',')}] · ${ex.ready_ms || 0}ms`;
    } else if (ev.event_type === 'Checkout_Error') {
      detail = `${ex.kind || 'err'}: ${ex.msg || ''}`;
    } else if (ev.event_type === 'Redirect') {
      detail = `cta=${ex.cta || '?'} · ${ex.ms || 0}ms`;
    } else if (ev.event_type === 'AB_Visit') {
      detail = `seed=${ex.ab_seed ?? '?'}`;
    } else if (ev.event_type === 'Purchase') {
      detail = `method=${ex.method || '?'} tip=${ex.tip ?? '?'}`;
    }

    return {
      ts: ev.created_at,
      kind: 'event',
      eventType: ev.event_type,
      variant: armKey,
      campaign: ev.campaign_slug,
      marketLabel: MARKET_LABEL_MAP[ev.campaign_slug] || ev.campaign_slug,
      amount: ev.amount != null ? Number(ev.amount) : null,
      tip: ex.to_tip != null ? Number(ex.to_tip) : (ex.tip != null ? Number(ex.tip) : null),
      total: null,
      currency: ev.currency || null,
      usdAmount: ev.amount != null ? Math.round(toUsd(Number(ev.amount), ev.currency || 'USD') * 100) / 100 : null,
      tipPct: ex.tip_pct != null ? Number(ex.tip_pct) : null,
      initialAmount: ex.initial_amount != null ? Number(ex.initial_amount) : null,
      direction: ex.direction || null,
      rescued: !!ex.rescued,
      method: ex.method || (Array.isArray(ex.express_wallets) && ex.express_wallets[0]) || null,
      creative: ex.utm_content || null,
      attributedVia: 'funnel_event',
      session: ex.session || null,
      ip: ev.ip_address || null,
      detail,
    };
  });

  const logs = [...paymentLogs, ...eventLogs]
    .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
    .slice(0, 250);

  // Strip internal scratch arrays before JSON serialization
  for (const ak of ['control', 'variant_b']) {
    const a = arms[ak];
    delete a._paidTotalsUsd;
    delete a._paidWinsorUsd;
    delete a._paidBasesUsd;
    delete a._staySum;
    delete a._activeSum;
    delete a._scrollSum;
    delete a._loadedSids;
    delete a._amtChangeSids;
    delete a._tipZeroSids;
    delete a._tipRescueSids;
    delete a._attemptSids;
    delete a._declineSids;
  }

  const totalVisitors = arms.control.visitors + arms.variant_b.visitors;
  const totalDonations = arms.control.donations + arms.variant_b.donations;
  const totalRevenue = Math.round((arms.control.gross + arms.variant_b.gross) * 100) / 100;
  const minPaidPerArm = Math.min(arms.control.donations, arms.variant_b.donations);
  const minCheckoutsPerArm = Math.min(arms.control.checkoutsLoaded, arms.variant_b.checkoutsLoaded);
  const hasMinSample = minCheckoutsPerArm >= 30 && totalDonations >= 20;
  const rpvSigGated = rpvStat.isSignificant && hasMinSample;
  const crSigGated = crStat.isSignificant && hasMinSample;

  const splitModeRaw = String(process.env.AB_SPLIT_MODE || 'variant_b_only').trim();
  const splitModeLower = splitModeRaw.toLowerCase();
  const isVariantBOnly = splitModeLower === 'variant_b_only' || splitModeLower === 'winner_b';

  return {
    variants: arms,
    winner: {
      ...crStat,
      isSignificant: crSigGated,
      rawIsSignificant: crStat.isSignificant,
      winner: crSigGated ? crStat.winner : 'inconclusive',
      rpvWinner: rpvSigGated ? rpvStat.winner : 'inconclusive',
      rpvRawWinner: rpvStat.winner,
      rpvConfidence: rpvStat.confidence,
      rpvPValue: rpvStat.pValue,
      rpvIsSignificant: rpvSigGated,
      rpvRawIsSignificant: rpvStat.isSignificant,
      hasMinSample,
      minCheckoutsPerArm,
      aovConfidence: aovStat.confidence,
      aovPValue: aovStat.pValue,
      winsorCapUsd,
      sampleTargetPerArm: 150,
      sampleProgressPct: Math.min(100, Math.round((minPaidPerArm / 150) * 100)),
      actionRecommendation: isVariantBOnly
        ? (rpvSigGated
          ? `100% Variant B (GoFundMe Tiers) live — Winsorized RPV winner at ${rpvStat.confidence}% confidence`
          : '100% Variant B (GoFundMe Tiers) live — monitoring post-rollout performance')
        : rpvSigGated
          ? `Winner on Winsorized RPV: ${rpvStat.winner === 'variant_b' ? 'Variant B (GoFundMe Tiers)' : 'Control'} at ${rpvStat.confidence}% confidence`
          : !hasMinSample
            ? `Sample gate active (${minCheckoutsPerArm}/30 checkouts/arm · ${totalDonations}/20 orders · ${minPaidPerArm}/150 target) — keep 50/50 running`
            : `Keep 50/50 split running (${minPaidPerArm}/150 orders in smaller arm; need >=95% RPV confidence)`,
    },
    splitStatus: {
      mode: splitModeRaw,
      splitStartedAt,
      taggedPayments: arms.control.attributedTagCount + arms.variant_b.attributedTagCount,
      legacyUntaggedPayments: arms.control.legacyUntaggedCount + arms.variant_b.legacyUntaggedCount,
      filteredBots: filteredBotsCount,
    },
    campaigns: getAllKnownCampaigns(),
    presetBuckets: PRESET_BUCKETS.map((b) => ({ key: b.key, label: b.label })),
    byMarket,
    byCreative,
    logs,
    totalVisitors,
    totalDonations,
    totalRevenue,
    bounds: {
      rangeKey,
      startDate: effectiveStartISO,
      endDate: effectiveEndISO,
    },
    updatedAt: new Date().toISOString(),
  };
}

module.exports = {
  buildAbTestReport,
  getAllKnownCampaigns,
  twoSampleWelch,
  computeWinsorCap,
  KNOWN_MARKETS,
  PRESET_BUCKETS,
};
