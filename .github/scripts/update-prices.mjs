// دم‌دست — fetch live gold/coin/dollar prices and write data/prices.json
// for the homepage price strip.
//
// Runs in GitHub Actions (see .github/workflows/update-prices.yml).
//
// Source chain (first success wins):
//   1. Nerkh (nerkh.io) — primary. Token ONLY from the NERKH_TOKEN env var
//      (a GitHub secret), never printed. Endpoint proven 2026-11-27:
//      GET https://api.nerkh.io/v2/prices/json/lite, Authorization: Bearer.
//      Free monthly quota is small (150/day, 6/hour); when it runs out the
//      API answers HTTP 460 QuotaExceeded (seen 2026-12-12, run #786) and
//      a fresh free token can only be created in the last 48h of the old
//      one — so a fallback is required, not optional.
//   2. Alanchand (alanchand.com) — free, no key. Prices are read from the
//      server-rendered <meta name="description"> of the public price pages
//      (verified live 2026-12-12 from a foreign IP: gold 18k matched the
//      last Nerkh value within 0.1%). Values are Toman, Persian digits.
//   3. TGJU (call1.tgju.org/ajax.json) — free, no key, clean JSON, values
//      in Rial (divided by 10). Last resort only: on 2026-12-12 its feed
//      was stale since 2026-12-10 while Alanchand was live.
//
// Output schema is EXACTLY what index.html reads:
//   { items: [{ label, value, unit, change_pct? }], source, source_url,
//     updated_at (Jalali, fa), updated_at_iso }
// `source` always names the source that actually answered — never claim
// Nerkh when a fallback produced the numbers.
//
// If every source fails the script exits 1 and the previous prices.json
// stays in place (stale-but-honest beats wrong).

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const OUT_FILE = 'data/prices.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

// Persian labels for the symbols the homepage strip shows (order = display).
const LABELS = {
  GOLD18K: 'طلای ۱۸ عیار (گرم)',
  SEKE_EMAMI: 'سکه امامی',
  SEKE_BAHAR: 'سکه بهار آزادی',
  SEKE_NIM: 'نیم‌سکه',
  SEKE_ROB: 'ربع‌سکه',
  USD: 'دلار آمریکا',
  EUR: 'یورو',
};
const WANTED = Object.keys(LABELS);

function jalaliNowFa() {
  const fmt = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone: 'Asia/Tehran',
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  return fmt.format(new Date());
}

function toNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[,٬\s]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

// Plausibility guard shared by all sources: gold 18k per gram in Toman is
// in the tens of millions; coins are 5–15x that; USD/EUR in the hundreds
// of thousands. Anything wildly outside means a parse/unit error — reject
// the whole batch rather than publish wrong prices.
function validate(items) {
  const byLabel = new Map(items.map((i) => [i.label, i.value]));
  const gold = byLabel.get(LABELS.GOLD18K);
  if (!gold || gold < 1000000 || gold > 200000000) return `gold18k implausible: ${gold}`;
  const usd = byLabel.get(LABELS.USD);
  if (usd !== undefined && (usd < 10000 || usd > 5000000)) return `USD implausible: ${usd}`;
  for (const sym of ['SEKE_EMAMI', 'SEKE_BAHAR', 'SEKE_NIM', 'SEKE_ROB']) {
    const v = byLabel.get(LABELS[sym]);
    if (v !== undefined && (v < gold || v > gold * 30)) return `${sym} implausible vs gold: ${v}`;
  }
  if (items.length < 5) return `too few items: ${items.length}`;
  return null;
}

function writeOut(items, source, sourceUrl) {
  const problem = validate(items);
  if (problem) throw new Error(`validation failed: ${problem}`);
  const out = {
    items,
    source,
    source_url: sourceUrl,
    updated_at: jalaliNowFa(),
    updated_at_iso: new Date().toISOString(),
  };
  mkdirSync('data', { recursive: true });
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
  console.log(`Wrote ${OUT_FILE} from ${source} with ${items.length} items:`,
    items.map((i) => `${i.label}=${i.value}`).join(', '));
}

// ---------------------------------------------------------------- Nerkh ---
const NERKH_URL = process.env.NERKH_API_URL || 'https://api.nerkh.io/v2/prices/json/lite';
const TOKEN = process.env.NERKH_TOKEN;
const METHOD_FILE = '.github/nerkh-auth-method.txt';
const METHODS = ['bearer', 'x-api-key', 'query'];

function pinnedMethod() {
  try {
    if (existsSync(METHOD_FILE)) {
      const m = readFileSync(METHOD_FILE, 'utf8').trim();
      if (METHODS.includes(m)) return m;
    }
  } catch { /* fall through */ }
  return 'bearer';
}

function nerkhRequest(method) {
  if (method === 'bearer') return { url: NERKH_URL, headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' } };
  if (method === 'x-api-key') return { url: NERKH_URL, headers: { 'X-API-Key': TOKEN, Accept: 'application/json' } };
  const sep = NERKH_URL.includes('?') ? '&' : '?';
  return { url: `${NERKH_URL}${sep}token=${encodeURIComponent(TOKEN)}`, headers: { Accept: 'application/json' } };
}

function pick(obj, names) {
  for (const n of names) if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n];
  return undefined;
}

function pickChange(v) {
  const pct = toNumber(pick(v, ['change_pct', 'change_percent', 'percent', 'change24h_pct', 'change_percentage']));
  if (pct !== undefined) return pct;
  const c = toNumber(pick(v, ['change', 'change24h']));
  if (c !== undefined && Math.abs(c) <= 100) return c;
  return undefined;
}

function extractItems(json) {
  const found = [];
  const seen = new Set();
  function collect(symbol, obj) {
    const s = String(symbol).toUpperCase();
    if (seen.has(s)) return;
    seen.add(s);
    found.push({ symbol: s, price: toNumber(pick(obj, ['current', 'price', 'value', 'rate', 'price_toman', 'amount'])), change_pct: pickChange(obj) });
  }
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const el of node) walk(el); return; }
    const ownSymbol = pick(node, ['symbol', 'code', 'key', 'name', 'id']);
    const ownPrice = toNumber(pick(node, ['current', 'price', 'value', 'rate', 'price_toman', 'amount']));
    if (ownSymbol !== undefined && ownPrice !== undefined) { collect(ownSymbol, node); return; }
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const price = toNumber(pick(v, ['current', 'price', 'value', 'rate', 'price_toman', 'amount']));
        if (price !== undefined) { collect(k, v); continue; }
        walk(v);
      } else if (Array.isArray(v)) walk(v);
    }
  }
  walk(json);
  return found.length ? found : null;
}

async function fromNerkh() {
  if (!TOKEN) throw new Error('NERKH_TOKEN not set');
  const pinned = pinnedMethod();
  const order = [pinned, ...METHODS.filter((m) => m !== pinned)];
  let payload = null;
  let workingMethod = null;
  for (const method of order) {
    const { url, headers } = nerkhRequest(method);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    if (res.status === 200) {
      payload = JSON.parse(text);
      workingMethod = method;
      break;
    }
    console.log(`  Nerkh ${method}: HTTP ${res.status}: ${text.slice(0, 160)}`);
    if (res.status !== 401 && res.status !== 403) {
      // e.g. 460 QuotaExceeded — retrying other auth methods only burns quota.
      throw new Error(`Nerkh HTTP ${res.status}`);
    }
  }
  if (!payload) throw new Error('Nerkh: all auth methods rejected (401/403)');
  mkdirSync('.github', { recursive: true });
  writeFileSync(METHOD_FILE, workingMethod + '\n');
  const extracted = extractItems(payload);
  if (!extracted) throw new Error('Nerkh: unrecognised response shape');
  const bySymbol = new Map(extracted.map((i) => [i.symbol, i]));
  const items = [];
  for (const sym of WANTED) {
    const it = bySymbol.get(sym);
    if (!it || !it.price) continue;
    items.push({ label: LABELS[sym], value: Math.round(it.price), unit: 'تومان',
      ...(typeof it.change_pct === 'number' ? { change_pct: Math.round(it.change_pct * 100) / 100 } : {}) });
  }
  const gold = items.find((i) => i.label === LABELS.GOLD18K);
  if (gold && gold.value > 100000000) {
    console.log('WARNING: Nerkh gold looks like Rial — dividing all values by 10.');
    for (const it of items) it.value = Math.round(it.value / 10);
  }
  return { items, source: 'نرخ — nerkh.io', sourceUrl: 'https://nerkh.io' };
}

// ------------------------------------------------------------ Alanchand ---
// Public pages carry the live price in the meta description, e.g.
// «قیمت سکه امامی (طرح جدید) هم‌اکنون ۲۵۹,۵۰۰,۰۰۰ تومان است». Currencies
// page: «قیمت دلار آزاد امروز ۲۹۱,۷۰۰ تومان، یورو ۳۱۴,۶۰۰ تومان …».
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
function faToEn(s) {
  return s.replace(/[۰-۹]/g, (d) => FA_DIGITS.indexOf(d)).replace(/[٫٬,]/g, '');
}
function faNumberAfter(text, marker) {
  const i = text.indexOf(marker);
  if (i < 0) return undefined;
  const m = text.slice(i + marker.length).match(/([۰-۹][۰-۹,٬]*)/);
  return m ? Number(faToEn(m[1])) : undefined;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'fa' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return res.text();
}
function metaDescription(html) {
  const m = html.match(/<meta name="description" content="([^"]+)"/);
  if (!m) throw new Error('meta description not found');
  return m[1];
}

async function fromAlanchand() {
  const pages = {
    GOLD18K: 'https://alanchand.com/gold-price/18ayar',
    SEKE_EMAMI: 'https://alanchand.com/gold-price/sekkeh',
    SEKE_BAHAR: 'https://alanchand.com/gold-price/bahar',
    SEKE_NIM: 'https://alanchand.com/gold-price/nim',
    SEKE_ROB: 'https://alanchand.com/gold-price/rob',
  };
  const values = {};
  for (const [sym, url] of Object.entries(pages)) {
    const desc = metaDescription(await fetchText(url));
    values[sym] = faNumberAfter(desc, 'هم‌اکنون');
    if (!values[sym]) throw new Error(`Alanchand ${sym}: price not parsed from «${desc.slice(0, 80)}»`);
  }
  const cur = metaDescription(await fetchText('https://alanchand.com/currencies-price'));
  values.USD = faNumberAfter(cur, 'دلار آزاد امروز');
  values.EUR = faNumberAfter(cur, 'یورو');
  if (!values.USD || !values.EUR) throw new Error(`Alanchand currencies not parsed from «${cur.slice(0, 80)}»`);
  const items = WANTED.filter((s) => values[s]).map((s) => ({ label: LABELS[s], value: Math.round(values[s]), unit: 'تومان' }));
  return { items, source: 'الان‌چند — alanchand.com', sourceUrl: 'https://alanchand.com' };
}

// ----------------------------------------------------------------- TGJU ---
async function fromTgju() {
  const res = await fetch('https://call1.tgju.org/ajax.json', { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`TGJU HTTP ${res.status}`);
  const cur = (await res.json()).current;
  const map = {
    GOLD18K: 'geram18', SEKE_EMAMI: 'sekee', SEKE_BAHAR: 'sekeb',
    SEKE_NIM: 'nim', SEKE_ROB: 'rob', USD: 'price_dollar_rl', EUR: 'price_eur',
  };
  const items = [];
  for (const sym of WANTED) {
    const e = cur[map[sym]];
    const rial = e ? toNumber(e.p) : undefined;
    if (!rial) continue;
    const item = { label: LABELS[sym], value: Math.round(rial / 10), unit: 'تومان' };
    if (typeof e.dp === 'number' && e.dp !== 0) item.change_pct = Math.round(e.dp * 100) / 100;
    items.push(item);
  }
  if (items.length === 0) throw new Error('TGJU: no items parsed');
  return { items, source: 'شبکه اطلاع‌رسانی طلا و ارز — tgju.org', sourceUrl: 'https://www.tgju.org' };
}

// ------------------------------------------------------------------ main ---
const SOURCES = [
  ['Nerkh', fromNerkh],
  ['Alanchand', fromAlanchand],
  ['TGJU', fromTgju],
];
let lastError = null;
for (const [name, fn] of SOURCES) {
  try {
    console.log(`Trying source: ${name}`);
    const { items, source, sourceUrl } = await fn();
    writeOut(items, source, sourceUrl);
    process.exit(0);
  } catch (e) {
    console.log(`  ${name} failed: ${e.message}`);
    lastError = e;
  }
}
console.error(`ERROR: all price sources failed. Last error: ${lastError && lastError.message}. Previous ${OUT_FILE} left untouched.`);
process.exit(1);
