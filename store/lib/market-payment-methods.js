'use strict';

// Per-market Stripe Payment Method Configurations on the shared store (`larkwell-home`, acct_1Ty71BPVhtoQGoBJ).
// Keeps every market scoped to its exact local rail + Card + Apple Pay + Google Pay + Link (and Cartes Bancaires),
// with zero foreign bank leakage and zero BNPL clutter. Only applied for `larkwell-home` (or via STRIPE_PMC_MAP env).
const LARKWELL_PMC_IDS = {
  intl: 'pmc_1UlRIVPVhtoQGoBJJAIeTQP9',        // card, apple_pay, google_pay, link, cartes_bancaires
  pt: 'pmc_1UlRIWPVhtoQGoBJVhHBwaYw',          // + mb_way
  it: 'pmc_1UlRIWPVhtoQGoBJ7MVwaXUV',          // + satispay (redirect)
  pl: 'pmc_1UlRIWPVhtoQGoBJSbdoXY5q',          // + blik (PLN, in-page 6-digit code)
  be: 'pmc_1UlRIXPVhtoQGoBJF4r3sfUM',          // + bancontact (redirect)
  at: 'pmc_1UlRIXPVhtoQGoBJ4IvJryOQ',          // + eps (redirect)
};

function loadPmcIds(storeId) {
  if (process.env.STRIPE_PMC_MAP) {
    try {
      const parsed = JSON.parse(process.env.STRIPE_PMC_MAP);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {}
  }
  const normalizedStore = String(storeId || process.env.STORE_ID || '').trim().toLowerCase();
  if (!normalizedStore || normalizedStore === 'larkwell-home') {
    return LARKWELL_PMC_IDS;
  }
  return null;
}

function resolveMarketStripeConfig({ ref, currency, storeId } = {}) {
  const slug = String(ref || '').trim().toLowerCase();
  const cur = String(currency || 'EUR').trim().toUpperCase();
  const pmcIds = loadPmcIds(storeId);

  let profile = 'intl';
  let allowRedirects = 'never';

  if (slug === 'glioblastoma-mariana') {
    profile = 'pt';
    allowRedirects = 'never';
  } else if (slug === 'glioblastoma-serafina') {
    profile = 'it';
    allowRedirects = 'always';
  } else if (slug === 'glejak-natalia' || cur === 'PLN') {
    profile = 'pl';
    allowRedirects = 'never';
  } else if (slug === 'glioblastome-claire' || slug === 'glioblastoma-claire') {
    profile = 'be';
    allowRedirects = 'always';
  } else if (slug === 'glioblastom-anna' || slug === 'glioblastoma-anna') {
    profile = 'at';
    allowRedirects = 'always';
  }

  return {
    profile,
    pmcId: pmcIds ? (pmcIds[profile] || pmcIds.intl || null) : null,
    allowRedirects,
  };
}

module.exports = {
  LARKWELL_PMC_IDS,
  resolveMarketStripeConfig,
};
