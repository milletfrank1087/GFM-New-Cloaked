'use strict';

// Shared bot & zero-dwell desktop scanner detection across campaign ingestion and analytics.
const BOT_UA_RE = /bot|crawler|spider|scraper|scrapy|facebookexternalhit|meta-externalagent|facebot|googlebot|bingbot|yandex|slurp|duckduckbot|baiduspider|twitterbot|linkedinbot|embedly|quora link preview|showyoubot|outbrain|pinterest|slackbot|vkshare|w3c_validator|headless|lighthouse|ptst|internetmeasurement|whatsapp|curl\/|wget\/|python-requests|python-urllib|go-http-client|axios|node-fetch|puppeteer|playwright|phantomjs/i;

function isBotUserAgent(userAgent) {
  if (!userAgent || typeof userAgent !== 'string') return false;
  return BOT_UA_RE.test(userAgent);
}

function isZeroDwellDesktopBot(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.is_bot || row.isBot) return true;
  if (isBotUserAgent(row.user_agent || row.userAgent)) return true;
  const isMobileLike = !!(row.is_mobile || row.isMobile || row.device_type === 'mobile' || row.device_type === 'tablet' || row.deviceType === 'mobile' || row.deviceType === 'tablet');
  if (isMobileLike) return false;
  const stay = Number(row.stay_time ?? row.stayTime) || 0;
  const active = Number(row.active_ms ?? row.activeMs) || 0;
  const scroll = Number(row.scroll_depth ?? row.scrollDepth) || 0;
  return stay <= 0 && active <= 0 && scroll <= 0 && !row.checkout_opened && !row.checkoutOpened && !row.checkout_initiated && !row.checkoutInitiated && !row.cta && !row.donated;
}

module.exports = {
  BOT_UA_RE,
  isBotUserAgent,
  isZeroDwellDesktopBot,
};
