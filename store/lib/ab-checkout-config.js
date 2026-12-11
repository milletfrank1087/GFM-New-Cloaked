'use strict';

// Shared checkout presentation configuration for the Control vs. Variant B split.
// Stores and templates consume this single source of truth so presets, suggested tags,
// default tip rates, rescue prompts, and social-proof tickers cannot drift across EJS views.

const HIGH_UNIT_CURRENCIES = new Set(['AUD', 'NZD', 'CAD']);

const SUGGESTED_BADGES = {
  en: 'SUGGESTED',
  pt: 'SUGERIDO',
  es: 'SUGERIDO',
  it: 'CONSIGLIATO',
  fr: 'SUGGÉRÉ',
  pl: 'POLECANE',
  de: 'EMPFOHLEN',
};

const PHASE2_GAPS = {
  'glioblastoma-grace': {
    en: '£9,910 remaining to unlock Phase 2 IOZK immunotherapy',
  },
  'glioblastoma-mariana': {
    pt: 'Faltam €22.813 para desbloquear a Fase 2 na Alemanha',
  },
  'glioblastoma-ciara': {
    en: '€10,720 remaining to unlock Phase 2 IOZK immunotherapy',
  },
  'glioblastoma-mia': {
    en: 'A$16,580 remaining to unlock Phase 2 IOZK immunotherapy',
  },
  'glioblastoma-hannah': {
    en: 'NZ$18,160 remaining to unlock Phase 2 IOZK immunotherapy',
  },
  'glioblastoma-olivia': {
    en: 'CA$15,350 remaining to unlock Phase 2 IOZK immunotherapy',
  },
  'glioblastoma-lucia': {
    es: 'Faltan €9.360 para iniciar la Fase 2 en IOZK, Colonia',
  },
  'glioblastoma-serafina': {
    it: 'Mancano €8.880 per avviare la Fase 2 all’IOZK',
  },
  'glioblastome-chloe': {
    fr: 'Plus que €11 110 pour lancer la Phase 2 à l’IOZK',
  },
  'glejak-natalia': {
    pl: 'Brakuje jeszcze 45 530 zł do rozpoczęcia Etapu 2 w IOZK',
  },
  'glioblastome-claire': {
    fr: 'Plus que €10 380 pour lancer la Phase 2 à l’IOZK',
  },
  'glioblastom-anna': {
    de: 'Nur noch €9.520 bis zum Start von Phase 2 am IOZK',
  },
};

const IMPACT_TIERS = {
  en: {
    low: 'Covers sterile outpatient laboratory & infusion consumables',
    mid: 'Funds specialist oncology transport & clinical monitoring care',
    high: 'Funds neoantigen sequencing & weekly post-vaccine lab panels',
    major: 'Covers a full day of dendritic cell culture & cryopreservation',
  },
  pt: {
    low: 'Cobre material clínico estéril e consumíveis de infusão em ambulatório',
    mid: 'Apoia transporte oncológico e análises semanais de monitorização imunitária',
    high: 'Financia sequenciação de neoantigénios e reagentes GMP em laboratório',
    major: 'Cobre um dia completo de cultura celular e criopreservação na Alemanha',
  },
  es: {
    low: 'Cubre material clínico estéril y consumibles de infusión ambulatoria',
    mid: 'Financia traslados médicos y controles semanales de respuesta inmunitaria',
    high: 'Financia secuenciación de neoantígenos y reactivos GMP en IOZK',
    major: 'Cubre una jornada completa de cultivo celular y criopreservación',
  },
  it: {
    low: 'Copre materiali clinici sterili e consumabili per le infusioni ambulatoriali',
    mid: 'Sostiene trasporti oncologici e analisi settimanali di risposta immunitaria',
    high: 'Finanzia sequenziamento dei neoantigeni e reagenti GMP in camera bianca',
    major: 'Copre un’intera giornata di coltura cellulare e crioconservazione',
  },
  fr: {
    low: 'Couvre le matériel stérile de perfusion et consommables ambulatoires',
    mid: 'Finance les transports médicaux et le suivi immunitaire hebdomadaire',
    high: 'Finance le séquençage des néoantigènes et réactifs de salle blanche GMP',
    major: 'Couvre une journée complète de culture vaccinale et cryoconservation',
  },
  pl: {
    low: 'Pokrywa sterylne materiały laboratoryjne i zestawy do infuzji',
    mid: 'Finansuje transport medyczny i tygodniowe badania kontrolne',
    high: 'Finansuje sekwencjonowanie neoantygenów i odczynniki GMP w IOZK',
    major: 'Pokrywa pełny dzień hodowli szczepionki i kriokonserwacji',
  },
  de: {
    low: 'Deckt sterile Labor- und Infusionsmaterialien für ambulante Termine',
    mid: 'Finanziert medizinische Anreise und wöchentliches Immunmonitoring',
    high: 'Finanziert Neoantigen-Sequenzierung und GMP-Reinraum-Reagenzien',
    major: 'Deckt einen vollen Tag Impfstoffkultivierung und Kryokonservierung',
  },
};

const RESCUE_COPY = {
  en: {
    prompt: 'Are you able to add a small optional tip?',
    sub: 'Even a tiny tip helps cover card & operational fees so 100% reaches clinical escrow.',
    pills: [2.5, 5, 7.5],
  },
  pt: {
    prompt: 'Pode acrescentar uma pequena gorjeta opcional?',
    sub: 'Mesmo uma pequena percentagem ajuda a cobrir taxas para 100% seguir para o tratamento.',
    pills: [2.5, 5, 7.5],
  },
  es: {
    prompt: '¿Puedes añadir una pequeña propina opcional?',
    sub: 'Incluso un pequeño porcentaje cubre costes bancarios para que el 100% llegue al hospital.',
    pills: [2.5, 5, 7.5],
  },
  it: {
    prompt: 'Puoi aggiungere un piccolo contributo opzionale?',
    sub: 'Anche una piccola percentuale copre le spese di gestione affinché il 100% resti vincolato.',
    pills: [2.5, 5, 7.5],
  },
  fr: {
    prompt: 'Pouvez-vous ajouter une petite contribution optionnelle ?',
    sub: 'Un faible pourcentage couvre les frais bancaires pour que 100 % aille aux soins.',
    pills: [2.5, 5, 7.5],
  },
  pl: {
    prompt: 'Czy możesz dodać niewielkie dobrowolne wsparcie platformy?',
    sub: 'Nawet niewielki procent pokrywa opłaty transakcyjne, aby 100% trafiło na leczenie.',
    pills: [2.5, 5, 7.5],
  },
  de: {
    prompt: 'Kannst du einen kleinen freiwilligen Beitrag hinzufügen?',
    sub: 'Schon ein kleiner Prozentsatz deckt Zahlungsgebühren, damit 100 % an die Klinik gehen.',
    pills: [2.5, 5, 7.5],
  },
};

// 90th-percentile social proof tickers for Variant B (never changing real ledger stats).
const VARIANT_B_SUPPORTERS = {
  'glioblastoma-grace': [
    ['Liam T.', 25], ['Anonymous', 50], ['Sarah B.', 35], ['Oliver K.', 100],
    ['Hannah M.', 25], ['Anonymous', 150], ['Daniel R.', 75], ['Emily W.', 50],
  ],
  'glioblastoma-mariana': [
    ['Ana R.', 25], ['Anónimo', 50], ['Tiago S.', 30], ['Inês M.', 75],
    ['João P.', 25], ['Anónimo', 100], ['Catarina L.', 150], ['Diogo C.', 50],
  ],
  'glioblastoma-ciara': [
    ['Aoife M.', 25], ['Anonymous', 50], ['Conor D.', 35], ['Niamh K.', 100],
    ['Sean B.', 25], ['Anonymous', 150], ['Orla F.', 75], ['Cian W.', 50],
  ],
  'glioblastoma-mia': [
    ['Charlotte M.', 50], ['Anonymous', 100], ['Liam T.', 75], ['Chloe R.', 150],
    ['Noah B.', 50], ['Anonymous', 250], ['Ruby K.', 100], ['Jack W.', 50],
  ],
  'glioblastoma-hannah': [
    ['Isla M.', 50], ['Anonymous', 100], ['Oliver T.', 75], ['Sophie W.', 150],
    ['Lucas R.', 50], ['Anonymous', 250], ['Amelia K.', 100], ['Hunter B.', 50],
  ],
  'glioblastoma-olivia': [
    ['Chloe L.', 50], ['Anonymous', 100], ['Ethan G.', 75], ['Maya C.', 150],
    ['Liam P.', 50], ['Anonymous', 250], ['Zoe M.', 100], ['Noah B.', 50],
  ],
  'glioblastoma-lucia': [
    ['Paula G.', 25], ['Anónimo', 50], ['Mateo S.', 35], ['Carmen R.', 100],
    ['Javier L.', 25], ['Anónimo', 150], ['Elena M.', 75], ['Pablo D.', 50],
  ],
  'glioblastoma-serafina': [
    ['Giulia R.', 25], ['Anonimo', 50], ['Marco B.', 35], ['Chiara F.', 100],
    ['Luca M.', 25], ['Anonimo', 150], ['Francesca T.', 75], ['Matteo V.', 50],
  ],
  'glioblastome-chloe': [
    ['Camille D.', 25], ['Anonyme', 50], ['Lucas M.', 35], ['Léa B.', 100],
    ['Hugo R.', 25], ['Anonyme', 150], ['Manon P.', 75], ['Thomas L.', 50],
  ],
  'glejak-natalia': [
    ['Anna W.', 100], ['Anonimowy', 200], ['Piotr K.', 150], ['Magdalena S.', 400],
    ['Tomasz B.', 100], ['Anonimowy', 500], ['Karolina M.', 250], ['Michał D.', 200],
  ],
  'glioblastome-claire': [
    ['Émilie P.', 25], ['Anonyme', 50], ['Nicolas B.', 35], ['Aurélie M.', 100],
    ['Julien L.', 25], ['Anonyme', 150], ['Céline R.', 75], ['Olivier D.', 50],
  ],
  'glioblastom-anna': [
    ['Julia M.', 25], ['Anonym', 50], ['Lukas H.', 35], ['Katharina S.', 100],
    ['Stefan P.', 25], ['Anonym', 150], ['Lisa G.', 75], ['Thomas B.', 50],
  ],
};

function resolveCheckoutAbVariant(sessionData) {
  const raw = String(sessionData?.utm?.variant || sessionData?.variant || 'control').trim().toLowerCase();
  return raw === 'variant_b' || raw === 'b' ? 'variant_b' : 'control';
}

function getTierStructure({ campaignSlug, currency, isPt, replicaCfg }) {
  const cur = String(currency || 'USD').toUpperCase();
  const isHighUnit = HIGH_UNIT_CURRENCIES.has(cur);
  const controlPresets = isPt
    ? [5, 10, 15, 20, 50, 100]
    : (replicaCfg?.presets || [5, 10, 20, 25, 50, 100]);
  const controlSeed = replicaCfg?.defaultAmount || (isHighUnit ? 30 : 20);

  let variantBPresets;
  let variantBSeed;
  let variantBSuggested;
  if (cur === 'PLN' || campaignSlug === 'glejak-natalia') {
    variantBPresets = [100, 200, 400, 800, 1200, 2000];
    variantBSeed = 100;
    variantBSuggested = 200;
  } else if (isPt || campaignSlug === 'glioblastoma-mariana') {
    variantBPresets = [15, 25, 50, 75, 100, 250];
    variantBSeed = 25;
    variantBSuggested = 50;
  } else if (isHighUnit) {
    variantBPresets = [35, 50, 100, 200, 300, 500];
    variantBSeed = 50;
    variantBSuggested = 100;
  } else {
    variantBPresets = [25, 50, 100, 200, 300, 500];
    variantBSeed = 25;
    variantBSuggested = 100;
  }

  return {
    controlPresets,
    controlSeed,
    variantBPresets,
    variantBSeed,
    variantBSuggested,
  };
}

function getCheckoutAbConfig({ campaignSlug, currency, lang, variant, isPt, replicaCfg }) {
  const activeVariant = variant === 'variant_b' ? 'variant_b' : 'control';
  const loc = ['en', 'pt', 'es', 'it', 'fr', 'pl', 'de'].includes(lang) ? lang : (isPt ? 'pt' : 'en');
  const tiers = getTierStructure({ campaignSlug, currency, isPt, replicaCfg });
  const isVariantB = activeVariant === 'variant_b';
  const isPln = String(currency || '').toUpperCase() === 'PLN';

  return {
    variant: activeVariant,
    presets: isVariantB ? tiers.variantBPresets : tiers.controlPresets,
    seedAmount: isVariantB ? tiers.variantBSeed : tiers.controlSeed,
    suggestedValue: isVariantB ? tiers.variantBSuggested : null,
    suggestedBadge: isVariantB ? (SUGGESTED_BADGES[loc] || SUGGESTED_BADGES.en) : '',
    defaultTipPct: isVariantB ? 15 : 10,
    minCustomAmount: isPln ? 20 : (isVariantB ? 5 : (isPt ? 1 : (replicaCfg ? 5 : 1))),
    supporters: isVariantB ? (VARIANT_B_SUPPORTERS[campaignSlug] || null) : null,
    urgencyLine: isVariantB ? ((PHASE2_GAPS[campaignSlug] && PHASE2_GAPS[campaignSlug][loc]) || (PHASE2_GAPS[campaignSlug] && PHASE2_GAPS[campaignSlug].en) || '') : '',
    impactTiers: isVariantB ? (IMPACT_TIERS[loc] || IMPACT_TIERS.en) : null,
    rescueCopy: isVariantB ? (RESCUE_COPY[loc] || RESCUE_COPY.en) : null,
  };
}

function buildCheckoutMeta({ session, abVariant }) {
  if (!session || typeof session !== 'object') return null;
  const parsedAmt = parseFloat(session.amount);
  const parsedInit = session.utm && session.utm.initialAmount != null ? Number(session.utm.initialAmount) : null;
  return {
    ref: session.ref ? String(session.ref).slice(0, 60) : null,
    sid: session.sid ? String(session.sid).slice(0, 12) : null,
    vid: session.utm && session.utm.visitorId ? String(session.utm.visitorId).slice(0, 64) : null,
    cur: session.currency ? String(session.currency).slice(0, 10) : null,
    lang: session.lang ? String(session.lang).slice(0, 12) : null,
    amt: Number.isFinite(parsedAmt) ? parsedAmt : null,
    initAmt: Number.isFinite(parsedInit) ? parsedInit : null,
    utm_content: session.utm && session.utm.utm_content ? String(session.utm.utm_content).slice(0, 160) : null,
    utm_campaign: session.utm && session.utm.utm_campaign ? String(session.utm.utm_campaign).slice(0, 120) : null,
    variant: abVariant === 'variant_b' ? 'variant_b' : 'control',
  };
}

module.exports = {
  resolveCheckoutAbVariant,
  getCheckoutAbConfig,
  buildCheckoutMeta,
};
