const express = require('express');
const { decomposeAmount } = require('../lib/decompose');
const { toSmallestUnit, fromSmallestUnit, getDecimals, formatAmount } = require('../lib/currency');
const { StoreLog, fmtAmount, extractOriginHost, shortName } = require('../lib/logger');
const { resolveCampaignCallbackUrl } = require('../lib/campaign-routing');
const { classifyStripeError, getDonorMessage } = require('../lib/stripe-errors');
const { sendDonationConfirmation, sendSubscriptionConfirmation } = require('../lib/email');
const upsell = require('../lib/upsell');
const forensics = require('../lib/payment-forensics');
const { CHECKOUT_LOCALE } = require('../lib/locale');
const { resolveMarketStripeConfig } = require('../lib/market-payment-methods');

module.exports = function createStripeRouter(ctx) {
  const { stripe, supabase, storeConfig, STORE_DOMAIN, CALLBACK_SECRET, paymentState, emitAlert } = ctx;
  const router = express.Router();

  // supabase-js query builders are thenables without .catch(); await them inside try instead.
  async function dbSafe(label, ref, query) {
    try {
      const { data, error } = await query;
      if (error) StoreLog.error('db_failed', ref, `${label}: ${error.message}`);
      return data;
    } catch (err) {
      StoreLog.error('db_failed', ref, `${label}: ${err.message}`);
      return null;
    }
  }

  // subscriptions.status has a CHECK constraint: active|canceled|past_due|incomplete|unpaid|paused.
  // A trial (upsell before its first charge) counts as active; test mode lives in metadata.livemode.
  function dbSubStatus(stripeStatus) {
    const map = { trialing: 'active', incomplete_expired: 'canceled' };
    const s = map[stripeStatus] || stripeStatus;
    return ['active', 'canceled', 'past_due', 'incomplete', 'unpaid', 'paused'].includes(s) ? s : 'incomplete';
  }

  const sessionKey = () => (storeConfig.metadataKeys || {}).sessionRef || 'sessionRef';
  const clientIp = (req) => req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;

  // What the donor paid with: wallets ride on a card PaymentMethod, everything else (mb_way, link, ...) is pm.type.
  const METHOD_LABELS = { apple_pay: 'Apple Pay', google_pay: 'Google Pay', link: 'Link', mb_way: 'MB WAY', satispay: 'Satispay', blik: 'BLIK', bancontact: 'Bancontact', eps: 'EPS', paypal: 'PayPal' };
  function paymentSourceOf(pm) {
    if (!pm) return 'card';
    if (pm.type === 'card') return pm.card?.wallet?.type || 'card';
    return pm.type || 'card';
  }

  // Rebuild the __session cookie payload from checkout_sessions (same shape as routes/token.js), for payments
  // whose browser lost the cookie (1h expiry) or never called /api/confirm-payment.
  async function donorFromSession(sessionId) {
    if (!supabase || !sessionId || String(sessionId).length < 36) return null;
    const row = await dbSafe('checkout_sessions lookup', '---', supabase.from('checkout_sessions').select('*').eq('id', sessionId).maybeSingle());
    if (!row) return null;
    return {
      sid: row.id, amount: row.amount, currency: row.currency, lang: row.language, ref: row.source_ref,
      fee: row.service_fee, guest: row.guest_checkout, email: row.customer_email, utm: row.tracking,
      ip: row.ip_address, ua: row.user_agent, storeId: row.store_id
    };
  }

  // Store-side events (Stripe webhooks, checkout links, PaymentIntent context) share funnel_events with the
  // campaign funnel: no extra table needed, and Railway logs reset on every deploy. Never throws.
  function persistEvent(eventType, fields, extra) {
    if (!supabase) return Promise.resolve();
    return dbSafe(`funnel_events ${eventType}`, '---', supabase.from('funnel_events').insert(Object.assign({
      campaign_slug: 'unknown', event_type: eventType, store_domain: STORE_DOMAIN
    }, fields, { extra })));
  }

  // Who/where for server-side failures (create/confirm), which have no webhook context.
  function errorContext(req, donor, extra) {
    const ua = req.headers['user-agent'] || donor?.ua || '';
    return Object.assign({
      device: forensics.deviceLabel(ua), user_agent: String(ua).slice(0, 400), visitor: donor?.utm?.visitorId || null,
      market: donor?.utm?.market || null, session_ref: String(donor?.sid || '').slice(0, 12) || null,
      currency: donor?.currency || null, geo: donor?.utm?.clientLocation?.countryCode || null
    }, extra);
  }

  function persistDispute(eventType, obj) {
    return persistEvent('Stripe_Dispute', { amount: fromSmallestUnit(obj.amount, obj.currency), currency: obj.currency?.toUpperCase() }, {
      id: obj.id, charge: obj.charge, pi: obj.payment_intent || null, reason: obj.reason || null, status: obj.status || null, event: eventType,
      due_by: obj.evidence_details?.due_by ? new Date(obj.evidence_details.due_by * 1000).toISOString() : null
    });
  }

  // PaymentIntent context: in memory for 6h, else the Checkout_Intent row saved at creation (survives deploys).
  async function intentContext(piId) {
    const mem = forensics.attemptContext(piId);
    if (mem) return Object.assign({ from: 'memory' }, mem);
    if (!supabase) return null;
    const rows = await dbSafe('Checkout_Intent lookup', '---', supabase.from('funnel_events').select('created_at,visitor_id,country,ip_address,extra')
      .eq('event_type', 'Checkout_Intent').eq('extra->>pi', piId).limit(1));
    const r = rows && rows[0];
    if (!r) return null;
    const x = r.extra || {};
    return { from: 'db', t: new Date(r.created_at).getTime(), attempt: x.attempt ?? null, sinceFirstSecs: x.secs_since_first_try ?? null,
      vid: r.visitor_id || null, mkt: x.market || null, device: x.device || null, ua: x.ua || null, ip: r.ip_address || null, geo: r.country || null, sfu: false };
  }

  // Newer Stripe API versions moved invoice.subscription under invoice.parent.
  function invoiceSubscription(invoice) {
    const viaParent = invoice.parent && invoice.parent.subscription_details;
    return {
      id: invoice.subscription || (viaParent && viaParent.subscription) || null,
      metadata: (invoice.subscription_details && invoice.subscription_details.metadata) || (viaParent && viaParent.metadata) || {},
    };
  }

  router.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe) {
      return res.status(404).json({ error: 'Stripe not configured' });
    }

    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!endpointSecret) {
      return res.status(200).json({ received: true });
    }

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } catch (err) {
      StoreLog.error('webhook_error', '---', `Signature verification failed: ${err.message}`);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    const obj = event.data.object || {};
    const ref = obj.metadata?.campaign || obj.metadata?.basket_ref || obj.id?.substring(0, 12) || '---';

    try {
      switch (event.type) {
        case 'payment_intent.succeeded': {
          StoreLog.event('webhook_ok', ref, `Payment succeeded ${obj.id} - ${fromSmallestUnit(obj.amount, obj.currency)} ${obj.currency.toUpperCase()}`);
          forensics.recordOutcome(true, { country: forensics.attemptContext(obj.id)?.geo }, emitAlert);
          // The browser normally records the payment via /api/confirm-payment within seconds. If it never does
          // (tab closed, phone asleep through 3DS, cookie expired), record it from here so the donation,
          // receipt and Meta Purchase are not lost.
          if (obj.metadata?.[sessionKey()] && !obj.invoice) scheduleRecovery(obj.id);
          break;
        }
        case 'payment_intent.requires_action': {
          // 3DS challenge / MB WAY approval started: lets a later failure say how long the donor had it open.
          forensics.markAction(obj.id, obj.next_action?.type || null);
          break;
        }
        case 'payment_intent.canceled': {
          const a = await intentContext(obj.id);
          StoreLog.withContext({ vid: a?.vid, mkt: a?.mkt }, () => {
            StoreLog.event('webhook_canceled', ref, `payment canceled (${obj.cancellation_reason || 'no reason'}) · ${fmtAmount(fromSmallestUnit(obj.amount, obj.currency), obj.currency.toUpperCase())} [${obj.id.substring(0, 12)}]`);
          });
          await persistEvent('Stripe_PI_Canceled', { campaign_slug: obj.metadata?.src || 'unknown', amount: fromSmallestUnit(obj.amount, obj.currency), currency: obj.currency?.toUpperCase(), visitor_id: a?.vid || null },
            { pi: obj.id, reason: obj.cancellation_reason || null, device: a?.device || null });
          break;
        }
        case 'radar.early_fraud_warning.created':
        case 'radar.early_fraud_warning.updated': {
          // Issuer reported fraud on a paid charge: the earliest warning that an issuer is turning against us
          // (and a dispute usually follows). Refunding it before a dispute avoids the dispute fee and ratio hit.
          StoreLog.error('webhook_efw', ref, `early fraud warning: ${String(obj.fraud_type || '?').replace(/_/g, ' ')} · charge ${obj.charge} · actionable ${obj.actionable}`);
          if (emitAlert && event.type.endsWith('created')) {
            emitAlert({ key: `efw-${obj.id}`, title: `Early fraud warning: ${obj.fraud_type}`, severity: 'warning',
              context: { charge: obj.charge, actionable: obj.actionable, hint: 'Consider refunding the charge before it becomes a dispute' } });
          }
          await persistEvent('Stripe_EFW', {}, { id: obj.id, charge: obj.charge, fraud_type: obj.fraud_type || null, actionable: obj.actionable ?? null, event: event.type });
          break;
        }
        case 'review.opened':
        case 'review.closed': {
          StoreLog.event('webhook_review', ref, `Radar review ${event.type === 'review.opened' ? 'opened' : 'closed (' + (obj.reason || '?') + ')'} · ${obj.payment_intent || obj.charge || obj.id}`);
          await persistEvent('Stripe_Review', {}, { id: obj.id, pi: obj.payment_intent || null, charge: obj.charge || null, reason: obj.reason || null, open: !!obj.open, event: event.type });
          break;
        }
        case 'payment_intent.payment_failed': {
          // Everything we know about this attempt: what the bank/Stripe said (charge) + what we saw at creation.
          const lpe = obj.last_payment_error || {};
          const card = lpe.payment_method?.card || {};
          const a = await intentContext(obj.id);
          const d = await forensics.chargeDetails(stripe, lpe.charge || obj.latest_charge);
          const reason = (lpe.decline_code || lpe.code || 'unknown').replace(/_/g, ' ');
          const pmType = lpe.payment_method?.type || 'card';
          const isAuthTimeout = lpe.code === 'payment_intent_authentication_failure';
          const isApprovalTimeout = pmType !== 'card'; // MB WAY & co: donor approves in their bank app, or it expires
          // 3DS that never finished: Stripe only reports it ~10 min later, so say how long the challenge sat open.
          const actionSecs = a?.actionAt ? Math.round((Date.now() - a.actionAt) / 1000) : null;
          const waited = a && isAuthTimeout ? `3DS challenge not completed (open ${actionSecs ?? Math.round((Date.now() - a.t) / 1000)}s)` : '';
          const ctxText = a ? `try #${a.attempt} · ${a.device}${a.geo ? ' · geo ' + a.geo : ''}` : '';
          const detail = isAuthTimeout ? [waited, ctxText].filter(Boolean).join(' · ')
            : isApprovalTimeout ? [`${METHOD_LABELS[pmType] || pmType}: ${lpe.message || reason}`, actionSecs != null ? `waited ${actionSecs}s for approval` : '', ctxText].filter(Boolean).join(' · ')
            : forensics.failureLine(obj.id, lpe, d, a);
          const country = d.country || card.country || a?.geo || '';
          const bankCode = isApprovalTimeout ? `${pmType} ${lpe.code === 'payment_intent_payment_attempt_expired' ? 'expired' : lpe.decline_code || lpe.code || '?'}`
            : lpe.network_decline_code || d.network_decline_code || (isAuthTimeout ? '3ds-timeout' : lpe.decline_code || lpe.code || '?');
          StoreLog.declineKind(`${country || '?'} ${bankCode}`);
          forensics.recordOutcome(false, { country, code: bankCode }, emitAlert);
          StoreLog.withContext({ vid: a?.vid, mkt: a?.mkt }, () => {
            StoreLog.error('webhook_fail', ref, `${isApprovalTimeout ? (METHOD_LABELS[pmType] || pmType) + ' not completed' : 'card refused'}: ${reason} · ${fmtAmount(fromSmallestUnit(obj.amount, obj.currency), obj.currency.toUpperCase())} · ${detail} [${obj.id.substring(0, 12)}]`);
          });
          if (supabase) {
            await dbSafe('payment_failures insert', ref, supabase.from('payment_failures').insert({
              store_id: ctx.getStoreDbId(),
              source_ref: obj.metadata?.src || null,
              endpoint: 'webhook',
              stripe_payment_intent_id: obj.id,
              error_type: 'PAYMENT_FAILED',
              error_code: lpe.decline_code || lpe.code || 'UNKNOWN',
              error_message: lpe.message || 'Payment failed',
              request_amount: fromSmallestUnit(obj.amount, obj.currency),
              payment_method: lpe.payment_method?.type || null,
              ip_address: a?.ip || null,
              error_details: {
                code: lpe.code || null,
                decline_code: lpe.decline_code || null,
                network_decline_code: lpe.network_decline_code || d.network_decline_code || null,
                advice_code: lpe.advice_code || null,
                currency: obj.currency || null,
                card_brand: card.brand || d.brand || null,
                card_country: card.country || d.country || null,
                card_funding: card.funding || d.funding || null,
                // NOT whether 3DS ran: only whether the card is able to do 3DS. The real result is tds_* below.
                three_d_secure_supported: card.three_d_secure_usage?.supported ?? null,
                session_ref: obj.metadata?.[(storeConfig.metadataKeys || {}).sessionRef || 'sessionRef'] || null,
                // Added for debugging: bank/Stripe verdict, 3DS result, checks, wallet
                network_status: d.network_status || null, outcome_type: d.outcome_type || null, outcome_reason: d.outcome_reason || null,
                network_advice_code: d.network_advice_code || null, risk_level: d.risk_level || null, risk_score: d.risk_score ?? null,
                tds_result: d.tds_result || null, tds_version: d.tds_version || null, tds_flow: d.tds_flow || null, tds_reason: d.tds_reason || null,
                cvc_check: d.cvc_check || null, zip_check: d.zip_check || null, wallet: d.wallet || null, network_token: d.network_token ?? null,
                last4: d.last4 || null, lookup_error: d.lookup_error || null,
                // Context captured when the PaymentIntent was created
                attempt: a?.attempt ?? null, secs_since_first_try: a?.sinceFirstSecs ?? null, secs_open: a ? Math.round((Date.now() - a.t) / 1000) : null,
                device: a?.device || null, geo: a?.geo || null, visitor: a?.vid || null, market: a?.mkt || null, saved_card: a?.sfu ?? null,
                // 3DS challenge / bank-app approval: when it started and what kind (from payment_intent.requires_action)
                action_type: a?.actionType || null, secs_in_action: actionSecs,
                user_agent: a?.ua || null, context_source: a?.from || null // memory | db (restored after a restart)
              }
            }));
          }
          break;
        }
        case 'charge.dispute.created': {
          StoreLog.error('webhook_dispute', ref, `${String(obj.reason || 'unknown').replace(/_/g, ' ')} · ${fmtAmount(fromSmallestUnit(obj.amount, obj.currency), obj.currency.toUpperCase())} · ${obj.id}`);
          if (emitAlert) {
            emitAlert({ key: `dispute-${obj.id}`, title: `Stripe dispute: ${obj.reason}`, severity: 'critical',
              context: { dispute: obj.id, amount: fromSmallestUnit(obj.amount, obj.currency), currency: obj.currency, charge: obj.charge } });
          }
          await persistDispute(event.type, obj);
          break;
        }
        case 'charge.dispute.updated':
        case 'charge.dispute.closed':
        case 'charge.dispute.funds_withdrawn':
        case 'charge.dispute.funds_reinstated': {
          StoreLog.event('webhook_dispute_update', ref, `dispute ${event.type.split('.').pop().replace(/_/g, ' ')} · status ${obj.status} · ${fmtAmount(fromSmallestUnit(obj.amount, obj.currency), obj.currency.toUpperCase())} · ${obj.id}`);
          await persistDispute(event.type, obj);
          break;
        }
        case 'charge.refunded': {
          StoreLog.event('webhook_refund', ref, `Refund ${obj.id} - ${fromSmallestUnit(obj.amount_refunded, obj.currency)} ${obj.currency}`);
          await persistEvent('Stripe_Refund', { campaign_slug: obj.metadata?.src || 'unknown', amount: fromSmallestUnit(obj.amount_refunded, obj.currency), currency: obj.currency?.toUpperCase() },
            { charge: obj.id, pi: obj.payment_intent || null, full: !!obj.refunded, amount_total: fromSmallestUnit(obj.amount, obj.currency) });
          break;
        }
        case 'invoice.payment_succeeded':
        case 'invoice.paid': {
          const sub = invoiceSubscription(obj);
          // subscription_cycle = monthly renewals, including the first charge after the upsell's 30-day trial.
          if (!sub.id || obj.billing_reason !== 'subscription_cycle' || !(obj.amount_paid > 0)) break;
          const amt = fromSmallestUnit(obj.amount_paid, obj.currency);
          StoreLog.event('subscription_renewal', ref, `Recurring payment ${obj.id} - ${amt} ${obj.currency.toUpperCase()} (sub: ${sub.id})`);
          if (!supabase) break;

          const existingSub = await dbSafe('subscriptions select', ref, supabase.from('subscriptions')
            .select('source_ref, renewal_count, total_collected, customer_id, customer_email, customer_name')
            .eq('stripe_subscription_id', sub.id).maybeSingle());

          // Charge id + Stripe fee for the renewal (field names differ across API versions).
          let chargeId = obj.charge || null;
          let piId = obj.payment_intent || null;
          let fee = 0;
          try {
            if (!chargeId && piId) chargeId = (await stripe.paymentIntents.retrieve(piId)).latest_charge;
            if (chargeId) {
              const ch = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
              piId = piId || ch.payment_intent;
              const bt = ch.balance_transaction;
              if (bt && typeof bt === 'object') {
                const feeSettle = fromSmallestUnit(bt.fee, bt.currency);
                fee = bt.exchange_rate ? feeSettle / bt.exchange_rate : feeSettle;
              }
            }
          } catch (feeErr) {
            StoreLog.error('subscription_renewal', ref, `fee lookup: ${feeErr.message}`);
          }

          // Stripe retries webhooks; one payments row per renewal payment.
          const dupe = piId ? await dbSafe('payments dedupe', ref, supabase.from('payments').select('id').eq('stripe_payment_intent_id', piId).maybeSingle()) : null;
          if (!dupe) {
            await dbSafe('renewal insert', ref, supabase.from('payments').insert({
              store_id: ctx.getStoreDbId(),
              store_domain: STORE_DOMAIN,
              customer_id: existingSub?.customer_id || null,
              source_ref: sub.metadata.campaign || existingSub?.source_ref || 'subscription',
              payment_method: 'stripe',
              stripe_payment_intent_id: piId,
              stripe_charge_id: chargeId,
              stripe_subscription_id: sub.id,
              amount: amt,
              service_fee: 0,
              total_amount: amt,
              stripe_fee: fee,
              net_amount: amt - fee,
              currency: obj.currency.toUpperCase(),
              payment_source: 'subscription',
              customer_email: existingSub?.customer_email || obj.customer_email || null,
              billing_name: existingSub?.customer_name || obj.customer_name || null,
              status: obj.livemode ? 'completed' : 'test'
            }));
          }

          if (existingSub && !dupe) { // retried events must not count a renewal twice
            await dbSafe('subscriptions renewal update', ref, supabase.from('subscriptions')
              .update({
                renewal_count: (existingSub.renewal_count || 0) + 1,
                total_collected: parseFloat(existingSub.total_collected || 0) + amt,
                status: 'active',
                updated_at: new Date().toISOString()
              })
              .eq('stripe_subscription_id', sub.id));
          }
          break;
        }
        case 'invoice.payment_failed': {
          const sub = invoiceSubscription(obj);
          StoreLog.error('subscription_payment_failed', ref, `${obj.id} (sub: ${sub.id || '-'}) attempt ${obj.attempt_count || 1}`);
          if (supabase && sub.id) {
            await dbSafe('subscriptions past_due', ref, supabase.from('subscriptions')
              .update({ status: 'past_due', updated_at: new Date().toISOString() })
              .eq('stripe_subscription_id', sub.id));
          }
          break;
        }
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          const status = event.type === 'customer.subscription.deleted' ? 'canceled' : obj.status;
          StoreLog.event('subscription_status', ref, `Subscription ${obj.id} → ${status}`);
          if (supabase) {
            const patch = { status: dbSubStatus(status), updated_at: new Date().toISOString() };
            if (status === 'canceled') patch.canceled_at = new Date().toISOString();
            if (obj.current_period_end) patch.current_period_end = new Date(obj.current_period_end * 1000).toISOString();
            await dbSafe('subscriptions status', ref, supabase.from('subscriptions').update(patch).eq('stripe_subscription_id', obj.id));
          }
          break;
        }
      }
    } catch (err) {
      // Log and still acknowledge: a 500 would make Stripe retry an event we can't process anyway.
      StoreLog.error('webhook_error', ref, `${event.type}: ${err.message}`);
    }

    res.status(200).json({ received: true });
  });

  router.post('/api/create-payment', async (req, res) => {
    try {
      if (!stripe) {
        return res.status(400).json({ error: 'Stripe not configured for this store', errorClass: 'operator', errorCode: 'not_configured' });
      }

      const sessionCookie = req.cookies.__session;
      if (!sessionCookie) {
        return res.status(400).json({ error: 'No session found', errorClass: 'donor_session', errorCode: 'no_session' });
      }

      const donor = JSON.parse(sessionCookie);
      const donorLang = donor.lang || 'en';

      const failFast = paymentState && paymentState.getFailFast();
      if (failFast && failFast.class === 'operator') {
        StoreLog.error('payment_failed', donor.ref || '---', `FAIL_FAST short-circuit: ${failFast.code} (${failFast.secondsRemaining}s remaining)`);
        return res.status(503).json({
          error: getDonorMessage('operator', donorLang),
          errorClass: 'operator',
          errorCode: failFast.code,
          retryAfterSeconds: failFast.secondsRemaining
        });
      }
      const clientTip = req.body && req.body.tip != null && !isNaN(parseFloat(req.body.tip)) && parseFloat(req.body.tip) >= 0
        ? parseFloat(req.body.tip)
        : parseFloat(donor.fee || 0);

      const totalAmount = parseFloat(donor.amount) + clientTip;
      const donorCurrency = donor.currency || 'EUR';
      const amountInUnits = toSmallestUnit(totalAmount, donorCurrency);
      const lineItems = decomposeAmount(totalAmount, storeConfig.products, donorCurrency);

      const refCode = (donor.sid || '').substring(0, 4).toUpperCase() + '-' + Math.random().toString(36).substring(2, 8).toUpperCase();
      const mk = storeConfig.metadataKeys || {};

      const metadata = {
        [mk.storeId || 'storeId']: ctx.getStoreDbId() || '',
        [mk.storeDomain || 'storeDomain']: STORE_DOMAIN,
        [mk.referenceCode || 'referenceCode']: refCode,
        // Full checkout_sessions id: lets the webhook rebuild the donor and record a payment the browser never confirmed.
        [mk.sessionRef || 'sessionRef']: String(donor.sid || ''),
        [mk.subtotal || 'subtotal']: String(donor.amount),
        [mk.serviceFee || 'serviceFee']: String(clientTip),
        [mk.guestCheckout || 'guestCheckout']: String(donor.guest || false),
        [mk.orderSummary || 'orderSummary']: lineItems.map(i => `${i.quantity}x ${i.name}`).join(', '),
        src: String(donor.ref || '').substring(0, 60)
      };

      const stripeLineItems = lineItems.map(item => ({
        product_name: item.name.substring(0, 26),
        product_code: (item.slug || 'item').substring(0, 12).toUpperCase().replace(/-/g, ''),
        quantity: item.quantity,
        unit_cost: toSmallestUnit(item.price, donorCurrency),
        unit_of_measure: 'ACT',
        tax: { total_tax_amount: 0 }
      }));

      const cadence = String(donor.utm?.cadence || '').toLowerCase();
      const isSubscription = cadence === 'monthly' || cadence === 'subscription';

      if (isSubscription) {
        const email = donor.email || null;
        let customer;
        if (email) {
          const existing = await stripe.customers.list({ email, limit: 1 });
          customer = existing.data.length > 0
            ? existing.data[0]
            : await stripe.customers.create({ email, metadata: { [mk.sessionRef || 'sessionRef']: (donor.sid || '').substring(0, 12) } });
        } else {
          customer = await stripe.customers.create({ metadata: { [mk.sessionRef || 'sessionRef']: (donor.sid || '').substring(0, 12) } });
        }

        const product = await stripe.products.create({
          name: lineItems.map(i => `${i.quantity}x ${i.name}`).join(', '),
          metadata: { [mk.storeId || 'storeId']: ctx.getStoreDbId() || '', type: 'donation_subscription' }
        });

        const price = await stripe.prices.create({
          product: product.id,
          unit_amount: amountInUnits,
          currency: donorCurrency.toLowerCase(),
          recurring: { interval: 'month' }
        });

        const subscription = await stripe.subscriptions.create({
          customer: customer.id,
          items: [{ price: price.id }],
          payment_behavior: 'default_incomplete',
          payment_settings: {
            save_default_payment_method: 'on_subscription'
          },
          metadata: {
            ...metadata,
            [mk.referenceCode || 'referenceCode']: refCode,
            cadence: 'monthly'
          },
          expand: ['latest_invoice.confirmation_secret']
        });

        const invoice = subscription.latest_invoice;
        const clientSecret = invoice?.confirmation_secret?.client_secret;

        if (!clientSecret) {
          StoreLog.error('subscription_error', donor.ref || '---', `Sub ${subscription.id} has no confirmation_secret (inv: ${invoice?.id || 'null'}, status: ${invoice?.status || 'null'})`);
          await stripe.subscriptions.cancel(subscription.id).catch(() => {});
          return res.status(500).json({ error: 'Subscription setup failed', errorClass: 'operator' });
        }

        StoreLog.event('subscription_created', donor.ref || '---', `${subscription.id} / inv:${invoice.id} - ${fmtAmount(totalAmount, donor.currency)} ${donor.currency}/mo`);

        res.json({
          clientSecret,
          subscriptionId: subscription.id,
          invoiceId: invoice.id,
          amount: totalAmount.toFixed(2),
          lineItems,
          isSubscription: true
        });
      } else {
        // Save the card (setup_future_usage) so the thank-you screen can offer a one-tap monthly gift.
        // Must match the Payment Element's setupFutureUsage option in public/js/checkout.js.
        const payerEmail = String(req.body?.email || donor.email || '').trim() || undefined;
        const payerName = String(req.body?.name || '').trim() || undefined;
        let customerId = null;
        try {
          const customer = await stripe.customers.create({
            email: payerEmail, name: payerName,
            metadata: { [mk.sessionRef || 'sessionRef']: (donor.sid || '').substring(0, 12) }
          });
          customerId = customer.id;
        } catch (custErr) {
          StoreLog.error('payment_created', donor.ref || '---', `customer create (non-critical): ${custErr.message}`);
        }

        const intentParams = {
          amount: amountInUnits,
          currency: donorCurrency.toLowerCase(),
          metadata,
          description: lineItems.map(i => `${i.quantity}x ${i.name}`).join(', '),
          statement_descriptor_suffix: storeConfig.statementDescriptor.substring(0, 22),
          payment_details: { order_reference: refCode },
          amount_details: { line_items: stripeLineItems },
          // No setup_future_usage: saving the card adds 3DS/mandate friction and hides MB WAY. So the post-payment
          // monthly upsell is never offered (it needs a saved card); see subscribeUpsell if it is ever rebuilt.
          ...(customerId ? { customer: customerId } : {})
        };

        // Per-market Stripe PaymentMethodConfiguration + redirect policy (shared store, zero cross-market leakage).
        const marketStripe = resolveMarketStripeConfig({
          ref: donor.ref,
          currency: donorCurrency,
          storeId: process.env.STORE_ID || storeConfig.id
        });

        let paymentIntent;
        try {
          paymentIntent = await stripe.paymentIntents.create({
            ...intentParams,
            ...(marketStripe.pmcId ? { payment_method_configuration: marketStripe.pmcId } : {}),
            automatic_payment_methods: { enabled: true, allow_redirects: marketStripe.allowRedirects }
          });
        } catch (autoErr) {
          if (autoErr.message?.includes('payment method') || autoErr.message?.includes('configuration') || autoErr.message?.includes('capabilities')) {
            paymentIntent = await stripe.paymentIntents.create({
              ...intentParams,
              automatic_payment_methods: { enabled: true, allow_redirects: 'never' }
            });
          } else {
            throw autoErr;
          }
        }

        const attemptUa = req.headers['user-agent'] || donor.ua;
        const attemptIp = donor.ip || clientIp(req);
        const attemptNo = forensics.rememberAttempt(paymentIntent.id, {
          sid: donor.sid, vid: donor.utm?.visitorId, mkt: donor.utm?.market, ua: attemptUa, ip: attemptIp,
          geo: donor.utm?.clientLocation?.countryCode, src: donor.ref, currency: donorCurrency, amount: totalAmount,
          sfu: !!intentParams.setup_future_usage
        });
        StoreLog.event('payment_created', donor.ref || '---', `${paymentIntent.id.substring(0, 18)}... - ${fmtAmount(totalAmount, donor.currency)} ${donor.currency} · try #${attemptNo}`);
        // Same context in the DB, so a failure webhook after a deploy/restart (or >6h) still knows device, visitor, try #.
        const ac = forensics.attemptContext(paymentIntent.id) || {};
        persistEvent('Checkout_Intent', {
          campaign_slug: String(donor.ref || 'unknown').slice(0, 60), visitor_id: donor.utm?.visitorId || null, ip_address: attemptIp || null,
          country: donor.utm?.clientLocation?.countryCode || null, amount: totalAmount, currency: donorCurrency, device_type: ac.device || null
        }, {
          pi: paymentIntent.id, session: String(donor.sid || '').slice(0, 12), attempt: attemptNo, secs_since_first_try: ac.sinceFirstSecs ?? null,
          market: donor.utm?.market || null, device: ac.device || null, ua: String(attemptUa || '').slice(0, 400),
          methods: paymentIntent.payment_method_types || null, lang: donor.lang || null
        });

        res.cookie('__pending_pi', paymentIntent.id, {
          httpOnly: true,
          secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
          sameSite: 'lax',
          maxAge: 60 * 60 * 1000,
          path: '/'
        });

        res.json({
          clientSecret: paymentIntent.client_secret,
          paymentIntentId: paymentIntent.id,
          amount: totalAmount.toFixed(2),
          lineItems,
          isSubscription: false
        });
      }
    } catch (error) {
      const sessionCookie = req.cookies.__session;
      const donor = (() => { try { return sessionCookie ? JSON.parse(sessionCookie) : {}; } catch (_) { return {}; } })();
      const donorLang = donor.lang || 'en';
      const ref = donor.ref || '---';
      const cls = classifyStripeError(error);

      StoreLog.error('payment_failed', ref, `${cls.code} (${cls.type}/${cls.class}): ${error.message}`);

      if (cls.operatorActionable && paymentState) {
        paymentState.tripFailFast({
          errClass: cls.class,
          code: cls.code,
          message: error.message,
          ttlMs: 60 * 1000
        });
        if (emitAlert) {
          emitAlert({
            key: `stripe-${cls.code}`,
            title: `Stripe ${cls.type}: ${cls.code}`,
            severity: 'critical',
            context: {
              code: cls.code,
              type: cls.type,
              message: error.message,
              donorRef: ref,
              donorAmount: donor.amount,
              hint: cls.code === 'api_key_expired' || cls.code === 'api_key_invalid'
                ? 'Roll a new sk_live_* key in Stripe dashboard and update STRIPE_SECRET_KEY env var. Donations are blocked until fixed.'
                : 'Investigate Stripe account status and key permissions.'
            }
          });
        }
      }

      if (supabase) {
        await dbSafe('payment_failures insert', ref, supabase.from('payment_failures').insert({
          store_id: ctx.getStoreDbId(),
          source_ref: donor.ref,
          endpoint: '/api/create-payment',
          error_type: cls.type,
          error_code: cls.code,
          error_message: error.message,
          request_amount: donor.amount,
          ip_address: clientIp(req),
          error_details: errorContext(req, donor, { class: cls.class, stripe_type: error.type || null, request_id: error.requestId || null })
        }));
      }

      const statusCode = cls.class === 'operator' ? 503 : (cls.class === 'rate_limit' ? 429 : 500);
      res.status(statusCode).json({
        error: getDonorMessage(cls.class, donorLang),
        errorClass: cls.class,
        errorCode: cls.code,
        retryable: cls.retryable
      });
    }
  });

  // Record a succeeded PaymentIntent exactly once: payments row, customer, receipt email, campaign callback
  // (Meta Purchase). Called by /api/confirm-payment (browser) and, as a fallback, from the
  // payment_intent.succeeded webhook when the browser never confirmed (tab closed, phone asleep, cookie expired).
  // Callers in this process share one run per PaymentIntent; an existing payments row means it is already recorded.
  const finalizing = new Map(); // paymentIntentId -> Promise<result>
  function finalizePayment(opts) {
    const key = opts.paymentIntentId;
    if (finalizing.has(key)) return finalizing.get(key).then((r) => Object.assign({}, r, { already: true }));
    const p = doFinalize(opts);
    finalizing.set(key, p);
    p.catch(() => {}).finally(() => setTimeout(() => finalizing.delete(key), 10 * 60 * 1000).unref());
    return p;
  }

  function campaignRedirectUrl(donor, totalAmount, campaignUrl) {
    let campaignOrigin = '';
    try {
      const srcUrl = (donor.utm && donor.utm.sourceUrl) ? donor.utm.sourceUrl : '';
      if (srcUrl) campaignOrigin = new URL(srcUrl).origin;
    } catch (_) {}
    if (!campaignOrigin) campaignOrigin = campaignUrl || '';
    const eidParam = donor.utm?.eventId ? `&eid=${encodeURIComponent(donor.utm.eventId)}` : '';
    // Purchase value for Meta = what the donor paid (donation + tip)
    const amtParam = totalAmount ? `&amt=${encodeURIComponent(totalAmount)}` : '';
    const curParam = donor.currency ? `&cur=${encodeURIComponent(donor.currency)}` : '';
    return campaignOrigin ? `${campaignOrigin}?status=complete${eidParam}${amtParam}${curParam}` : '/';
  }

  async function doFinalize({ paymentIntentId, donor, isSubscription, subscriptionId, via, ip, ua, fallbackEmail, fallbackName }) {
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['payment_method', 'latest_charge.balance_transaction', 'customer']
    });

    if (paymentIntent.status !== 'succeeded') {
      throw Object.assign(new Error(`Payment ${paymentIntent.status}`), { paymentStatus: paymentIntent.status });
    }

    const totalAmount = fromSmallestUnit(paymentIntent.amount, paymentIntent.currency);
    const campaignUrl = resolveCampaignCallbackUrl(donor, donor.ref);
    const redirectUrl = campaignRedirectUrl(donor, totalAmount, campaignUrl);
    const charge = paymentIntent.latest_charge;
    const pm = paymentIntent.payment_method;
    const base = { redirectUrl, paymentIntent, pm, stripeCustomerId: null, email: null, donorNameReal: 'Unknown' };

    // Already recorded (the other path got there first, or a retried webhook): only hand back the redirect.
    const { data: existing, error: existErr } = await supabase.from('payments').select('id').eq('stripe_payment_intent_id', paymentIntent.id).maybeSingle();
    if (existErr) StoreLog.error('db_failed', donor.ref || '---', `payments dedupe: ${existErr.message}`);
    if (existing) return Object.assign(base, { already: true });

    let stripeFee = 0;
    let resolvedBt = null;
    const bt = charge?.balance_transaction;
    if (bt && typeof bt === 'object') {
      resolvedBt = bt;
      const feeInSettlement = fromSmallestUnit(resolvedBt.fee, resolvedBt.currency);
      stripeFee = resolvedBt.exchange_rate ? feeInSettlement / resolvedBt.exchange_rate : feeInSettlement;
    }

    let cardHolderName = pm?.billing_details?.name || fallbackName || '';
    let cardLastDigits = pm?.card?.last4 || null;
    let cardBrand = pm?.card?.brand || null;
    let cardExpiry = pm?.card ? `${String(pm.card.exp_month).padStart(2, '0')}/${pm.card.exp_year}` : null;
    let cardType = pm?.card?.funding || null;
    const paymentSource = paymentSourceOf(pm);

    const brandDisplay = cardBrand ? cardBrand.charAt(0).toUpperCase() + cardBrand.slice(1) : 'Card';
    {
      const tipPaid = parseFloat(paymentIntent.metadata?.[(storeConfig.metadataKeys || {}).serviceFee || 'serviceFee'] ?? donor.fee ?? 0) || 0;
      const walletLabel = METHOD_LABELS[paymentSource] || (paymentSource !== 'card' ? paymentSource : '');
      const method = walletLabel ? `${walletLabel}${cardLastDigits ? ' ••' + cardLastDigits : ''}` : `${brandDisplay} ••${cardLastDigits || '????'}`;
      const breakdown = tipPaid > 0 ? ` (${fmtAmount(totalAmount - tipPaid, donor.currency)} + ${fmtAmount(tipPaid, donor.currency)} tip)` : '';
      const viaNote = via && via !== 'browser' ? ` · recorded by ${via}` : '';
      StoreLog.event('payment_ok', donor.ref || '---', `${fmtAmount(totalAmount, donor.currency)}${breakdown} · ${method}${shortName(cardHolderName) ? ' · ' + shortName(cardHolderName) : ''}${paymentIntent.livemode ? '' : ' · TEST MODE'}${viaNote}`);
      StoreLog.addDonation(totalAmount, donor.currency);
    }

    let donorName = cardHolderName || 'Anonymous';
    if (donor.guest) donorName = 'Anonymous';

    const donorNameReal = cardHolderName || 'Unknown';
    if (!donor.guest && donorNameReal !== 'Unknown') {
      const parts = donorNameReal.trim().split(/\s+/);
      donorName = parts.length >= 2 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : donorNameReal;
    }

    const mk = storeConfig.metadataKeys || {};
    const savedTip = parseFloat(
      paymentIntent.metadata?.[mk.serviceFee || 'serviceFee'] ?? donor.fee ?? 0
    );
    const lineItems = decomposeAmount(parseFloat(donor.amount) + savedTip, storeConfig.products, donor.currency || 'EUR');

    let customerId = null;
    const email = donor.email || charge?.billing_details?.email || pm?.billing_details?.email || (typeof paymentIntent.customer === 'object' ? paymentIntent.customer?.email : null) || (fallbackEmail ? String(fallbackEmail).trim() : null) || null;
    const donorPhone = charge?.billing_details?.phone || pm?.billing_details?.phone || (typeof paymentIntent.customer === 'object' ? paymentIntent.customer?.phone : null) || null;
    const donorPostalCode = charge?.billing_details?.address?.postal_code || pm?.billing_details?.address?.postal_code || null;
    const donorBillingCountry = charge?.billing_details?.address?.country || pm?.billing_details?.address?.country || pm?.card?.country || null;

    let stripeCustomerId = typeof paymentIntent.customer === 'string'
      ? paymentIntent.customer
      : (paymentIntent.customer && paymentIntent.customer.id) || null;
    if (!stripeCustomerId && email) {
      try {
        const existingCustomers = await stripe.customers.list({ email, limit: 1 });
        if (existingCustomers.data.length > 0) {
          stripeCustomerId = existingCustomers.data[0].id;
        } else {
          const newStripeCustomer = await stripe.customers.create({ email, name: cardHolderName || undefined });
          stripeCustomerId = newStripeCustomer.id;
        }
        if (!isSubscription) {
          await stripe.paymentIntents.update(paymentIntentId, { customer: stripeCustomerId });
        }
      } catch (custErr) {
        StoreLog.error('confirm_failed', donor.ref || '---', `Stripe customer attach (non-critical): ${custErr.message}`);
      }
    }

    if (email) {
      const { data: existingCustomer, error: custSelErr } = await supabase
        .from('customers')
        .select('id')
        .eq('email', email)
        .maybeSingle();
      if (custSelErr) StoreLog.error('db_failed', donor.ref || '---', `customers select: ${custSelErr.message}`);

      if (existingCustomer) {
        customerId = existingCustomer.id;
        StoreLog.event('customer_exists', donor.ref || '---', `${email} (returning)`);
      } else {
        const initials = donorNameReal !== 'Unknown'
          ? donorNameReal.trim().split(/\s+/).map(p => p[0]).join('').substring(0, 2).toUpperCase()
          : '?';

        const nowIso = new Date().toISOString();
        const { data: newCustomer, error: custInsertErr } = await supabase
          .from('customers')
          .insert({
            name: donorName, initials, email,
            card_holder_name: cardHolderName || null,
            first_donation_at: nowIso,
            last_donation_at: nowIso,
            country: donorBillingCountry || null,
            color_gradient: ['from-blue-400 to-blue-500', 'from-violet-400 to-violet-500', 'from-rose-400 to-rose-500', 'from-emerald-400 to-emerald-500'][Math.floor(Math.random() * 4)],
            utm_source: donor.utm?.utm_source || null,
            utm_medium: donor.utm?.utm_medium || null,
            utm_campaign: donor.utm?.utm_campaign || null,
            referrer_url: donor.utm?.referrer || null
          })
          .select()
          .single();

        if (custInsertErr) {
          StoreLog.error('customer_insert_failed', donor.ref || '---', `${email}: ${custInsertErr.message}`);
        }
        customerId = newCustomer?.id || null;
        StoreLog.event('customer_new', donor.ref || '---', `${email} (${stripeCustomerId || 'no-stripe'}${customerId ? '' : ' UNLINKED'})`);
      }
    }

    const { error: payInsertErr } = await supabase
      .from('payments')
      .insert({
        customer_id: customerId,
        store_id: ctx.getStoreDbId(),
        store_domain: STORE_DOMAIN,
        source_ref: donor.ref,
        payment_method: 'stripe',
        stripe_payment_intent_id: paymentIntent.id,
        stripe_charge_id: charge?.id,
        amount: parseFloat(donor.amount),
        service_fee: savedTip,
        total_amount: totalAmount,
        stripe_fee: stripeFee,
        net_amount: totalAmount - stripeFee,
        currency: donor.currency,
        payment_source: paymentSource,
        status: paymentIntent.livemode ? 'completed' : 'test',
        line_items: lineItems,
        customer_name: donorName,
        billing_name: donorNameReal,
        guest_checkout: donor.guest || false,
        card_holder_name: cardHolderName || null,
        card_last_digits: cardLastDigits,
        card_brand: cardBrand,
        card_expiry: cardExpiry,
        card_type: cardType,
        customer_email: email,
        ip_address: donor.ip || ip,
        user_agent: donor.ua || ua,
        fbp: donor.utm?.fbp || null, fbc: donor.utm?.fbc || null, fbclid: donor.utm?.fbclid || null,
        ttp: donor.utm?.ttp || null, ttclid: donor.utm?.ttclid || null,
        utm_source: donor.utm?.utm_source || null, utm_medium: donor.utm?.utm_medium || null,
        utm_campaign: donor.utm?.utm_campaign || null, utm_content: donor.utm?.utm_content || null,
        utm_term: donor.utm?.utm_term || null,
        referrer_url: donor.utm?.referrer || null,
        landing_url: donor.utm?.sourceUrl || null,
        stripe_subscription_id: subscriptionId || null,
        stripe_response: {
          paymentIntentId: paymentIntent.id, chargeId: charge?.id,
          status: paymentIntent.status, amount: paymentIntent.amount,
          currency: paymentIntent.currency, cardBrand, cardLast4: cardLastDigits,
          walletType: pm?.card?.wallet?.type || null,
          paymentMethodType: pm?.type || null,
          recordedVia: via || 'browser',
          abVariant: (donor.utm && donor.utm.variant === 'variant_b') ? 'variant_b' : 'control',
          utmContent: donor.utm?.utm_content || null,
          utmCampaign: donor.utm?.utm_campaign || null,
          initialAmount: donor.utm?.initialAmount != null ? Number(donor.utm.initialAmount) : null,
          initialTip: donor.utm?.initialTip != null ? Number(donor.utm.initialTip) : null,
          tipAmount: savedTip,
          tipPct: parseFloat(donor.amount) > 0 ? Math.round((savedTip / parseFloat(donor.amount)) * 1000) / 10 : 0,
          visitorId: donor.utm?.visitorId || null, sessionId: donor.sid || null, eventId: donor.utm?.eventId || null,
          isSubscription: isSubscription || false,
          subscriptionId: subscriptionId || null
        }
      });
    if (payInsertErr) {
      // The donor paid but revenue/attribution reports will miss it: loud, with the id needed to backfill.
      StoreLog.error('db_failed', donor.ref || '---', `payments insert ${paymentIntent.id}: ${payInsertErr.message}`);
      if (emitAlert) emitAlert({ key: `payments-insert-${payInsertErr.code || 'x'}`, title: 'Paid donation not saved to Supabase', severity: 'critical',
        context: { pi: paymentIntent.id, amount: totalAmount, currency: donor.currency, error: payInsertErr.message } });
    }

    if (isSubscription && subscriptionId) {
      try {
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        const { error: subInsErr } = await supabase.from('subscriptions').insert({
          customer_id: customerId,
          store_id: ctx.getStoreDbId(),
          stripe_subscription_id: subscriptionId,
          stripe_customer_id: sub.customer,
          stripe_price_id: sub.items?.data?.[0]?.price?.id || null,
          stripe_product_id: sub.items?.data?.[0]?.price?.product || null,
          source_ref: donor.ref,
          amount: totalAmount,
          currency: donor.currency,
          interval: 'month',
          status: sub.status,
          current_period_start: sub.current_period_start ? new Date(sub.current_period_start * 1000).toISOString() : null,
          current_period_end: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
          renewal_count: 0,
          total_collected: totalAmount,
          customer_email: email,
          customer_name: donorNameReal,
          metadata: { ref: donor.ref, sid: donor.sid }
        });
        if (subInsErr) throw subInsErr;
        StoreLog.event('subscription_saved', donor.ref || '---', `${subscriptionId} → DB`);
      } catch (subErr) {
        StoreLog.error('subscription_save_failed', donor.ref || '---', subErr.message);
      }
    }

    const fmk = storeConfig.metadataKeys || {};
    if (email) {
      const refKeyName = fmk.referenceCode || 'referenceCode';
      const donationReference = (paymentIntent.metadata && paymentIntent.metadata[refKeyName]) || paymentIntent.id.slice(-8).toUpperCase();
      sendDonationConfirmation({
        to: email,
        name: donorNameReal !== 'Unknown' ? donorNameReal : '',
        currency: donor.currency,
        donationAmount: parseFloat(donor.amount),
        tip: savedTip,
        total: totalAmount,
        cardBrand,
        cardLast4: cardLastDigits,
        paymentSource,
        reference: donationReference,
        descriptor: storeConfig.statementDescriptor,
        paymentIntentId: paymentIntent.id,
        emailTemplate: donor.utm?.emailTemplate || 'default',
        lang: donor.lang || 'en'
      });
    }

    const fulfillment = storeConfig.fulfillment || {};
    const fulfillmentStatusValue = fulfillment.statusValue || 'delivered';
    const deliveryMethodValue = fulfillment.method || 'digital_download';
    const logCtx = { vid: donor.utm?.visitorId, mkt: donor.utm?.market };

    // Run non-critical post-payment tasks (balance_transaction fee backfill, Stripe metadata update,
    // and campaign CAPI callback) in the background so /api/confirm-payment responds immediately.
    (async () => {
      if (!resolvedBt && charge?.id) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
          try {
            const freshCharge = await stripe.charges.retrieve(charge.id, {
              expand: ['balance_transaction']
            });
            if (freshCharge.balance_transaction && typeof freshCharge.balance_transaction === 'object') {
              const btx = freshCharge.balance_transaction;
              const feeInSettlement = fromSmallestUnit(btx.fee, btx.currency);
              const fee = btx.exchange_rate ? feeInSettlement / btx.exchange_rate : feeInSettlement;
              await supabase
                .from('payments')
                .update({ stripe_fee: fee, net_amount: totalAmount - fee })
                .eq('stripe_payment_intent_id', paymentIntent.id);
              break;
            }
          } catch (btErr) {
            console.error(`Retry ${attempt + 1}/3 fetching balance_transaction:`, btErr.message);
          }
        }
      }
    })().catch(() => {});

    StoreLog.withContext(logCtx, async () => {
      try {
        await stripe.paymentIntents.update(paymentIntent.id, {
          metadata: {
            ...paymentIntent.metadata,
            [fmk.fulfillmentStatus || 'fulfillment_status']: fulfillmentStatusValue,
            [fmk.fulfilledAt || 'fulfilled_at']: new Date().toISOString(),
            [fmk.deliveryMethod || 'delivery_method']: deliveryMethodValue
          }
        });
      } catch (_) {}

      if (campaignUrl) {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 5000);
          const cbRes = await fetch(`${campaignUrl}/api/payment-callback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              secret: CALLBACK_SECRET,
              tokenId: donor.sid,
              paymentData: {
                amount: parseFloat(donor.amount), tip: savedTip, totalAmount, currency: donor.currency,
                storeDomain: STORE_DOMAIN, stripeChargeId: charge?.id,
                walletType: pm?.card?.wallet?.type || null, paymentMethodType: pm?.type || null,
                cardHolderName, donorNameReal, donorEmail: email,
                donorPhone, donorPostalCode, donorBillingCountry,
                customerId, ipAddress: donor.ip, userAgent: donor.ua,
                eventTime: paymentIntent.created || undefined,
                tracking: donor.utm || {}
              }
            })
          }).finally(() => clearTimeout(timeout));
          if (!cbRes.ok) throw new Error(`HTTP ${cbRes.status}`);
          StoreLog.event('callback_sent', donor.ref || '---', `→ ${extractOriginHost(campaignUrl)}/api/payment-callback`);
        } catch (callbackErr) {
          StoreLog.error('callback_failed', donor.ref || '---', `→ ${extractOriginHost(campaignUrl)}: ${callbackErr.message}`);
        }
      } else {
        StoreLog.error('callback_failed', donor.ref || '---', 'no campaign route for payment-callback');
      }
    }).catch(() => {});

    StoreLog.event('redirect', donor.ref || '---', `→ ${redirectUrl}`);
    return Object.assign(base, {
      stripeCustomerId, email, donorNameReal, recorded: true,
      donationAmount: parseFloat(donor.amount), savedTip, totalAmount,
      cardBrand, cardLastDigits, paymentSource,
      reference: (paymentIntent.metadata && paymentIntent.metadata[fmk.referenceCode || 'referenceCode']) || paymentIntent.id.slice(-8).toUpperCase()
    });
  }

  // Webhook fallback: 45s after payment_intent.succeeded, record the payment if the browser still hasn't.
  const RECOVERY_DELAY_MS = 45 * 1000;
  function scheduleRecovery(piId) {
    setTimeout(() => {
      recoverPayment(piId).catch((err) => StoreLog.error('confirm_failed', '---', `webhook recovery ${piId.substring(0, 18)}…: ${err.message}`));
    }, RECOVERY_DELAY_MS).unref();
  }

  async function recoverPayment(piId) {
    if (!supabase || !stripe || finalizing.has(piId)) return;
    const { data: existing, error } = await supabase.from('payments').select('id').eq('stripe_payment_intent_id', piId).maybeSingle();
    if (error) { StoreLog.error('db_failed', '---', `recovery dedupe ${piId.substring(0, 18)}…: ${error.message} (not recovered)`); return; }
    if (existing) return;
    const pi = await stripe.paymentIntents.retrieve(piId);
    const donor = await donorFromSession(pi.metadata?.[sessionKey()]);
    if (!donor) {
      StoreLog.error('payment_unrecorded', pi.metadata?.src || '---', `paid ${fmtAmount(fromSmallestUnit(pi.amount, pi.currency), pi.currency.toUpperCase())} but no payments row and no checkout session to rebuild it [${piId}]`);
      return;
    }
    await StoreLog.withContext({ vid: donor.utm?.visitorId, mkt: donor.utm?.market }, () => finalizePayment({
      paymentIntentId: piId, donor, isSubscription: false, subscriptionId: null,
      via: 'webhook (browser never confirmed)', ip: donor.ip, ua: donor.ua
    }));
  }

  router.post('/api/confirm-payment', async (req, res) => {
    let donor = null;
    try {
      if (!stripe) {
        return res.status(400).json({ error: 'Stripe not configured for this store' });
      }

      const { paymentIntentId, isSubscription, subscriptionId, email: bodyEmail, billingName: bodyName } = req.body;

      if (!paymentIntentId && subscriptionId) {
        const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
        const invoiceId = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id;
        if (invoiceId) {
          const inv = await stripe.invoices.retrieve(invoiceId, { expand: ['payments.data.payment.payment_intent'] });
          paymentIntentId = inv.payments?.data?.[0]?.payment?.payment_intent?.id || null;
        }
      }

      if (!paymentIntentId) {
        return res.status(400).json({ error: 'Missing payment data' });
      }

      try { donor = req.cookies.__session ? JSON.parse(req.cookies.__session) : null; } catch (_) { donor = null; }
      let via = 'browser';
      if (!donor) {
        // __session lasts 1h; a donor who comes back from a long 3DS/bank-app wait has lost it. The
        // PaymentIntent carries the checkout session id, so rebuild the donor instead of failing a paid donation.
        const piLite = await stripe.paymentIntents.retrieve(paymentIntentId);
        donor = await donorFromSession(piLite.metadata?.[sessionKey()]);
        if (!donor) {
          StoreLog.error('confirm_failed', '---', `Missing session for ${paymentIntentId.substring(0, 18)}… (cookie gone, checkout session not found)`);
          return res.status(400).json({ error: 'Missing session' });
        }
        StoreLog.setDonor(donor.utm);
        via = 'browser (session restored)';
      }

      const r = await finalizePayment({
        paymentIntentId, donor, isSubscription, subscriptionId, via,
        ip: clientIp(req), ua: req.headers['user-agent'],
        fallbackEmail: bodyEmail || null, fallbackName: bodyName || null
      });
      const { paymentIntent, pm, stripeCustomerId, email, donorNameReal } = r;

      res.clearCookie('__session', { path: '/' });
      res.clearCookie('__pending_pi', { path: '/' });

      if (!email) {
        res.cookie('__receipt_tok', upsell.makeOfferToken({
          pi: paymentIntent.id,
          cus: stripeCustomerId || null,
          ref: donor.ref || null,
          cur: donor.currency || 'EUR',
          don: r.donationAmount ?? parseFloat(donor.amount),
          tip: r.savedTip ?? parseFloat(donor.fee || 0),
          tot: r.totalAmount ?? fromSmallestUnit(paymentIntent.amount, paymentIntent.currency),
          name: donorNameReal !== 'Unknown' ? donorNameReal : '',
          brand: r.cardBrand || null,
          last4: r.cardLastDigits || null,
          src: r.paymentSource || 'card',
          code: r.reference || paymentIntent.id.slice(-8).toUpperCase(),
          tpl: donor.utm?.emailTemplate || 'default',
          lang: donor.lang || 'en'
        }), { httpOnly: true, secure: req.secure || req.headers['x-forwarded-proto'] === 'https', sameSite: 'lax', maxAge: 30 * 60 * 1000, path: '/' });
      }

      // Post-donation monthly upsell: only for one-time card/wallet payments whose card was saved.
      let upsellOffer = null;
      const pmId = pm && pm.id;
      const reusable = pmId && (pm.type === 'card' || pm.type === 'link') && paymentIntent.setup_future_usage === 'off_session';
      if (!r.already && !isSubscription && reusable && stripeCustomerId) {
        const t = donor.utm || {};
        res.cookie('__upsell', upsell.makeOfferToken({
          pi: paymentIntent.id, pm: pmId, cus: stripeCustomerId,
          ref: donor.ref, sid: donor.sid, cur: donor.currency || 'EUR', don: parseFloat(donor.amount),
          email, name: donorNameReal !== 'Unknown' ? donorNameReal : '', lang: donor.lang || 'en',
          ip: donor.ip, ua: donor.ua, live: paymentIntent.livemode, vid: t.visitorId || null, mkt: t.market || null,
          trk: { sourceUrl: t.sourceUrl || null, fbp: t.fbp || null, fbc: t.fbc || null, fbclid: t.fbclid || null,
                 ttp: t.ttp || null, ttclid: t.ttclid || null, clientLocation: t.clientLocation || null, campaignOrigin: t.campaignOrigin || null, visitorId: t.visitorId || null }
        }), { httpOnly: true, secure: req.secure || req.headers['x-forwarded-proto'] === 'https', sameSite: 'lax', maxAge: 30 * 60 * 1000, path: '/' });
        upsellOffer = {
          amounts: upsell.suggestAmounts(parseFloat(donor.amount)),
          currency: donor.currency || 'EUR',
          firstCharge: upsell.firstChargeDate().toISOString(),
          donation: parseFloat(donor.amount),
          donorFirstName: donorNameReal !== 'Unknown' ? donorNameReal.trim().split(/\s+/)[0] : ''
        };
      }

      res.json({ success: true, redirectUrl: r.redirectUrl, sessionId: donor.sid || null, hasEmail: Boolean(email), upsell: upsellOffer });
    } catch (error) {
      const ref = donor?.ref || (() => { try { return JSON.parse(req.cookies.__session)?.ref; } catch (_) { return '---'; } })();
      if (error.paymentStatus) {
        StoreLog.error('confirm_failed', ref, `Payment status: ${error.paymentStatus}`);
        return res.status(400).json({ error: error.message });
      }
      StoreLog.error('confirm_failed', ref, `${error.code || 'ERROR'}: ${error.message}`);

      if (supabase) {
        let d = donor;
        if (!d) { try { d = req.cookies.__session ? JSON.parse(req.cookies.__session) : {}; } catch (_) { d = {}; } }
        await dbSafe('payment_failures insert', ref, supabase.from('payment_failures').insert({
          store_id: ctx.getStoreDbId(), source_ref: d.ref,
          endpoint: '/api/confirm-payment',
          stripe_payment_intent_id: req.body?.paymentIntentId,
          error_type: 'CONFIRM_ERROR', error_code: error.code || 'UNKNOWN',
          error_message: error.message,
          ip_address: clientIp(req),
          error_details: errorContext(req, d, { stripe_type: error.type || null })
        }));
      }

      res.status(500).json({ error: 'Failed to confirm payment' });
    }
  });

  // Auto-settle if the donor approved MB WAY / 3DS in a banking app and returned or reloaded /checkout.
  router.get('/api/check-pending-payment', async (req, res) => {
    try {
      const pendingPi = req.cookies.__pending_pi;
      if (!stripe || !pendingPi || !/^pi_[A-Za-z0-9_]+$/.test(String(pendingPi))) {
        return res.json({ settled: false });
      }
      const pi = await stripe.paymentIntents.retrieve(String(pendingPi));
      if (!pi || pi.status !== 'succeeded') {
        if (pi && pi.status === 'canceled') res.clearCookie('__pending_pi', { path: '/' });
        return res.json({ settled: false, status: pi?.status || null });
      }
      let donor = null;
      try { donor = req.cookies.__session ? JSON.parse(req.cookies.__session) : null; } catch (_) { donor = null; }
      const piSid = pi.metadata?.[sessionKey()];
      if (donor && piSid && donor.sid !== piSid) {
        return res.json({ settled: false });
      }
      if (!donor) {
        donor = await donorFromSession(piSid);
      }
      if (!donor) {
        return res.json({ settled: false });
      }
      const r = await finalizePayment({
        paymentIntentId: pi.id,
        donor,
        isSubscription: false,
        subscriptionId: null,
        via: 'browser (pending return recovery)',
        ip: clientIp(req),
        ua: req.headers['user-agent']
      });
      res.clearCookie('__session', { path: '/' });
      res.clearCookie('__pending_pi', { path: '/' });
      if (!r.email) {
        res.cookie('__receipt_tok', upsell.makeOfferToken({
          pi: pi.id,
          cus: r.stripeCustomerId || null,
          ref: donor.ref || null,
          cur: donor.currency || 'EUR',
          don: r.donationAmount ?? parseFloat(donor.amount),
          tip: r.savedTip ?? parseFloat(donor.fee || 0),
          tot: r.totalAmount ?? fromSmallestUnit(pi.amount, pi.currency),
          name: r.donorNameReal && r.donorNameReal !== 'Unknown' ? r.donorNameReal : '',
          brand: r.cardBrand || null,
          last4: r.cardLastDigits || null,
          src: r.paymentSource || 'card',
          code: r.reference || pi.id.slice(-8).toUpperCase(),
          tpl: donor.utm?.emailTemplate || 'default',
          lang: donor.lang || 'en'
        }), { httpOnly: true, secure: req.secure || req.headers['x-forwarded-proto'] === 'https', sameSite: 'lax', maxAge: 30 * 60 * 1000, path: '/' });
      }
      return res.json({
        settled: true,
        success: true,
        redirectUrl: r.redirectUrl,
        sessionId: donor.sid || null,
        hasEmail: Boolean(r.email)
      });
    } catch (err) {
      StoreLog.error('confirm_failed', '---', `check-pending-payment: ${err.message}`);
      return res.json({ settled: false });
    }
  });

  // Post-payment optional receipt/updates email capture for wallet/MB WAY donors who paid without entering an email.
  router.post('/api/receipt-email', async (req, res) => {
    try {
      const tok = upsell.readOfferToken(req.cookies.__receipt_tok);
      if (!tok || !tok.pi) {
        return res.status(400).json({ success: false, error: 'expired' });
      }
      const rawEmail = String(req.body?.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail) || rawEmail.length > 200) {
        return res.status(400).json({ success: false, error: 'invalid_email' });
      }

      let customerId = null;
      if (supabase) {
        const { data: existingCust } = await supabase.from('customers').select('id').eq('email', rawEmail).maybeSingle();
        if (existingCust) {
          customerId = existingCust.id;
        } else {
          const nowIso = new Date().toISOString();
          const realName = tok.name || 'Donor';
          const parts = realName.trim().split(/\s+/);
          const displayName = parts.length >= 2 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : realName;
          const initials = realName !== 'Donor' ? parts.map(p => p[0]).join('').substring(0, 2).toUpperCase() : '?';
          const { data: created } = await supabase.from('customers').insert({
            name: displayName,
            initials,
            email: rawEmail,
            card_holder_name: tok.name || null,
            first_donation_at: nowIso,
            last_donation_at: nowIso,
            color_gradient: ['from-blue-400 to-blue-500', 'from-violet-400 to-violet-500', 'from-rose-400 to-rose-500', 'from-emerald-400 to-emerald-500'][Math.floor(Math.random() * 4)]
          }).select('id').single();
          customerId = created?.id || null;
        }
        await dbSafe('payments receipt email update', tok.ref || '---',
          supabase.from('payments')
            .update({ customer_email: rawEmail, ...(customerId ? { customer_id: customerId } : {}) })
            .eq('stripe_payment_intent_id', tok.pi)
        );
      }

      if (stripe && tok.cus) {
        stripe.customers.update(tok.cus, { email: rawEmail }).catch(() => {});
      }

      sendDonationConfirmation({
        to: rawEmail,
        name: tok.name || '',
        currency: tok.cur || 'EUR',
        donationAmount: Number(tok.don) || 0,
        tip: Number(tok.tip) || 0,
        total: Number(tok.tot) || Number(tok.don) || 0,
        cardBrand: tok.brand || null,
        cardLast4: tok.last4 || null,
        paymentSource: tok.src || 'card',
        reference: tok.code || tok.pi.slice(-8).toUpperCase(),
        descriptor: storeConfig.statementDescriptor,
        paymentIntentId: tok.pi,
        emailTemplate: tok.tpl || 'default',
        lang: tok.lang || 'en'
      });

      res.clearCookie('__receipt_tok', { path: '/' });
      StoreLog.event('receipt_email_added', tok.ref || '---', `${rawEmail} → ${tok.pi.substring(0, 18)}…`);
      return res.json({ success: true });
    } catch (err) {
      StoreLog.error('receipt_email_failed', '---', err.message);
      return res.status(500).json({ success: false, error: 'server_error' });
    }
  });

  // Cancel an unapproved pending MB WAY (or requires_action) PaymentIntent when the donor wants to switch to Card/Wallet.
  router.post('/api/cancel-pending-mbway', async (req, res) => {
    try {
      const requestedPi = req.body?.paymentIntentId || req.cookies.__pending_pi;
      if (!stripe || !requestedPi || !/^pi_[A-Za-z0-9_]+$/.test(String(requestedPi))) {
        return res.status(400).json({ ok: false, error: 'Missing paymentIntentId' });
      }
      const piId = String(requestedPi);
      let donor = null;
      try { donor = req.cookies.__session ? JSON.parse(req.cookies.__session) : null; } catch (_) { donor = null; }

      const pi = await stripe.paymentIntents.retrieve(piId);
      const piSid = pi.metadata?.[sessionKey()];
      const cookiePending = req.cookies.__pending_pi;
      const matchesSession = (donor && piSid && donor.sid === piSid) || (cookiePending && cookiePending === pi.id);
      if (!matchesSession) {
        return res.status(403).json({ ok: false, error: 'Session mismatch' });
      }

      if (pi.status === 'succeeded') {
        const resolvedDonor = donor || (await donorFromSession(piSid));
        if (!resolvedDonor) {
          return res.json({ ok: true, alreadySucceeded: true, settled: false });
        }
        const r = await finalizePayment({
          paymentIntentId: pi.id,
          donor: resolvedDonor,
          isSubscription: false,
          subscriptionId: null,
          via: 'browser (cancel guard settled)',
          ip: clientIp(req),
          ua: req.headers['user-agent']
        });
        res.clearCookie('__session', { path: '/' });
        res.clearCookie('__pending_pi', { path: '/' });
        return res.json({
          ok: true,
          alreadySucceeded: true,
          settled: true,
          success: true,
          redirectUrl: r.redirectUrl,
          sessionId: resolvedDonor.sid || null
        });
      }

      if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) {
        await stripe.paymentIntents.cancel(pi.id, { cancellation_reason: 'abandoned' });
      }
      res.clearCookie('__pending_pi', { path: '/' });
      StoreLog.event('mbway_canceled_switch', donor?.ref || pi.metadata?.src || '---', `canceled ${pi.id.substring(0, 12)} to switch method`);
      return res.json({ ok: true, canceled: true });
    } catch (err) {
      StoreLog.error('mbway_cancel_err', '---', `cancel-pending-mbway: ${err.message}`);
      return res.status(500).json({ ok: false, error: 'Could not cancel pending attempt' });
    }
  });

  router.post('/api/store-checkout', async (req, res) => {
    try {
      if (!stripe) {
        return res.status(400).json({ error: 'Stripe not configured for this store' });
      }

      const { items } = req.body;
      if (!items || !items.length) {
        return res.status(400).json({ error: 'Cart is empty' });
      }

      const products = storeConfig.products || [];
      let total = 0;
      const validItems = [];

      for (const item of items) {
        const product = products.find(p => p.slug === item.slug);
        if (product) {
          const qty = Math.max(1, Math.min(10, parseInt(item.quantity) || 1));
          total += product.price * qty;
          validItems.push({ name: product.name, slug: product.slug, price: product.price, quantity: qty });
        }
      }

      if (total < 1) {
        return res.status(400).json({ error: 'Invalid cart total' });
      }

      const storeCurrency = storeConfig.currency || 'GBP';
      const amountInUnits = toSmallestUnit(total, storeCurrency);
      const mk = storeConfig.metadataKeys || {};
      const refCode = Math.random().toString(36).substring(2, 6).toUpperCase() + '-' + Math.random().toString(36).substring(2, 8).toUpperCase();

      const intentParams = {
        amount: amountInUnits,
        currency: storeCurrency.toLowerCase(),
        metadata: {
          [mk.storeId || 'storeId']: ctx.getStoreDbId() || '',
          [mk.storeDomain || 'storeDomain']: STORE_DOMAIN,
          [mk.referenceCode || 'referenceCode']: refCode,
          [mk.orderSummary || 'orderSummary']: validItems.map(i => `${i.quantity}x ${i.name}`).join(', ')
        },
        description: validItems.map(i => `${i.quantity}x ${i.name}`).join(', '),
        statement_descriptor_suffix: storeConfig.statementDescriptor.substring(0, 22),
        payment_details: { order_reference: refCode },
        amount_details: {
          line_items: validItems.map(item => ({
            product_name: item.name.substring(0, 26),
            product_code: (item.slug || 'item').substring(0, 12).toUpperCase().replace(/-/g, ''),
            quantity: item.quantity,
            unit_cost: toSmallestUnit(item.price, storeCurrency),
            unit_of_measure: 'ACT',
            tax: { total_tax_amount: 0 }
          }))
        }
      };

      let paymentIntent;
      try {
        paymentIntent = await stripe.paymentIntents.create({
          ...intentParams,
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' }
        });
      } catch (autoErr) {
        if (autoErr.message?.includes('payment method types') || autoErr.message?.includes('capabilities')) {
          paymentIntent = await stripe.paymentIntents.create({
            ...intentParams,
            payment_method_types: ['card']
          });
        } else {
          throw autoErr;
        }
      }

      const storeDecimals = getDecimals(storeCurrency);
      StoreLog.event('store_checkout', refCode, `${paymentIntent.id.substring(0, 18)}... - ${formatAmount(total, storeCurrency)} - ${validItems.map(i => `${i.quantity}x ${i.name}`).join(', ')}`);

      res.json({ clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id, amount: total.toFixed(storeDecimals) });
    } catch (error) {
      StoreLog.error('store_checkout', '---', `${error.code || 'ERROR'}: ${error.message}`);
      res.status(500).json({ error: 'Payment setup failed' });
    }
  });

  // One-tap monthly gift after a one-time donation. Reads the signed __upsell cookie set by
  // /api/confirm-payment (valid 30 min, single use) — the body only carries the chosen amount.
  async function subscribeUpsell(req, res) {
    const offer = upsell.readOfferToken(req.cookies.__upsell);
    if (!stripe || !offer) {
      return res.status(410).json({ success: false, error: 'offer_expired' });
    }
    const ref = offer.ref || '---';
    const monthly = Math.round(Number(req.body?.monthlyAmount) * 100) / 100;
    if (!Number.isFinite(monthly) || monthly < 1 || monthly > 1000) {
      return res.status(400).json({ success: false, error: 'invalid_amount' });
    }

    try {
      const productId = await upsell.getMonthlyProduct(stripe, storeConfig);
      const pmObj = await stripe.paymentMethods.retrieve(offer.pm);
      if (!pmObj.customer) await stripe.paymentMethods.attach(offer.pm, { customer: offer.cus });

      const firstCharge = upsell.firstChargeDate();
      const subscription = await stripe.subscriptions.create({
        customer: offer.cus,
        items: [{ price_data: {
          currency: offer.cur.toLowerCase(),
          product: productId,
          unit_amount: toSmallestUnit(monthly, offer.cur),
          recurring: { interval: 'month' }
        } }],
        default_payment_method: offer.pm,
        trial_end: Math.floor(firstCharge.getTime() / 1000), // first charge in 30 days, not today
        off_session: true,
        metadata: { campaign: offer.ref || '', lang: offer.lang || 'en', upsell: 'true', sessionRef: String(offer.sid || '').substring(0, 12), source_pi: offer.pi }
      }, { idempotencyKey: `upsell-${offer.pi}` });

      res.clearCookie('__upsell', { path: '/' });
      StoreLog.event('upsell_created', ref, `✓ ${fmtAmount(monthly, offer.cur)}/month · first charge ${firstCharge.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} · sub …${subscription.id.slice(-4)}${subscription.livemode ? '' : ' · TEST MODE'}`);

      if (supabase) {
        const { error: subErr } = await supabase.from('subscriptions').insert({
          store_id: ctx.getStoreDbId(),
          stripe_subscription_id: subscription.id,
          stripe_customer_id: offer.cus,
          stripe_price_id: subscription.items?.data?.[0]?.price?.id || null,
          stripe_product_id: productId,
          source_ref: offer.ref,
          amount: monthly,
          currency: offer.cur,
          interval: 'month',
          status: dbSubStatus(subscription.status),
          current_period_end: firstCharge.toISOString(),
          renewal_count: 0,
          total_collected: 0,
          customer_email: offer.email || null,
          customer_name: offer.name || null,
          metadata: { ref: offer.ref, sid: offer.sid, upsell: true, source_pi: offer.pi, first_charge_at: firstCharge.toISOString(), trial: subscription.status === 'trialing', livemode: subscription.livemode }
        });
        if (subErr) StoreLog.error('subscription_save_failed', ref, subErr.message);
      }

      const host = req.get('host') || STORE_DOMAIN;
      const proto = /^(localhost|127\.)/.test(host) ? 'http' : 'https';
      const manageUrl = `${proto}://${host}/donation/manage?s=${subscription.id}&t=${upsell.cancelToken(subscription.id)}`;
      if (offer.email) {
        sendSubscriptionConfirmation({
          to: offer.email, name: offer.name, lang: offer.lang, currency: offer.cur,
          monthly, firstCharge, manageUrl, subscriptionId: subscription.id
        });
      }

      // Meta/TikTok "Subscribe" (server-side) via the campaign that owns the pixel.
      const campaignUrl = resolveCampaignCallbackUrl({ utm: offer.trk }, offer.ref);
      if (campaignUrl) {
        fetch(`${campaignUrl}/api/subscription-callback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify({
            secret: CALLBACK_SECRET,
            subscription: { id: subscription.id, monthly, currency: offer.cur, campaign: offer.ref, livemode: subscription.livemode },
            donor: { email: offer.email, name: offer.name, ipAddress: offer.ip, userAgent: offer.ua },
            tracking: offer.trk
          })
        }).then((r) => {
          if (!r.ok) StoreLog.error('callback_failed', ref, `subscription-callback HTTP ${r.status}`);
        }).catch((err) => StoreLog.error('callback_failed', ref, `subscription-callback: ${err.message}`));
      }

      res.json({ success: true, subscriptionId: subscription.id, monthly, currency: offer.cur, firstCharge: firstCharge.toISOString() });
    } catch (error) {
      StoreLog.error('upsell_failed', ref, `${error.code || 'ERROR'}: ${error.message}`);
      res.status(error.type === 'StripeCardError' ? 402 : 500).json({ success: false, error: 'subscription_failed' });
    }
  }

  // What donors do on the offer screen (shown / other amount / declined / closed / left the page),
  // so a zero take rate can be told apart from a broken screen. Logs only; no personal data.
  const UPSELL_EVENTS = new Set(['shown', 'other_open', 'accept_click', 'declined', 'closed', 'left_page']);
  router.post('/api/upsell/event', express.text({ type: '*/*', limit: '2kb' }), (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const type = String(body?.type || '');
    if (!UPSELL_EVENTS.has(type)) return res.status(204).end();
    const offer = upsell.readOfferToken(req.cookies.__upsell);
    const amount = Number(body?.amount);
    const secs = Math.round(Number(body?.secs) || 0);
    const after = secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s` : `${secs}s`;
    const cur = offer?.cur || 'EUR';
    const chips = offer ? upsell.suggestAmounts(offer.don).map((a, i) => fmtAmount(a, cur) + (i === 1 ? '★' : '')).join(' / ') : '';
    const msg = {
      shown: `monthly offer shown (${chips || 'no offer cookie'})`,
      other_open: `opened "other amount"`,
      declined: `✗ no thanks after ${after}`,
      closed: `✗ closed (✕) after ${after}`,
      left_page: `✗ left the page after ${after}`,
      accept_click: `tapped yes (${fmtAmount(amount, cur)}/month)`
    }[type];
    StoreLog.event(`upsell_${type}`, offer?.ref || '---', msg);
    res.status(204).end();
  });

  // Checkout monitor (public/js/checkout-monitor.js): browser errors + granular timeline + exit state.
  const EXIT_STAGES = new Set([
    'page_loaded', 'form_loading', 'form_ready', 'amount_changed', 'tip_changed',
    'name_focused', 'email_focused', 'email_typing', 'email_valid', 'pe_visible',
    'method_selected', 'card_typing', 'card_complete', 'pay_tapped',
    'intent_created', 'confirm_started', 'declined'
  ]);
  // Persist checkout stages/results so the payment-layer funnel can be queried later (Railway logs reset on every deploy).
  // Uses the campaign funnel_events table; fire-and-forget, never blocks or breaks the checkout.
  function persistCheckoutEvent(req, eventType, extra, fallback) {
    if (!supabase) return;
    try {
      let d = {};
      try { d = JSON.parse(req.cookies.__session || '{}'); } catch (_) { d = {}; }
      const fb = (fallback && typeof fallback === 'object') ? fallback : {};
      const ref = d.ref || (fb.ref ? String(fb.ref).slice(0, 60) : null) || 'unknown';
      const sid = d.sid || (fb.sid ? String(fb.sid).slice(0, 12) : '') || '';
      const vid = d.utm?.visitorId || (fb.vid ? String(fb.vid).slice(0, 64) : null);
      const rawAmt = d.amount != null ? d.amount : fb.amt;
      const amt = rawAmt != null && !isNaN(parseFloat(rawAmt)) ? parseFloat(rawAmt) : null;
      const cur = d.currency || (fb.cur ? String(fb.cur).slice(0, 10) : null);
      const lang = d.lang || (fb.lang ? String(fb.lang).slice(0, 12) : null);
      const utmContent = d.utm?.utm_content || (fb.utm_content ? String(fb.utm_content).slice(0, 160) : null);
      const utmCampaign = d.utm?.utm_campaign || (fb.utm_campaign ? String(fb.utm_campaign).slice(0, 120) : null);
      const rawInit = d.utm?.initialAmount != null ? d.utm.initialAmount : fb.initAmt;
      const initAmt = rawInit != null && !isNaN(Number(rawInit)) ? Number(rawInit) : null;
      const abVar = (extra && (extra.variant || extra.ab_variant)) || (d.utm && d.utm.variant === 'variant_b' ? 'variant_b' : 'control');
      supabase.from('funnel_events').insert({
        campaign_slug: String(ref).slice(0, 60),
        event_type: eventType,
        visitor_id: vid,
        ip_address: d.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || null,
        country: d.utm?.clientLocation?.countryCode || null,
        amount: amt,
        currency: cur,
        store_domain: STORE_DOMAIN,
        device_type: forensics.deviceLabel(req.headers['user-agent']),
        extra: Object.assign({
          session: String(sid).slice(0, 12),
          lang,
          variant: abVar,
          utm_content: utmContent,
          utm_campaign: utmCampaign,
          initial_amount: initAmt
        }, extra)
      }).then(({ error }) => { if (error) console.error('[checkout-events] insert failed:', error.message); }, () => {});
    } catch (_) { /* never break the checkout for telemetry */ }
  }

  function buildTelemetrySnapshot(body, short) {
    const cleanNum = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    const tl = Array.isArray(body.timeline)
      ? body.timeline.slice(-35).map((item) => Array.isArray(item) ? [Number(item[0]) || 0, String(item[1] || '').slice(0, 32)] : String(item).slice(0, 40))
      : null;
    return {
      stage: String(body.stage || 'page_loaded').slice(0, 24),
      secs: Number(body.secs) || 0,
      method: short(body.method, 24),
      express_wallets: Array.isArray(body.express_wallets) ? body.express_wallets.map((w) => String(w).slice(0, 20)).slice(0, 6) : null,
      pe_visible_ms: cleanNum(body.pe_visible_ms),
      max_scroll_pct: cleanNum(body.max_scroll_pct),
      current_amount: cleanNum(body.current_amount),
      current_tip: cleanNum(body.current_tip),
      anon: typeof body.anon === 'boolean' ? body.anon : null,
      email_state: short(body.email_state, 16),
      email_errs: Number(body.email_errs) || 0,
      form_errs: Number(body.form_errs) || 0,
      pay_taps: Number(body.pay_taps) || 0,
      amount_changes: Number(body.amount_changes) || 0,
      tip_changes: Number(body.tip_changes) || 0,
      iab: short(body.iab, 16),
      timeline: tl
    };
  }

  router.post('/api/client/report', express.text({ type: '*/*', limit: '12kb' }), (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const short = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
    const fb = body?._m;
    if (body?.t === 'loaded') {
      persistCheckoutEvent(req, 'Checkout_PageLoaded', {
        variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined),
        vw: Number(body.vw) || null,
        vh: Number(body.vh) || null,
        dpr: Number(body.dpr) || null,
        iab: short(body.iab, 16),
        stripe_js: !!body.stripe_js,
        init_amount: body.init_amount != null ? Number(body.init_amount) : null,
        init_tip: body.init_tip != null ? Number(body.init_tip) : null,
        perf_ms: Number(body.perf_ms) || null
      }, fb);
    } else if (body?.t === 'attempt') {
      persistCheckoutEvent(req, 'Checkout_Attempt', {
        variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined),
        result: String(body.result || '').slice(0, 24), ms: Number(body.ms) || 0, pi: short(body.pi, 40),
        pi_status: short(body.pi_status, 32),
        method: short(body.method, 24), decline_code: short(body.decline_code, 40), error_code: short(body.code, 40), error_type: short(body.error_type, 30)
      }, fb);
    } else if (body?.t === 'methods') {
      // Once per page: what this browser could pay with (wallet availability) and how long the form took to load.
      const wallets = Array.isArray(body.wallets) ? body.wallets.map((w) => String(w).slice(0, 20)).slice(0, 6) : [];
      const expressWallets = Array.isArray(body.express_wallets) ? body.express_wallets.map((w) => String(w).slice(0, 20)).slice(0, 6) : null;
      persistCheckoutEvent(req, 'Checkout_Methods', {
        variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined),
        wallets, express_wallets: expressWallets, payment_request_api: !!body.pr_api, apple_pay_session: !!body.apple_session, ready_ms: Number(body.ready_ms) || 0,
        wallet_check: short(body.wallet_check, 40), ua: String(req.headers['user-agent'] || '').slice(0, 400)
      }, fb);
      StoreLog.paymentForm(wallets, Number(body.ready_ms) || 0);
    } else if (body?.t === 'progress' && EXIT_STAGES.has(body.stage)) {
      persistCheckoutEvent(req, 'Checkout_Snapshot', Object.assign({ variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined) }, buildTelemetrySnapshot(body, short)), fb);
    } else if (body?.t === 'exit' && EXIT_STAGES.has(body.stage)) {
      persistCheckoutEvent(req, 'Checkout_Exit', Object.assign({ variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined) }, buildTelemetrySnapshot(body, short)), fb);
    } else if (body?.t === 'error') {
      persistCheckoutEvent(req, 'Checkout_Error', { variant: body.ab_variant === 'variant_b' ? 'variant_b' : (body.ab_variant === 'control' ? 'control' : undefined), kind: String(body.kind || '').slice(0, 20), msg: String(body.msg || '').slice(0, 160), src: short(body.src, 120), line: Number(body.line) || null, code: String(body.code || '').slice(0, 40), stage: String(body.stage || '').slice(0, 24), secs: Number(body.secs) || 0 }, fb);
    }
    if (body?.t === 'attempt') {
      // Browser-measured result of one Pay tap: lets us split 3DS waits and outcomes by device.
      const ua = String(req.headers['user-agent'] || '');
      const result = ['paid', 'declined', 'error', 'pending'].includes(body.result) ? body.result : 'error';
      const method = body.method ? String(body.method).replace(/[^\w]/g, '').slice(0, 24) : null;
      StoreLog.attempt(forensics.deviceLabel(ua), result, Number(body.ms) || 0, method);
      if (result !== 'pending') StoreLog.chosenMethod(method);
    } else if (body?.t === 'exit') {
      if (EXIT_STAGES.has(body.stage)) StoreLog.checkoutExit(body.stage);
    } else if (body?.t === 'error') {
      const kind = String(body.kind || 'js').replace(/[^\w]/g, '').slice(0, 20);
      const msg = String(body.msg || '').replace(/\s+/g, ' ').slice(0, 200);
      const src = String(body.src || '').replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '').slice(0, 80);
      const ua = String(req.headers['user-agent'] || '');
      const device = `${/iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : 'desktop'}${/FBAN|FBAV|FB_IAB/.test(ua) ? ' FB app' : /Instagram/.test(ua) ? ' IG app' : ''}`;
      if (msg) {
        // Signature ignores numbers so "timeout after 3012ms" variants count as one error type.
        const sig = `${kind}|${msg.replace(/\d+/g, '#')}|${src}`;
        StoreLog.clientError(sig, `${kind}: ${msg}${body.code ? ' [' + String(body.code).slice(0, 40) + ']' : ''}${src ? ' · ' + src + (body.line ? ':' + Number(body.line) : '') : ''} · at ${String(body.stage || '?').replace(/_/g, ' ')} · ${device}`);
      }
    }
    res.status(204).end();
  });

  router.post('/api/upsell/subscribe', subscribeUpsell);
  router.post('/api/create-subscription-upsell', subscribeUpsell); // legacy path used by checkout-donor-v2

  // Self-serve management page linked from the confirmation email (HMAC token, no login).
  function managePage(res, { title, body, lang }) {
    res.set('Cache-Control', 'no-store').send(`<!DOCTYPE html><html lang="${lang || 'en'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><meta name="robots" content="noindex"></head>
<body style="margin:0;background:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937">
<div style="max-width:440px;margin:0 auto;padding:40px 16px"><div style="background:#fff;border:1px solid #e8ebee;border-radius:16px;padding:28px 22px;text-align:center">
${body}</div></div></body></html>`);
  }

  function manageStrings(lang) {
    const l = (CHECKOUT_LOCALE[lang] || CHECKOUT_LOCALE.en).upsell || CHECKOUT_LOCALE.en.upsell;
    return l.manage;
  }

  router.get('/donation/manage', async (req, res) => {
    const { s, t } = req.query;
    if (!stripe || !s || !upsell.checkCancelToken(String(s), String(t || ''))) {
      return res.status(404).send('Not found');
    }
    try {
      const sub = await stripe.subscriptions.retrieve(String(s));
      const lang = sub.metadata?.lang || 'en';
      const m = manageStrings(lang);
      const amount = fmtAmount(fromSmallestUnit(sub.items.data[0].price.unit_amount, sub.currency), sub.currency.toUpperCase());
      if (sub.status === 'canceled') {
        return managePage(res, { title: m.title, lang, body: `<h1 style="font-size:20px;margin:0 0 8px">${m.alreadyCanceled}</h1><p style="color:#6b7280;font-size:14px;margin:0">${m.noMoreCharges}</p>` });
      }
      const next = new Date((sub.trial_end || sub.current_period_end) * 1000).toLocaleDateString(lang, { day: 'numeric', month: 'long', year: 'numeric' });
      managePage(res, { title: m.title, lang, body: `
<h1 style="font-size:20px;margin:0 0 8px">${m.title}</h1>
<p style="color:#4b5563;font-size:15px;margin:0 0 4px"><strong>${amount}</strong> ${m.perMonth}</p>
<p style="color:#6b7280;font-size:13px;margin:0 0 22px">${m.nextCharge} ${next}</p>
<form method="post" action="/donation/manage">
<input type="hidden" name="s" value="${String(s).replace(/[^\w]/g, '')}"><input type="hidden" name="t" value="${String(t).replace(/[^\w-]/g, '')}">
<button style="width:100%;padding:14px;border:0;border-radius:12px;background:#dc2626;color:#fff;font-weight:700;font-size:15px;cursor:pointer">${m.cancelButton}</button>
</form>` });
    } catch (err) {
      StoreLog.error('subscription_manage', String(s).substring(0, 12), err.message);
      res.status(404).send('Not found');
    }
  });

  router.post('/donation/manage', express.urlencoded({ extended: false }), async (req, res) => {
    const s = String(req.body?.s || '');
    const t = String(req.body?.t || '');
    if (!stripe || !s || !upsell.checkCancelToken(s, t)) return res.status(404).send('Not found');
    try {
      const sub = await stripe.subscriptions.retrieve(s);
      const lang = sub.metadata?.lang || 'en';
      const m = manageStrings(lang);
      if (sub.status !== 'canceled') await stripe.subscriptions.cancel(s);
      StoreLog.event('subscription_cancelled', sub.metadata?.campaign || '---', `${s} cancelled by donor`);
      if (supabase) {
        await dbSafe('subscriptions cancel', s, supabase.from('subscriptions')
          .update({ status: 'canceled', canceled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq('stripe_subscription_id', s));
      }
      managePage(res, { title: m.title, lang, body: `<h1 style="font-size:20px;margin:0 0 8px">${m.canceled}</h1><p style="color:#6b7280;font-size:14px;margin:0">${m.noMoreCharges}</p>` });
    } catch (err) {
      StoreLog.error('subscription_manage', s.substring(0, 12), err.message);
      res.status(500).send('Something went wrong. Please reply to your confirmation email and we will cancel it for you.');
    }
  });

  return router;
};
