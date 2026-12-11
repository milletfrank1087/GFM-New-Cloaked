const stripeKey = document.getElementById('stripe-key')?.value;
if (!stripeKey) throw new Error('Stripe key missing');

const stripeLocale = document.getElementById('payment-locale')?.value || 'auto';
const stripePmcId = (document.getElementById('payment-pmc-id')?.value || '').trim();
const allowedPaymentMethodTypes = (document.getElementById('payment-allowed-types')?.value || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Stripe.js can fail to load (seen in Facebook's in-app browser): ensureStripe() retries before boot.
let stripe = null;

const STRIPE_LOAD_MSG = {
  it: ['Il modulo di pagamento non si è caricato.', 'Riprova'],
  pt: ['O formulário de pagamento não carregou.', 'Tentar novamente'],
  es: ['El formulario de pago no se ha cargado.', 'Reintentar'],
  fr: ["Le formulaire de paiement ne s'est pas chargé.", 'Réessayer'],
  el: ['Η φόρμα πληρωμής δεν φορτώθηκε.', 'Δοκιμάστε ξανά'],
  pl: ['Formularz płatności się nie załadował.', 'Spróbuj ponownie'],
  en: ['The payment form did not load.', 'Try again']
};

// MB WAY: the donor must approve in their banking app within ~5 min; ~25-35% expire/cancel in IABs.
const MBWAY_MSG = {
  pt: [
    'Introduza o n.º de telemóvel MB WAY e toque em Doar. Depois aprove na notificação da app MB WAY (~5 min) — ou escolha Cartão acima para concluir de imediato.',
    'Notificação MB WAY enviada — abra a app MB WAY no telemóvel e aprove o pagamento.',
    'Não recebeu a notificação ou prefere outro método?',
    'Cancelar MB WAY e pagar com Cartão'
  ],
  en: [
    'Enter your MB WAY phone number and tap Donate, then approve in your MB WAY app (~5 min) — or select Card above for instant checkout.',
    'MB WAY notification sent — open the MB WAY app on your phone and approve the payment.',
    'Did not receive the notification or prefer card?',
    'Cancel MB WAY and pay by Card'
  ]
};

function mbwayText(i) {
  const raw = stripeLocale && stripeLocale !== 'auto' ? stripeLocale : (document.documentElement.lang || navigator.language || 'en');
  const lang = String(raw).slice(0, 2).toLowerCase();
  return (MBWAY_MSG[lang] || MBWAY_MSG.en)[i];
}

// Show/hide instruction under the payment form while MB WAY is selected, with an optional escape hatch button mid-wait.
function setMbwayHint(show, text, onSwitchToCard) {
  let el = document.getElementById('mbway-hint');
  if (!show) { if (el) el.classList.add('hidden'); return; }
  if (!el) {
    const anchor = document.getElementById('payment-element');
    if (!anchor || !anchor.parentNode) return;
    el = document.createElement('div');
    el.id = 'mbway-hint';
    el.setAttribute('role', 'status');
    el.style.cssText = 'margin-top:12px;padding:12px 14px;border-radius:10px;background:#eef6ff;color:#1e3a5f;font-size:14px;line-height:1.45';
    anchor.parentNode.insertBefore(el, anchor.nextSibling);
  }
  el.textContent = '';
  const msgP = document.createElement('p');
  msgP.style.margin = '0';
  msgP.textContent = text || mbwayText(0);
  el.appendChild(msgP);
  if (typeof onSwitchToCard === 'function') {
    const promptP = document.createElement('p');
    promptP.style.cssText = 'margin:8px 0 6px;font-size:13px;color:#334155';
    promptP.textContent = mbwayText(2);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'mbway-switch-card-btn';
    btn.style.cssText = 'width:100%;min-height:40px;padding:8px 14px;border:1px solid #1e3a5f;border-radius:9999px;background:#fff;color:#1e3a5f;font-weight:700;font-size:13px;cursor:pointer';
    btn.textContent = mbwayText(3);
    btn.addEventListener('click', () => { onSwitchToCard(btn); });
    el.appendChild(promptP);
    el.appendChild(btn);
  }
  el.classList.remove('hidden');
}

function loadStripeScript() {
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://js.stripe.com/v3/?retry=' + Date.now();
    s.onload = () => resolve(typeof Stripe === 'function');
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
    setTimeout(() => resolve(typeof Stripe === 'function'), 8000);
  });
}

async function ensureStripe() {
  for (let attempt = 0; typeof Stripe !== 'function' && attempt < 2; attempt++) {
    await loadStripeScript();
  }
  if (typeof Stripe !== 'function') return false;
  stripe = Stripe(stripeKey, { locale: stripeLocale });
  return true;
}

function showStripeLoadError() {
  const lang = String(stripeLocale || 'en').slice(0, 2);
  const [msg, btn] = STRIPE_LOAD_MSG[lang] || STRIPE_LOAD_MSG.en;
  const loading = document.getElementById('payment-loading');
  if (loading) loading.classList.add('hidden');
  const errorEl = document.getElementById('payment-error');
  if (errorEl) {
    errorEl.innerHTML = '';
    const p = document.createElement('p');
    p.textContent = msg;
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = btn;
    b.className = 'mt-2 w-full rounded-lg bg-gray-900 py-2.5 text-sm font-semibold text-white';
    b.onclick = () => window.location.reload();
    errorEl.appendChild(p);
    errorEl.appendChild(b);
    errorEl.classList.remove('hidden');
  }
}

const paymentAmountUnits = parseInt(document.getElementById('payment-amount')?.value || '0', 10);
const paymentCurrency = (document.getElementById('payment-currency')?.value || 'eur').toLowerCase();
const paymentDecimals = parseInt(document.getElementById('payment-decimals')?.value || '2', 10);
const paymentDivisor = Math.pow(10, paymentDecimals);
const paymentPixelId = document.getElementById('payment-pixel-id')?.value || null;

function getPaymentValueMajor() {
  const units = parseInt(document.getElementById('payment-amount')?.value || String(paymentAmountUnits || 0), 10);
  const resolved = Number.isFinite(units) && units > 0 ? units : paymentAmountUnits;
  return resolved / paymentDivisor;
}
const localizedEmailError = document.getElementById('locale-email-error')?.value || 'Please enter a valid email address.';
const cadenceType = document.getElementById('cadence-type')?.value || 'onetime';
const isSubscriptionMode = cadenceType === 'monthly';

function applyCadenceChrome() {
  if (!isSubscriptionMode) return;
  if (document.querySelector('.sanctuary-card')) return;
  const perMonth = document.getElementById('locale-per-month')?.value || '/ month';
  const note = document.getElementById('locale-monthly-note')?.value || 'Monthly gift · cancel anytime';

  document.querySelectorAll('.text-2xl.font-bold.text-brand-primary').forEach((el) => {
    if (el.querySelector('.cadence-suffix')) return;
    const suffix = document.createElement('span');
    suffix.className = 'cadence-suffix text-sm font-semibold text-brand-primary/70 ml-1';
    suffix.textContent = perMonth;
    el.appendChild(suffix);
  });

  const submitBtn = document.getElementById('submit-payment');
  const btnText = document.getElementById('btn-text');
  if (submitBtn && submitBtn.dataset.paytext && !submitBtn.dataset.paytext.includes(perMonth)) {
    submitBtn.dataset.paytext = submitBtn.dataset.paytext + ' ' + perMonth;
  }
  if (btnText && btnText.textContent && !btnText.textContent.includes(perMonth)) {
    btnText.textContent = btnText.textContent + ' ' + perMonth;
  }

  if (!document.getElementById('cadence-checkout-note')) {
    const noteEl = document.createElement('p');
    noteEl.id = 'cadence-checkout-note';
    noteEl.className = 'text-center text-[11px] text-gray-500 mt-2';
    noteEl.textContent = note;
    if (submitBtn && submitBtn.parentNode) {
      submitBtn.insertAdjacentElement('afterend', noteEl);
    }
  }
}

let elements, paymentElement;
let confirmInFlight = false;
let pendingCheckInFlight = false;
let canceledPendingPi = null;
let settledByRecovery = false;

function savePendingPi(piId) {
  if (!piId) return;
  try { sessionStorage.setItem('checkout_pending_pi', piId); } catch (_) {}
}
function clearPendingPi() {
  try { sessionStorage.removeItem('checkout_pending_pi'); } catch (_) {}
}
function hasPendingPiFlag() {
  try {
    if (document.getElementById('has-pending-pi')?.value === '1') return true;
    return Boolean(sessionStorage.getItem('checkout_pending_pi'));
  } catch (_) {
    return document.getElementById('has-pending-pi')?.value === '1';
  }
}
// Checkout monitor (public/js/checkout-monitor.js): furthest step + timeline + browser-side errors.
const MON = window.CheckoutMonitor || { stage: function () {}, trace: function () {}, setState: function () {}, bump: function () {}, error: function () {}, attempt: function () {}, methods: function () {} };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
// Payment Element tab the donor has selected (card, apple_pay, google_pay, mb_way, ...): sent with each Pay attempt.
let selectedMethod = null;

// Which wallets this browser can show. The Payment Element doesn't expose its list, so ask Stripe directly
// (same availability rules) plus the raw browser APIs: answers "why no Google Pay in the Facebook app?".
async function detectWallets() {
  const info = { wallets: [], pr_api: typeof window.PaymentRequest === 'function', apple_session: false, wallet_check: 'ok' };
  try { info.apple_session = !!(window.ApplePaySession && window.ApplePaySession.canMakePayments()); } catch (_) {}
  try {
    // country only labels the sheet; availability doesn't depend on it.
    const pr = stripe.paymentRequest({ country: 'GB', currency: paymentCurrency, total: { label: 'Donation', amount: paymentAmountUnits || 100 } });
    const r = await Promise.race([pr.canMakePayment(), new Promise((resolve) => setTimeout(() => resolve('timeout'), 4000))]);
    if (r === 'timeout') info.wallet_check = 'timeout';
    else if (r) Object.keys(r).forEach((k) => { if (r[k]) info.wallets.push(k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())); });
  } catch (e) {
    info.wallet_check = 'error: ' + String(e && e.message || e).slice(0, 30);
  }
  return info;
}
let addPaymentInfoFired = false;
let purchaseBrowserFired = false;
let consecutiveServerFailures = 0;
let lockedUntilEpochMs = 0;
// Issuer soft declines repeat for the same card within minutes (4 of 4 retries in 1-4 min failed, Sep 30-Oct 1)
// and a quick retry can trip Radar velocity: hold the button until the card changes or 2 minutes pass.
let retryHold = false;
const RETRY_HOLD_MS = 2 * 60 * 1000;
const RETRY_HOLD_CODES = ['try_again_later', 'do_not_honor', 'generic_decline', 'transaction_not_allowed', 'card_velocity_exceeded'];
const MAX_CONSECUTIVE_FAILURES = 3;
const LONG_LOCK_MS = 60 * 1000;

function generateEventId(prefix) {
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).substring(2, 11);
}

function updateAdvancedMatching() {
  if (typeof fbq === 'undefined') return;
  const pixelId = document.getElementById('payment-pixel-id')?.value;
  if (!pixelId) return;
  const emailField = document.getElementById('billing-email');
  const typedEmail = emailField?.value?.trim() || '';
  const donorEmail = document.getElementById('payment-donor-email')?.value || '';
  const email = (typedEmail && typedEmail.includes('@')) ? typedEmail : donorEmail;
  const externalId = document.getElementById('payment-external-id')?.value || '';
  const country = (document.getElementById('payment-country')?.value || '').toLowerCase();
  const am = {};
  if (email) am.em = email.toLowerCase();
  if (externalId) am.external_id = externalId;
  if (country) am.country = country;
  if (Object.keys(am).length === 0) return;
  try { fbq('init', pixelId, am); } catch (_) {}
}

function firePurchaseBrowser() {
  if (purchaseBrowserFired) return;
  const purchaseEventId = document.getElementById('payment-event-id')?.value;
  if (!purchaseEventId) return;
  purchaseBrowserFired = true;
  updateAdvancedMatching();
  const payload = { value: getPaymentValueMajor(), currency: paymentCurrency.toUpperCase() };
  if (typeof fbq !== 'undefined') {
    try {
      fbq('track', 'Purchase', payload, { eventID: purchaseEventId });
    } catch (_) {}
  }
  if (typeof ttq !== 'undefined') {
    try {
      ttq.track('CompletePayment', { ...payload, event_id: purchaseEventId });
    } catch (_) {}
  }
}

function fireAddPaymentInfo() {
  if (addPaymentInfoFired) return;
  addPaymentInfoFired = true;
  updateAdvancedMatching();
  const eventId = generateEventId('AddPaymentInfo');
  const payload = { value: getPaymentValueMajor(), currency: paymentCurrency.toUpperCase() };
  if (typeof fbq !== 'undefined') {
    try {
      fbq('track', 'AddPaymentInfo', payload, { eventID: eventId });
    } catch (_) {}
  }
  fetch('/api/track-interaction', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'AddPaymentInfo', eventId, data: payload, sourceUrl: window.location.href })
  }).catch(function() {});
}

function showError(errorEl, message) {
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
  if (typeof errorEl.scrollIntoView === 'function') {
    errorEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

// The email field sits above the payment form, so on mobile it is off-screen when Pay is tapped.
// Bring it back into view and mark it, instead of only showing an error next to the button.
function flagEmailField(emailInput, message) {
  if (!emailInput) return;
  let hint = document.getElementById('billing-email-error');
  const box = emailInput.closest && emailInput.closest('.f');
  if (!hint) {
    hint = document.createElement('p');
    hint.id = 'billing-email-error';
    hint.style.cssText = 'color:#dc2626;font-size:12px;font-weight:600;margin:4px 0 0 2px';
    (box || emailInput).insertAdjacentElement('afterend', hint);
    emailInput.addEventListener('input', () => {
      if (!EMAIL_RE.test(emailInput.value.trim())) return;
      emailInput.style.removeProperty('border-color');
      if (box) { box.classList.remove('has-err'); box.classList.add('is-valid'); }
      hint.style.display = 'none';
    });
  }
  hint.textContent = message;
  hint.style.display = '';
  if (box) { box.classList.remove('is-valid'); box.classList.add('has-err'); }
  else emailInput.style.setProperty('border-color', '#ef4444', 'important'); // beats the template's input:focus !important
  emailInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
  setTimeout(() => emailInput.focus({ preventScroll: true }), 300);
}

function resetSubmitUI(submitBtn, spinnerEl, btnText) {
  if (submitBtn) submitBtn.disabled = Date.now() < lockedUntilEpochMs; // keep a retry hold in place
  if (spinnerEl) spinnerEl.classList.add('hidden');
  if (btnText) btnText.textContent = submitBtn?.dataset?.paytext || 'Pay';
}

function lockSubmit(submitBtn, untilEpochMs) {
  lockedUntilEpochMs = untilEpochMs;
  if (submitBtn) submitBtn.disabled = true;
  setTimeout(function () {
    if (Date.now() >= lockedUntilEpochMs && submitBtn) submitBtn.disabled = false;
  }, Math.max(0, untilEpochMs - Date.now()) + 100);
}

async function initCheckout() {
  const submitBtn = document.getElementById('submit-payment');
  const errorEl = document.getElementById('payment-error');
  const spinnerEl = document.getElementById('payment-spinner');
  const btnText = document.getElementById('btn-text');
  const emailInput = document.getElementById('billing-email');
  const nameInput = document.getElementById('billing-name');
  const loadingEl = document.getElementById('payment-loading');

  const brandPrimaryColor = document.getElementById('payment-brand-color')?.value || '#00b964';
  applyCadenceChrome();

  try {
    var isSanctuaryCheckout = document.querySelector('.sanctuary-card') !== null;
    var isV2Checkout = document.body.dataset.checkoutVersion === 'v2';
    // PT, UK, and international replica checkouts share Albert Sans + palette.
    var isPtCheckout = document.body.dataset.checkoutVersion === 'pt' || document.body.dataset.checkoutVersion === 'uk' || document.body.dataset.checkoutVersion === 'replica';
    var isPtLang = (document.documentElement.lang || '').toLowerCase().startsWith('pt');
    var checkoutFont = isSanctuaryCheckout ? "'DM Sans', sans-serif"
      : isPtCheckout ? "'Albert Sans', system-ui, sans-serif"
      : isV2Checkout ? "'Plus Jakarta Sans', system-ui, sans-serif"
      : 'Inter, system-ui, -apple-system, sans-serif';
    var checkoutRadius = isSanctuaryCheckout ? '6px' : isPtCheckout ? '12px' : isV2Checkout ? '10px' : '8px';

    var elementsMode = isSanctuaryCheckout ? 'payment' : (isSubscriptionMode ? 'subscription' : 'payment');
    var elementsOptions = {
      mode: elementsMode,
      amount: paymentAmountUnits,
      currency: paymentCurrency,
      ...(stripePmcId && elementsMode === 'payment'
        ? { paymentMethodConfiguration: stripePmcId }
        : (allowedPaymentMethodTypes.length > 0 && elementsMode === 'payment'
          ? { allowedPaymentMethodTypes: allowedPaymentMethodTypes }
          : {})),
      // No setupFutureUsage: it must match the PaymentIntent (routes/stripe.js), which no longer saves the card.
      locale: stripeLocale,
      appearance: {
        theme: 'stripe',
        variables: Object.assign({
          colorPrimary: brandPrimaryColor,
          borderRadius: checkoutRadius,
          fontFamily: checkoutFont,
          spacingUnit: '4px'
        }, isPtCheckout ? {
          colorText: '#232323',
          colorBackground: '#FFFFFF',
          colorDanger: '#B3261E',
          colorTextSecondary: '#6F6F6F',
          colorTextPlaceholder: '#6F6F6F'
        } : {}),
        rules: Object.assign({
          '.Input': { border: '1px solid #828c7c', boxShadow: 'none', padding: '10px 12px' },
          '.Input:focus': { border: `1px solid ${brandPrimaryColor}`, boxShadow: `0 0 0 2px ${brandPrimaryColor}24` },
          '.Tab': { border: '1px solid #d8dccf', boxShadow: 'none' },
          '.Tab--selected': { border: `1px solid ${brandPrimaryColor}`, boxShadow: `0 0 0 1px ${brandPrimaryColor}` },
          '.TermsText': { display: 'none' }
        }, isPtCheckout ? {
          '.Input': { border: '1px solid #B7B7B6', boxShadow: 'none', padding: '12px 14px' },
          '.Input:focus': { border: `1px solid ${brandPrimaryColor}`, boxShadow: `0 0 0 1px ${brandPrimaryColor}` },
          '.Tab': { border: '1px solid #D8D8D8', boxShadow: 'none' },
          '.Label': { fontWeight: '700', color: '#232323' }
        } : {})
      }
    };
    if (isPtCheckout) {
      // The Payment Element lives in a cross-origin iframe, so it cannot see the page's @font-face:
      // hand it the same self-hosted files (served with CORS by server.js). If Stripe refuses the
      // custom fonts for any reason, mount without them instead of losing the payment form.
      var ptFonts = [
        { family: 'Albert Sans', src: "url('" + window.location.origin + "/fonts/albert-sans-400.woff2') format('woff2')", weight: '400' },
        { family: 'Albert Sans', src: "url('" + window.location.origin + "/fonts/albert-sans-700.woff2') format('woff2')", weight: '700' }
      ];
      try {
        elements = stripe.elements(Object.assign({ fonts: ptFonts }, elementsOptions));
      } catch (fontErr) {
        elements = stripe.elements(elementsOptions);
      }
    } else {
      elements = stripe.elements(elementsOptions);
    }

    const expressMount = document.getElementById('express-checkout-element');
    const expressWrap = document.getElementById('express-checkout-section');
    let expressWalletsReady = [];

    if (expressMount) {
      try {
        const expressElement = elements.create('expressCheckout', {
          buttonType: { applePay: 'donate', googlePay: 'donate' },
          buttonHeight: 48,
          emailRequired: true,
          paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'auto' }
        });
        expressElement.mount('#express-checkout-element');
        expressElement.on('ready', (ev) => {
          const avail = ev && ev.availablePaymentMethods ? Object.keys(ev.availablePaymentMethods).filter((k) => ev.availablePaymentMethods[k]) : [];
          expressWalletsReady = avail;
          if (avail.length > 0 && expressWrap) {
            expressWrap.hidden = false;
            expressWrap.classList.remove('express-wrap--collapsed');
            expressWrap.removeAttribute('aria-hidden');
            MON.trace('express_ready:' + avail.join('+'));
            MON.setState({ express_wallets: avail });
          } else if (expressWrap) {
            expressWrap.classList.add('express-wrap--collapsed');
            expressWrap.setAttribute('aria-hidden', 'true');
          }
        });
        expressElement.on('click', (event) => {
          const wType = event && event.expressPaymentType ? String(event.expressPaymentType) : 'express';
          selectedMethod = wType;
          MON.setState({ method: wType });
          MON.stage('method_selected');
          MON.bump('pay_taps', 'express_tap:' + wType);
          fireAddPaymentInfo();
          if (typeof window.__ptSyncReady === 'function') window.__ptSyncReady().catch(() => {});
          event.resolve();
        });
        expressElement.on('cancel', () => {
          MON.trace('express_cancel');
        });
        expressElement.on('confirm', async (ev) => {
          const confirmStartedAt = Date.now();
          let paymentIntentId = null;
          try {
            const submitResult = await elements.submit();
            if (submitResult.error) {
              if (submitResult.error.type !== 'validation_error') MON.error('stripe_submit', submitResult.error.message, { code: submitResult.error.code || submitResult.error.type });
              showError(errorEl, submitResult.error.message);
              return;
            }
            if (typeof window.__ptSyncReady === 'function') {
              const synced = await window.__ptSyncReady();
              if (!synced) {
                showError(errorEl, isPtLang
                  ? 'Verifique o valor selecionado antes de concluir o pagamento.'
                  : 'Please check your selected amount before completing payment.');
                return;
              }
            }
            const expressEmail = (ev && ev.billingDetails && ev.billingDetails.email) || emailInput?.value?.trim() || '';
            const expressName = (ev && ev.billingDetails && ev.billingDetails.name) || nameInput?.value?.trim() || '';
            if (expressEmail && emailInput && !emailInput.value.trim()) emailInput.value = expressEmail;
            if (expressName && nameInput && !nameInput.value.trim()) nameInput.value = expressName;
            updateAdvancedMatching();

            const tipInput = document.getElementById('selected-tip-amount');
            const tipVal = tipInput && !isNaN(parseFloat(tipInput.value)) ? parseFloat(tipInput.value) : undefined;
            const response = await fetch('/api/create-payment', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(Object.assign({ email: expressEmail, name: expressName }, tipVal !== undefined ? { tip: tipVal } : {}))
            });
            const data = await response.json();
            if (!data.clientSecret) {
              MON.error('create_payment', data.error || 'Express payment setup failed', { code: data.errorCode || response.status });
              showError(errorEl, data.error || (isPtLang
                ? 'Não foi possível iniciar o pagamento rápido.'
                : 'Could not start express checkout.'));
              return;
            }
            paymentIntentId = data.paymentIntentId || null;
            savePendingPi(paymentIntentId);
            MON.stage('intent_created');
            MON.stage('confirm_started');
            confirmInFlight = true;
            let confirmResult;
            try {
              confirmResult = await stripe.confirmPayment({
                elements,
                clientSecret: data.clientSecret,
                confirmParams: { return_url: window.location.origin + '/checkout' },
                redirect: 'if_required'
              });
            } finally {
              confirmInFlight = false;
            }
            if (confirmResult.error) {
              clearPendingPi();
              MON.attempt(confirmResult.error.type === 'card_error' ? 'declined' : 'error', Date.now() - confirmStartedAt, paymentIntentId, {
                method: selectedMethod, decline_code: confirmResult.error.decline_code, code: confirmResult.error.code, error_type: confirmResult.error.type
              });
              showError(errorEl, confirmResult.error.message);
              return;
            }
            if (!paymentIntentId && confirmResult.paymentIntent) paymentIntentId = confirmResult.paymentIntent.id;
            const piStatus = confirmResult.paymentIntent && confirmResult.paymentIntent.status;
            if (piStatus && piStatus !== 'succeeded' && piStatus !== 'processing' && piStatus !== 'requires_capture') {
              clearPendingPi();
              MON.attempt('unapproved', Date.now() - confirmStartedAt, paymentIntentId, { method: selectedMethod, code: piStatus, pi_status: piStatus });
              showError(errorEl, isPtLang
                ? 'O pagamento não foi concluído. Tente novamente ou use MB WAY / cartão.'
                : 'Payment was not completed. Please try again or pay by card.');
              return;
            }
            const confirmResponse = await fetch('/api/confirm-payment', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ paymentIntentId, email: expressEmail, billingName: expressName, isSubscription: data.isSubscription || false, subscriptionId: data.subscriptionId || null })
            });
            const confirmData = await confirmResponse.json();
            if (confirmData.success) {
              clearPendingPi();
              MON.attempt('paid', Date.now() - confirmStartedAt, paymentIntentId, { method: selectedMethod, pi_status: piStatus || 'succeeded' });
              MON.stage('paid');
              firePurchaseBrowser();
              if (typeof window.showSuccessScreen === 'function') window.showSuccessScreen(confirmData);
              else if (confirmData.redirectUrl) window.location.replace(confirmData.redirectUrl);
            } else {
              throw new Error(confirmData.error || 'Payment confirmation failed');
            }
          } catch (exErr) {
            MON.error('express_confirm', exErr && exErr.message);
            showError(errorEl, exErr.message || (isPtLang
              ? 'Erro no pagamento rápido. Tente MB WAY ou cartão.'
              : 'Express checkout error. Please try card instead.'));
          }
        });
      } catch (ecErr) {
        if (expressWrap) expressWrap.hidden = true;
        MON.error('express_mount', ecErr && ecErr.message);
      }
    }

    let keepSwitchBanner = false;
    function mountPaymentElement(orderOverride) {
      if (paymentElement) {
        try { paymentElement.destroy(); } catch (_) {}
      }
      const opts = {
        layout: 'tabs',
        wallets: expressMount ? { applePay: 'never', googlePay: 'never' } : { applePay: 'auto', googlePay: 'auto' },
        terms: {
          card: 'never',
          applePay: 'never',
          googlePay: 'never',
          bancontact: 'never',
          ideal: 'never',
          sepaDebit: 'never',
          sofort: 'never',
          auBecsDebit: 'never',
          usBankAccount: 'never'
        }
      };
      if (Array.isArray(orderOverride) && orderOverride.length) {
        opts.paymentMethodOrder = orderOverride;
      }
      paymentElement = elements.create('payment', opts);
      paymentElement.mount('#payment-element');
      MON.stage('form_loading');
      paymentElement.on('loaderror', (ev) => {
        MON.error('stripe_load', (ev && ev.error && ev.error.message) || 'payment form failed to load', { code: ev && ev.error && (ev.error.code || ev.error.type) });
      });
      paymentElement.on('change', (ev) => {
        // Editing the card after a soft decline means a different card: release the retry hold.
        if (retryHold && !ev.empty) { retryHold = false; lockedUntilEpochMs = 0; if (submitBtn) submitBtn.disabled = false; }
        if (ev.value && ev.value.type) {
          const nextMethod = ev.value.type;
          if (nextMethod !== selectedMethod) {
            selectedMethod = nextMethod;
            MON.setState({ method: nextMethod });
            MON.stage('method_selected');
            MON.trace('tab:' + nextMethod);
          }
        }
        if (ev.value && ev.value.type === 'mb_way') {
          keepSwitchBanner = false;
          setMbwayHint(true);
        } else if (!ev.empty || !keepSwitchBanner) {
          keepSwitchBanner = false;
          setMbwayHint(false);
        }
        if (ev.complete) MON.stage('card_complete');
        else if (!ev.empty) MON.stage('card_typing');
      });
      paymentElement.on('ready', () => {
        if (loadingEl) {
          loadingEl.classList.add('hidden');
          loadingEl.style.display = 'none';
        }
        if (submitBtn) submitBtn.disabled = Date.now() < lockedUntilEpochMs;
        MON.stage('form_ready');
        detectWallets().then((info) => {
          info.express_wallets = expressWalletsReady;
          MON.methods(info);
        }).catch(() => {});
      });
      paymentElement.on('focus', () => {
        fireAddPaymentInfo();
      });
    }

    mountPaymentElement();
    if (emailInput) {
      const emailBox = emailInput.closest && emailInput.closest('.f');
      emailInput.addEventListener('focus', () => {
        MON.stage('email_focused');
      });
      emailInput.addEventListener('input', () => {
        const v = emailInput.value.trim();
        if (!v) {
          MON.setState({ email_state: 'empty' });
          if (emailBox) emailBox.classList.remove('is-valid', 'has-err');
          const oldHint = document.getElementById('billing-email-error');
          if (oldHint) oldHint.remove();
          return;
        }
        MON.stage('email_typing');
        if (EMAIL_RE.test(v)) {
          MON.setState({ email_state: 'valid' });
          MON.stage('email_valid');
          if (emailBox) { emailBox.classList.remove('has-err'); emailBox.classList.add('is-valid'); }
          updateAdvancedMatching();
        } else {
          MON.setState({ email_state: v.includes('@') ? 'partial' : 'invalid' });
          if (emailBox) emailBox.classList.remove('is-valid');
        }
      });
      emailInput.addEventListener('blur', () => {
        const v = emailInput.value.trim();
        if (v !== emailInput.value) emailInput.value = v;
        if (!v) {
          MON.setState({ email_state: 'empty' });
          return;
        }
        if (EMAIL_RE.test(v)) {
          MON.setState({ email_state: 'valid' });
          MON.stage('email_valid');
          updateAdvancedMatching();
        } else {
          MON.setState({ email_state: 'invalid' });
          MON.error('validation', 'email invalid on blur');
          if (emailBox) { emailBox.classList.remove('is-valid'); emailBox.classList.add('has-err'); }
          let hint = document.getElementById('billing-email-error');
          if (!hint) {
            hint = document.createElement('p');
            hint.id = 'billing-email-error';
            hint.style.cssText = 'color:#dc2626;font-size:12px;font-weight:600;margin:4px 0 0 2px';
            (emailBox || emailInput).insertAdjacentElement('afterend', hint);
          }
          hint.textContent = localizedEmailError;
          hint.style.display = '';
        }
      });
    }
    if (nameInput) {
      nameInput.addEventListener('focus', () => { MON.stage('name_focused'); });
      nameInput.addEventListener('blur', () => { if (nameInput.value.trim()) MON.trace('name_filled'); });
    }

    window.updateCheckoutAmount = function(newTotalAmount, newTipAmount) {
      const decimals = parseInt(document.getElementById('payment-decimals')?.value || '2', 10);
      const multiplier = Math.pow(10, decimals);
      const newUnits = Math.round(newTotalAmount * multiplier);
      
      const paymentAmountEl = document.getElementById('payment-amount');
      if (paymentAmountEl) paymentAmountEl.value = newUnits;

      const tipEl = document.getElementById('selected-tip-amount');
      if (tipEl) tipEl.value = (typeof newTipAmount === 'number' ? newTipAmount : parseFloat(newTipAmount || 0)).toFixed(decimals);

      if (elements) {
        try {
          elements.update({ amount: newUnits });
        } catch (e) {
          console.warn('elements.update warning:', e);
        }
      }
    };

  } catch (err) {
    MON.error('stripe_load', err && err.message);
    if (loadingEl) loadingEl.classList.add('hidden');
    if (errorEl) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  }

  if (submitBtn) {
    submitBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      MON.bump('pay_taps', 'pay_tap');
      MON.stage('pay_tapped');

      const email = emailInput?.value?.trim() || '';
      const name = nameInput?.value?.trim() || '';
      const emailRequired = Boolean(emailInput?.required);

      if ((emailRequired && !email) || (email && !EMAIL_RE.test(email))) {
        MON.setState({ email_state: email ? 'invalid' : 'empty' });
        MON.error('validation', email ? 'email invalid' : 'email missing');
        if (errorEl) {
          errorEl.textContent = localizedEmailError;
          errorEl.classList.remove('hidden');
        }
        flagEmailField(emailInput, localizedEmailError);
        return;
      }
      if (email) updateAdvancedMatching();

      if (Date.now() < lockedUntilEpochMs) {
        const wait = Math.ceil((lockedUntilEpochMs - Date.now()) / 1000);
        showError(errorEl, (submitBtn.dataset.lockedmsg || 'Please wait a moment before trying again.') + ' (' + wait + 's)');
        return;
      }

      submitBtn.disabled = true;
      if (spinnerEl) spinnerEl.classList.remove('hidden');
      if (btnText) btnText.textContent = submitBtn.dataset.processing || 'Processing...';
      if (errorEl) errorEl.classList.add('hidden');

      if (typeof window.__ptSyncReady === 'function') {
        const synced = await window.__ptSyncReady();
        if (!synced) {
          showError(errorEl, isPtLang
            ? 'Verifique o valor do donativo e tente novamente.'
            : 'Please check your donation amount and try again.');
          resetSubmitUI(submitBtn, spinnerEl, btnText);
          return;
        }
      }

      const submitResult = await elements.submit();
      if (submitResult.error) {
        if (submitResult.error.type !== 'validation_error') MON.error('stripe_submit', submitResult.error.message, { code: submitResult.error.code || submitResult.error.type });
        else {
          MON.trace('stripe_val_err');
          document.getElementById('payment-element')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        showError(errorEl, submitResult.error.message);
        resetSubmitUI(submitBtn, spinnerEl, btnText);
        return;
      }

      const tipInput = document.getElementById('selected-tip-amount');
      const tipVal = tipInput && !isNaN(parseFloat(tipInput.value)) ? parseFloat(tipInput.value) : undefined;

      try {
        const response = await fetch('/api/create-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign(
            {},
            email ? { email: email } : {},
            name ? { name: name } : {},
            tipVal !== undefined ? { tip: tipVal } : {}
          ))
        });

        const data = await response.json();
        const isSubscription = data.isSubscription || false;
        const subscriptionId = data.subscriptionId || null;
        if (!data.clientSecret) {
          consecutiveServerFailures += 1;
          const friendly = data.error || 'Payment setup failed';
          MON.error('create_payment', friendly, { code: data.errorCode || data.errorClass || response.status });
          if (data.errorClass === 'operator') {
            const lockSec = Math.max(30, Math.min(300, data.retryAfterSeconds || 60));
            lockSubmit(submitBtn, Date.now() + lockSec * 1000);
            showError(errorEl, friendly);
            resetSubmitUI(submitBtn, spinnerEl, btnText);
            submitBtn.disabled = true;
            return;
          }
          if (consecutiveServerFailures >= MAX_CONSECUTIVE_FAILURES) {
            lockSubmit(submitBtn, Date.now() + LONG_LOCK_MS);
            showError(errorEl, submitBtn.dataset.toomany || 'We are having trouble processing payments right now. Please try again in a minute or use a different payment method.');
            resetSubmitUI(submitBtn, spinnerEl, btnText);
            submitBtn.disabled = true;
            return;
          }
          throw new Error(friendly);
        }
        consecutiveServerFailures = 0;

        let paymentIntentId = data.paymentIntentId || null;
        savePendingPi(paymentIntentId);
        MON.stage('intent_created');

        // 3DS challenges that never finish time out after ~10 min as "failed authentication" with no device
        // data. Report how long confirmPayment took (and whether it was still open at 90s) per device.
        const confirmStartedAt = Date.now();
        MON.stage('confirm_started');
        const mbwaySelected = selectedMethod === 'mb_way' || (!!document.getElementById('mbway-hint') && !document.getElementById('mbway-hint').classList.contains('hidden'));
        let switchTimer = null;
        if (mbwaySelected) {
          setMbwayHint(true, mbwayText(1));
          switchTimer = setTimeout(() => {
            if (!confirmInFlight || canceledPendingPi === paymentIntentId || settledByRecovery) return;
            setMbwayHint(true, mbwayText(1), async (btn) => {
              btn.disabled = true;
              btn.textContent = stripeLocale && String(stripeLocale).startsWith('pt') ? 'A cancelar MB WAY…' : 'Canceling MB WAY…';
              try {
                const cResp = await fetch('/api/cancel-pending-mbway', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ paymentIntentId })
                });
                const cData = await cResp.json();
                if (cData && cData.alreadySucceeded && cData.settled) {
                  clearPendingPi();
                  confirmInFlight = false;
                  settledByRecovery = true;
                  MON.attempt('paid', 0, paymentIntentId, { method: selectedMethod || 'mb_way', pi_status: 'succeeded' });
                  MON.stage('paid');
                  firePurchaseBrowser();
                  if (typeof window.showSuccessScreen === 'function') window.showSuccessScreen(cData);
                  else if (cData.redirectUrl) window.location.replace(cData.redirectUrl);
                  return;
                }
                if (cData && cData.ok) {
                  canceledPendingPi = paymentIntentId;
                  clearPendingPi();
                  confirmInFlight = false;
                  clearTimeout(pendingTimer);
                  MON.trace('mbway_cancel_switch');
                  selectedMethod = 'card';
                  MON.setState({ method: 'card' });
                  keepSwitchBanner = true;
                  mountPaymentElement(['card', 'mb_way']);
                  setMbwayHint(true, String(stripeLocale || '').startsWith('pt')
                    ? 'Pedido MB WAY cancelado. Introduza os dados do cartão acima (ou Apple/Google Pay) e toque em Doar.'
                    : 'MB WAY request canceled. Enter your card details above (or Apple/Google Pay) and tap Donate.');
                  if (errorEl) errorEl.classList.add('hidden');
                  resetSubmitUI(submitBtn, spinnerEl, btnText);
                  if (submitBtn) submitBtn.disabled = false;
                  document.getElementById('payment-element')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  return;
                }
              } catch (_) {}
              btn.disabled = false;
              btn.textContent = mbwayText(3);
            });
          }, 15000);
        }
        const pendingTimer = setTimeout(() => MON.attempt('pending', 90000, paymentIntentId, { method: selectedMethod }), 90000);
        confirmInFlight = true;
        let confirmResult;
        try {
          const confirmParams = {
            return_url: window.location.origin + '/checkout'
          };
          if (name || email) {
            confirmParams.payment_method_data = {
              billing_details: {
                name: name || undefined,
                email: email || undefined
              }
            };
          }
          confirmResult = await stripe.confirmPayment({
            elements,
            clientSecret: data.clientSecret,
            confirmParams,
            redirect: 'if_required'
          });
        } finally {
          confirmInFlight = false;
          clearTimeout(pendingTimer);
          if (switchTimer) clearTimeout(switchTimer);
        }

        if (settledByRecovery || (paymentIntentId && canceledPendingPi === paymentIntentId)) {
          return;
        }

        if (confirmResult.error) {
          // Card declines are already logged server-side (webhook); record them as the exit step only.
          clearPendingPi();
          if (mbwaySelected) setMbwayHint(true);
          MON.attempt(confirmResult.error.type === 'card_error' ? 'declined' : 'error', Date.now() - confirmStartedAt, paymentIntentId, {
            method: selectedMethod, decline_code: confirmResult.error.decline_code, code: confirmResult.error.code, error_type: confirmResult.error.type
          });
          if (confirmResult.error.type === 'card_error') {
            MON.stage('declined');
            if (RETRY_HOLD_CODES.includes(confirmResult.error.decline_code)) {
              retryHold = true;
              lockSubmit(submitBtn, Date.now() + RETRY_HOLD_MS);
            }
          } else if (confirmResult.error.type !== 'validation_error') MON.error('stripe_confirm', confirmResult.error.message, { code: confirmResult.error.code || confirmResult.error.type });
          showError(errorEl, confirmResult.error.message);
          resetSubmitUI(submitBtn, spinnerEl, btnText);
          return;
        }

        if (!paymentIntentId && confirmResult.paymentIntent) {
          paymentIntentId = confirmResult.paymentIntent.id;
        }
        const piStatus = confirmResult.paymentIntent && confirmResult.paymentIntent.status;
        if (piStatus && piStatus !== 'succeeded' && piStatus !== 'processing' && piStatus !== 'requires_capture') {
          clearPendingPi();
          if (mbwaySelected) setMbwayHint(true);
          MON.attempt('unapproved', Date.now() - confirmStartedAt, paymentIntentId, {
            method: selectedMethod, code: piStatus, pi_status: piStatus
          });
          showError(errorEl, selectedMethod === 'mb_way'
            ? 'O pagamento não foi aprovado na app MB WAY (ou o tempo expirou). Pode tentar novamente ou escolher cartão / Apple Pay.'
            : (isPtLang
              ? 'O pagamento não foi concluído. Verifique os dados ou experimente outro método.'
              : 'Payment could not be completed. Please check your details or try another payment method.'));
          resetSubmitUI(submitBtn, spinnerEl, btnText);
          return;
        }

        const confirmResponse = await fetch('/api/confirm-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentIntentId, email, billingName: name, isSubscription, subscriptionId })
        });

        const confirmData = await confirmResponse.json();

        console.log('[checkout] confirmData:', JSON.stringify(confirmData));
        console.log('[checkout] showSuccessScreen available:', typeof window.showSuccessScreen);
        if (confirmData.success) {
          clearPendingPi();
          MON.attempt('paid', Date.now() - confirmStartedAt, paymentIntentId, { method: selectedMethod, pi_status: piStatus || 'succeeded' });
          MON.stage('paid');
          firePurchaseBrowser();
          if (typeof window.showSuccessScreen === 'function') {
            console.log('[checkout] Calling showSuccessScreen');
            window.showSuccessScreen(confirmData);
          } else if (confirmData.redirectUrl) {
            console.log('[checkout] Redirecting to:', confirmData.redirectUrl);
            window.location.replace(confirmData.redirectUrl); // paid: drop checkout from history
          }
        } else {
          throw new Error(confirmData.error || 'Payment confirmation failed');
        }
      } catch (err) {
        MON.error('confirm_payment', err && err.message);
        showError(errorEl, err.message);
        resetSubmitUI(submitBtn, spinnerEl, btnText);
      }
    });
  }
}

async function handle3DSReturn() {
  const params = new URLSearchParams(window.location.search);
  const piId = params.get('payment_intent');
  const status = params.get('redirect_status');
  if (!piId || !status) return false;

  window.history.replaceState({}, document.title, window.location.pathname);

  if (status !== 'succeeded') {
    // Redirect-based method/3DS came back unpaid (failed / requires_payment_method): visible in the funnel, then let them retry.
    MON.attempt('declined', 0, piId, { method: 'redirect', code: 'redirect_' + status });
    return false;
  }
  if (status === 'succeeded') {
    try {
      const resp = await fetch('/api/confirm-payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentIntentId: piId })
      });
      const data = await resp.json();
      if (data.success) {
        MON.attempt('paid', 0, piId, { method: 'redirect', pi_status: 'succeeded' });
        MON.stage('paid');
        firePurchaseBrowser();
        if (typeof window.showSuccessScreen === 'function') {
          window.showSuccessScreen(data);
        } else if (data.redirectUrl) {
          window.location.replace(data.redirectUrl); // paid: drop checkout from history
        }
        return true;
      }
      MON.error('confirm_payment', (data && data.error) || 'confirm after redirect failed', { code: 'redirect_return' });
    } catch (err) {
      MON.error('confirm_payment', (err && err.message) || 'confirm after redirect failed', { code: 'redirect_return' });
    }
    return true;
  }

  return false;
}

async function checkPendingPayment(allowDuringConfirm) {
  if (pendingCheckInFlight || settledByRecovery || (!allowDuringConfirm && confirmInFlight) || !hasPendingPiFlag()) return false;
  pendingCheckInFlight = true;
  try {
    const resp = await fetch('/api/check-pending-payment', { credentials: 'same-origin' });
    const data = await resp.json();
    if (data && data.settled && data.success) {
      settledByRecovery = true;
      confirmInFlight = false;
      clearPendingPi();
      MON.attempt('paid', 0, null, { method: 'pending_recovery', pi_status: 'succeeded' });
      MON.stage('paid');
      firePurchaseBrowser();
      if (typeof window.showSuccessScreen === 'function') {
        window.showSuccessScreen(data);
      } else if (data.redirectUrl) {
        window.location.replace(data.redirectUrl);
      }
      return true;
    }
    return false;
  } catch (_) {
    return false;
  } finally {
    pendingCheckInFlight = false;
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && hasPendingPiFlag()) {
    checkPendingPayment(true);
  }
});

async function boot() {
  if (!(await ensureStripe())) {
    if (window.CheckoutMonitor) window.CheckoutMonitor.error('stripe_load', 'Stripe.js failed to load after 2 retries');
    showStripeLoadError();
    return;
  }
  const handled = await handle3DSReturn();
  if (!handled) {
    const settled = await checkPendingPayment();
    if (!settled) {
      initCheckout();
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
