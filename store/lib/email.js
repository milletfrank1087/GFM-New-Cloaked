const { Resend } = require('resend');
const { StoreLog } = require('./logger');
const { formatAmount } = require('./currency');

const BRAND_NAME = process.env.RESEND_BRAND || 'RiseHope';
const FROM_ADDRESS = process.env.RESEND_FROM || `${BRAND_NAME} <receipts@risehope.online>`;
const REPLY_TO = process.env.RESEND_REPLY_TO || '';

const apiKey = process.env.RESEND_API_KEY || '';
const resend = apiKey ? new Resend(apiKey) : null;

const WALLET_LABELS = {
  apple_pay: 'Apple Pay',
  google_pay: 'Google Pay',
  paypal: 'PayPal',
  venmo: 'Venmo',
  link: 'Link'
};

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstNameOf(name) {
  const raw = String(name || '').trim();
  if (!raw || /^(anonymous|unknown)$/i.test(raw)) return '';
  return raw.split(/\s+/)[0];
}

// Portuguese donors (donor.lang === 'pt', the same exact key CHECKOUT_LOCALE uses) get a Portuguese receipt on the default
// template. Every other language, and the 'sanctuary' petition template, is unchanged. `pt` below means "render in Portuguese".
const isPortuguese = (lang) => lang === 'pt';

const PT_LABELS = { donation: 'Donativo', tip: 'Gorjeta', total: 'Total', method: 'Método de pagamento', reference: 'Referência', date: 'Data' };
const EN_LABELS = { donation: 'Donation', tip: 'Tip', total: 'Total', method: 'Payment method', reference: 'Reference', date: 'Date' };

// Same style as the Portuguese pages (€26,25 / €1.250), but a receipt always shows cents. Other currencies keep the shared formatter.
function formatAmountPt(amount, currency) {
  if (String(currency || 'EUR').toUpperCase() !== 'EUR') return formatAmount(amount, currency);
  const n = Number(amount) || 0;
  const cents = Math.round(Math.abs(n) * 100);
  const whole = String(Math.trunc(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${n < 0 && cents ? '-' : ''}€${whole},${String(cents % 100).padStart(2, '0')}`;
}

function paymentMethodLabel(source, brand, last4, pt) {
  if (source && WALLET_LABELS[source]) {
    const base = WALLET_LABELS[source];
    return last4 ? `${base} (•••• ${last4})` : base;
  }
  const b = brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : (pt ? 'Cartão' : 'Card');
  return last4 ? `${b} ${pt ? 'terminado em' : 'ending in'} ${last4}` : b;
}

function buildRows({ donationFormatted, tipFormatted, totalFormatted, hasTip, method, reference, dateStr, pt }) {
  const L = pt ? PT_LABELS : EN_LABELS;
  const rows = [];
  if (hasTip) {
    rows.push([L.donation, donationFormatted, false]);
    rows.push([L.tip, tipFormatted, false]);
    rows.push([L.total, totalFormatted, true]);
  } else {
    rows.push([L.donation, totalFormatted, true]);
  }
  rows.push(['__divider__', '', false]);
  if (method) rows.push([L.method, method, false]);
  rows.push([L.reference, reference, false]);
  rows.push([L.date, dateStr, false]);
  return rows;
}

function rowsToHtml(rows) {
  return rows.map(([label, value, strong]) => {
    if (label === '__divider__') {
      return '<tr><td colspan="2" style="padding:8px 0;"><div style="height:1px;background:#e4efe9;"></div></td></tr>';
    }
    const valStyle = strong
      ? 'padding:6px 0;text-align:right;font-weight:700;color:#111827;font-size:15px;'
      : 'padding:6px 0;text-align:right;font-weight:600;color:#111827;';
    const labelStyle = strong
      ? 'padding:6px 0;color:#111827;font-weight:700;font-size:15px;'
      : 'padding:6px 0;color:#6b7280;';
    return `<tr><td style="${labelStyle}">${escapeHtml(label)}</td><td style="${valStyle}">${escapeHtml(value)}</td></tr>`;
  }).join('');
}

function rowsToText(rows, pad = 16) {
  return rows
    .filter(([label]) => label !== '__divider__')
    .map(([label, value]) => `${(label + ':').padEnd(pad)}${value}`)
    .join('\n');
}

function buildDescriptorNotice(descriptor, isSanctuary, pt) {
  const label = isSanctuary ? 'RISEHOPE' : (descriptor || BRAND_NAME);
  if (!label) return { html: '', text: '' };
  const safe = escapeHtml(label);
  const textColor = isSanctuary ? '#646960' : '#6b7280';
  const strongColor = isSanctuary ? '#263e33' : '#374151';
  if (pt) {
    return {
      html: `<p style="margin:14px 28px 0 28px;font-size:12px;line-height:1.5;color:${textColor};text-align:center;">
        No extrato bancário, esta transação aparecerá como <strong style="color:${strongColor};">${safe}</strong> &mdash; é a designação do nosso processamento de pagamentos seguro.
      </p>`,
      text: `No extrato bancário, esta transação aparecerá como ${label} -- é a designação do nosso processamento de pagamentos seguro.`
    };
  }
  return {
    html: `<p style="margin:14px 28px 0 28px;font-size:12px;line-height:1.5;color:${textColor};text-align:center;">
        On your bank statement, this transaction will appear as <strong style="color:${strongColor};">${safe}</strong> &mdash; that&rsquo;s our secure payment processing descriptor.
      </p>`,
    text: `On your bank statement, this transaction will appear as ${label} -- that's our secure payment processing descriptor.`
  };
}

const EMAIL_TEMPLATES = {
  default: {
    subject: 'Thank you for your generous donation',
    brandColor: '#00a85a',
    tagline: 'Confirmation of your donation',
    heading: (g) => `Thank you${g ? ', ' + g : ''}.`,
    body: [
      'Your donation has arrived &mdash; and it truly moves us. Generosity like yours, often from people we may never get to meet, is what carries families through their hardest days.',
      'Every gift, no matter its size, becomes real comfort and hope for someone who needs it. Thank you for being part of that.'
    ],
    signoff: `With heartfelt gratitude,<br>The ${escapeHtml(BRAND_NAME)} Team`,
    footerText: 'This is a confirmation of a payment you made. Please keep it for your records.',
    textBody: [
      'Your donation has arrived -- and it truly moves us. Generosity like yours, often from people we may never get to meet, is what carries families through their hardest days.',
      'Every gift, no matter its size, becomes real comfort and hope for someone who needs it. Thank you for being part of that.'
    ],
    textSignoff: `With heartfelt gratitude,\nThe ${BRAND_NAME} Team`
  },
  sanctuary: {
    subject: 'Official Receipt: Your calf sanctuary sponsorship is confirmed',
    brandColor: '#2d5140',
    tagline: 'Emergency Neonatal Calf Rescue &bull; Congressional Docket #AGR-2026-884',
    heading: (g) => `Thank you${g ? ', ' + g : ''} &mdash; orphaned calves are receiving warm care tonight because of you.`,
    body: [
      'Your sponsorship has been recorded in the Frontline Calf Rescue registry and is already being directed toward emergency nursery stalls, warm colostrum formula bottles, and around-the-clock veterinary triage for vulnerable newborn calves across our sanctuary network.',
      'Calves arriving from commercial livestock barns &mdash; including fragile newborns like baby Barnaby who needed intensive incubator care &mdash; receive fresh thermal straw bedding, electrolyte replenishment, and lifetime sanctuary pasture protection where they will never face an auction ring.'
    ],
    signoff: 'With profound gratitude for standing with them,<br><strong>Frontline Calf Rescue Team</strong>',
    footerText: 'Frontline Calf Rescue is an independent citizen advocacy coalition and frontline animal rescue fund (Docket #AGR-2026-884). Contributions directly underwrite emergency veterinary rescue and nursery care.',
    textBody: [
      'Your sponsorship has been recorded in the Frontline Calf Rescue registry and is already being directed toward emergency nursery stalls, warm colostrum formula bottles, and around-the-clock veterinary triage for vulnerable newborn calves across our sanctuary network.',
      'Calves arriving from commercial livestock barns -- including fragile newborns like baby Barnaby who needed intensive incubator care -- receive fresh thermal straw bedding, electrolyte replenishment, and lifetime sanctuary pasture protection where they will never face an auction ring.'
    ],
    textSignoff: 'With profound gratitude for standing with them,\nFrontline Calf Rescue Team'
  }
};

// Portuguese counterpart of EMAIL_TEMPLATES.default: same structure and meaning, no new claims.
const PT_DEFAULT_TEMPLATE = {
  subject: 'Obrigado pelo seu donativo',
  brandColor: '#00a85a',
  tagline: 'Confirmação do seu donativo',
  heading: (g) => `Obrigado${g ? ', ' + g : ''}.`,
  body: [
    'O seu donativo chegou &mdash; e comove-nos verdadeiramente. É a generosidade de quem nos apoia, muitas vezes pessoas que nunca chegaremos a conhecer, que ajuda as famílias a atravessar os dias mais difíceis.',
    'Cada contributo, seja qual for o valor, transforma-se em conforto e esperança reais para quem mais precisa. Obrigado por fazer parte disto.'
  ],
  signoff: `Com sincera gratidão,<br>A equipa ${escapeHtml(BRAND_NAME)}`,
  footerText: 'Esta é a confirmação de um pagamento que efetuou. Guarde-a para os seus registos.',
  textBody: [
    'O seu donativo chegou -- e comove-nos verdadeiramente. É a generosidade de quem nos apoia, muitas vezes pessoas que nunca chegaremos a conhecer, que ajuda as famílias a atravessar os dias mais difíceis.',
    'Cada contributo, seja qual for o valor, transforma-se em conforto e esperança reais para quem mais precisa. Obrigado por fazer parte disto.'
  ],
  textSignoff: `Com sincera gratidão,\nA equipa ${BRAND_NAME}`
};

// `pt` only ever applies to the default template; the 'sanctuary' petition receipts stay English.
function usePortuguese(templateId, lang) {
  return isPortuguese(lang) && templateId !== 'sanctuary';
}

function getTemplate(templateId, pt) {
  if (pt) return PT_DEFAULT_TEMPLATE;
  return EMAIL_TEMPLATES[templateId] || EMAIL_TEMPLATES.default;
}

function buildHtml({ greeting, rows, descriptor, templateId, pt }) {
  const isSanctuary = templateId === 'sanctuary';
  const notice = buildDescriptorNotice(descriptor, isSanctuary, pt);
  const t = getTemplate(templateId, pt);
  const safeGreeting = escapeHtml(greeting);

  if (isSanctuary) {
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f8f6ef;font-family:'DM Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#263e33;">
  <div style="max-width:540px;margin:0 auto;padding:32px 20px;">
    <div style="text-align:center;margin-bottom:20px;">
      <div style="font-family:Georgia,serif;font-size:24px;font-weight:400;color:#263e33;letter-spacing:-0.5px;">Frontline <span style="font-family:'DM Sans',sans-serif;font-size:11px;font-weight:700;letter-spacing:2px;color:#646960;text-transform:uppercase;">CALF RESCUE</span></div>
      <div style="display:inline-block;margin-top:6px;padding:3px 10px;border-radius:100px;background:#eaf0e5;border:1px solid #d8dccf;font-size:11px;font-weight:600;color:#486044;">Docket #AGR-2026-884 &bull; Certified Citizen Inscription</div>
    </div>
    <div style="background:#fffefa;border:1px solid #d8dccf;border-radius:10px;box-shadow:0 8px 30px rgba(38,62,51,0.05);overflow:hidden;">
      <div style="padding:28px 28px 8px 28px;">
        <h1 style="margin:0 0 14px 0;font-family:Georgia,serif;font-size:21px;font-weight:400;line-height:1.25;color:#263e33;">${t.heading(safeGreeting)}</h1>
        ${t.body.map(p => `<p style="margin:0 0 14px 0;font-size:14.5px;line-height:1.6;color:#486044;">${p}</p>`).join('\n        ')}
      </div>
      <div style="margin:0 24px 20px 24px;background:#eaf0e5;border:1px solid #d8dccf;border-radius:8px;padding:14px 18px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13.5px;color:#263e33;">
          ${rowsToHtml(rows)}
        </table>
      </div>
      <div style="padding:0 28px 20px 28px;">
        <p style="margin:0;font-size:14px;line-height:1.55;color:#486044;">
          ${t.signoff}
        </p>
      </div>
      ${notice.html}
      <div style="height:20px;"></div>
    </div>
    <p style="margin:18px 0 0 0;text-align:center;font-size:11px;line-height:1.5;color:#646960;">
      ${escapeHtml(t.footerText)}
    </p>
  </div>
</body>
</html>`;
  }

  return `<!DOCTYPE html>
<html lang="${pt ? 'pt' : 'en'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;">
  <div style="max-width:540px;margin:0 auto;padding:32px 20px;">
    <div style="text-align:center;margin-bottom:18px;">
      <div style="font-size:22px;font-weight:700;color:${t.brandColor};letter-spacing:-0.3px;">${escapeHtml(BRAND_NAME)}</div>
      <div style="font-size:12px;color:#9ca3af;margin-top:2px;">${t.tagline}</div>
    </div>
    <div style="background:#ffffff;border:1px solid #e8ebee;border-radius:14px;overflow:hidden;">
      <div style="padding:28px 28px 6px 28px;">
        <h1 style="margin:0 0 14px 0;font-size:20px;font-weight:700;color:#111827;">${t.heading(safeGreeting)}</h1>
        ${t.body.map(p => `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.6;color:#4b5563;">${p}</p>`).join('\n        ')}
      </div>
      <div style="margin:0 28px 22px 28px;background:#f7faf8;border:1px solid #e4efe9;border-radius:10px;padding:14px 20px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#374151;">
          ${rowsToHtml(rows)}
        </table>
      </div>
      <div style="padding:0 28px 24px 28px;">
        <p style="margin:0;font-size:14px;line-height:1.55;color:#4b5563;">
          ${t.signoff}
        </p>
      </div>
      ${notice.html}
      <div style="height:24px;"></div>
    </div>
    <p style="margin:18px 0 0 0;text-align:center;font-size:11px;line-height:1.5;color:#9ca3af;">
      ${escapeHtml(t.footerText)}
    </p>
  </div>
</body>
</html>`;
}

function buildText({ greeting, rows, descriptor, templateId, pt }) {
  const notice = buildDescriptorNotice(descriptor, false, pt);
  const t = getTemplate(templateId, pt);
  const headingText = t.heading(greeting || '').replace(/&mdash;/g, '--').replace(/&[a-z]+;/g, '');
  const lines = [headingText, ''];
  for (const p of t.textBody) {
    lines.push(p, '');
  }
  lines.push(rowsToText(rows, pt ? 22 : 16), '', t.textSignoff);
  if (notice.text) {
    lines.push('', notice.text);
  }
  lines.push('', t.footerText);
  return lines.join('\n');
}

function buildEmail(opts) {
  const {
    name, currency, reference,
    donationAmount, tip, total,
    cardBrand, cardLast4, paymentSource,
    descriptor, emailTemplate, lang
  } = opts || {};
  const ref = reference || '---';
  const cur = currency || 'EUR';
  const donationNum = Number(donationAmount);
  const tipNum = Number(tip) || 0;
  const totalNum = Number(total) || (Number.isFinite(donationNum) ? donationNum + tipNum : 0);
  const hasTip = tipNum > 0;
  const templateId = emailTemplate || 'default';
  const pt = usePortuguese(templateId, lang);
  const money = pt ? formatAmountPt : formatAmount;

  const rows = buildRows({
    donationFormatted: money(Number.isFinite(donationNum) ? donationNum : totalNum, cur),
    tipFormatted: money(tipNum, cur),
    totalFormatted: money(totalNum, cur),
    hasTip,
    method: paymentMethodLabel(paymentSource, cardBrand, cardLast4, pt),
    reference: ref,
    dateStr: new Date().toLocaleDateString(pt ? 'pt-PT' : 'en-GB', { year: 'numeric', month: 'long', day: 'numeric' }),
    pt
  });

  const greeting = firstNameOf(name);
  const t = getTemplate(templateId, pt);
  return {
    subject: t.subject,
    html: buildHtml({ greeting, rows, descriptor, templateId, pt }),
    text: buildText({ greeting, rows, descriptor, templateId, pt })
  };
}

async function sendDonationConfirmation(opts) {
  const { to, reference, paymentIntentId } = opts || {};
  const ref = reference || '---';
  try {
    if (!resend) {
      StoreLog.error('email_failed', ref, 'RESEND_API_KEY not set; skipping confirmation email');
      return;
    }
    if (!to) {
      StoreLog.error('email_failed', ref, 'no recipient email; skipping confirmation email');
      return;
    }

    const { subject, html, text } = buildEmail(opts);
    const payload = { from: FROM_ADDRESS, to: [to], subject, html, text };
    if (REPLY_TO) payload.replyTo = REPLY_TO;
    const options = paymentIntentId ? { idempotencyKey: `donation-confirmation-${paymentIntentId}` } : undefined;

    const { data, error } = await resend.emails.send(payload, options);
    if (error) {
      StoreLog.error('email_failed', ref, `Resend: ${error.message || JSON.stringify(error)}`);
      return;
    }
    StoreLog.event('email_sent', ref, `→ ${to} (${data && data.id ? data.id : 'no-id'})`);
  } catch (err) {
    StoreLog.error('email_failed', ref, err && err.message ? err.message : String(err));
  }
}

// Monthly gift confirmation (post-donation upsell): amount, first charge date, one-click cancel link.
async function sendSubscriptionConfirmation(opts) {
  const { to, name, lang, currency, monthly, firstCharge, manageUrl, subscriptionId } = opts || {};
  const ref = subscriptionId ? subscriptionId.substring(0, 12) : '---';
  try {
    if (!resend || !to) {
      StoreLog.error('email_failed', ref, !resend ? 'RESEND_API_KEY not set; skipping subscription email' : 'no recipient');
      return;
    }
    const { CHECKOUT_LOCALE } = require('./locale');
    const u = ((CHECKOUT_LOCALE[lang] || CHECKOUT_LOCALE.en).upsell || CHECKOUT_LOCALE.en.upsell).email;
    const greeting = firstNameOf(name);
    const heading = u.heading.replace('{name}', greeting ? ', ' + escapeHtml(greeting) : '');
    const amount = formatAmount(Number(monthly), currency || 'EUR');
    const dateStr = new Date(firstCharge).toLocaleDateString(lang || 'en', { day: 'numeric', month: 'long', year: 'numeric' });
    const rows = [[u.amount, amount, true], [u.first, dateStr, false]];

    const html = `<!DOCTYPE html><html lang="${escapeHtml(lang || 'en')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1f2937;">
  <div style="max-width:540px;margin:0 auto;padding:32px 20px;">
    <div style="text-align:center;margin-bottom:18px;font-size:22px;font-weight:700;color:#00a85a;">${escapeHtml(BRAND_NAME)}</div>
    <div style="background:#ffffff;border:1px solid #e8ebee;border-radius:14px;overflow:hidden;padding:28px;">
      <h1 style="margin:0 0 14px 0;font-size:20px;font-weight:700;color:#111827;">${heading}</h1>
      <p style="margin:0 0 16px 0;font-size:15px;line-height:1.6;color:#4b5563;">${escapeHtml(u.body)}</p>
      <div style="background:#f7faf8;border:1px solid #e4efe9;border-radius:10px;padding:14px 20px;margin-bottom:20px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;color:#374151;">${rowsToHtml(rows)}</table>
      </div>
      <p style="margin:0 0 12px 0;font-size:14px;color:#4b5563;">${escapeHtml(u.cancel)}</p>
      <a href="${escapeHtml(manageUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#111827;color:#ffffff;font-weight:700;font-size:14px;text-decoration:none;">${escapeHtml(u.cancelButton)}</a>
    </div>
  </div>
</body></html>`;
    const text = [heading.replace(/&[a-z#0-9]+;/g, ''), '', u.body, '', rowsToText(rows), '', u.cancel, manageUrl].join('\n');

    const payload = { from: FROM_ADDRESS, to: [to], subject: u.subject, html, text };
    if (REPLY_TO) payload.replyTo = REPLY_TO;
    const { data, error } = await resend.emails.send(payload, { idempotencyKey: `subscription-confirmation-${subscriptionId}` });
    if (error) {
      StoreLog.error('email_failed', ref, `Resend: ${error.message || JSON.stringify(error)}`);
      return;
    }
    StoreLog.event('email_sent', ref, `subscription → ${to} (${data && data.id ? data.id : 'no-id'})`);
  } catch (err) {
    StoreLog.error('email_failed', ref, err && err.message ? err.message : String(err));
  }
}

module.exports = { sendDonationConfirmation, sendSubscriptionConfirmation, buildEmail };
