#!/usr/bin/env node
// Regenerates src/prices.generated.ts from OFFICIAL vendor pricing pages.
//
// Precedence: official vendor pages win, a community database (LiteLLM) only
// fills models the official pages don't cover. Any source failure aborts the
// whole run (exit 1, nothing written) so prices are either fully fresh or
// untouched — never silently degraded to third-party data.
//
// Official sources and how they are parsed:
//   - Anthropic: the docs platform serves raw markdown at <url>.md; the
//     "## Model pricing" pipe table is parsed (verified 2026-08-29).
//   - OpenAI: developers.openai.com embeds the flagship text-token tiers as
//     separate Astro table props; only Standard base/short-context rows are used.
//   - Google: ai.google.dev renders one pricing table per model section;
//     current promotional prices are taken and future scheduled prices are
//     ignored (verified 2026-08-29).
//
// These parsers read live vendor pages: when a vendor redesigns, this script
// fails loudly (by design) and needs its parser updated.
//
// Run manually:  node .github/scripts/update-prices.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

const SOURCES = [
  {
    id: 'official-anthropic',
    urls: [
      'https://platform.claude.com/docs/en/about-claude/pricing.md',
      'https://docs.anthropic.com/en/docs/about-claude/pricing.md',
    ],
    expect: '## Model pricing',
    min: 6,
    parse: parseAnthropic,
  },
  {
    id: 'official-openai',
    urls: ['https://developers.openai.com/api/docs/pricing'],
    expect: 'content-switcher-latest-pricing',
    min: 6,
    parse: parseOpenAI,
  },
  {
    id: 'official-google',
    urls: [
      'https://aistudio.google.com/docs/pricing',
      'https://ai.google.dev/gemini-api/docs/pricing',
    ],
    expect: 'per 1M tokens',
    min: 3,
    parse: parseGoogle,
  },
];
const COMMUNITY_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const COMMUNITY_ID = 'community-litellm';

/** Model families bundled in agentstats; everything else is skipped. */
const FAMILIES = /^(claude|gpt|gemini|codex-mini|o1|o3|o4)(-|$)/;
/** Google sections priced per-image/per-audio rather than per-token. */
const GOOGLE_DENY = /image|nano-banana|tts|live|transcribe|translate|veo|embedding|audio|robotics/;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_FILE = path.join(root, 'src', 'prices.generated.ts');

// Keep in exact sync with normalizeModel() in src/pricing.ts — the runtime
// looks models up with that function, so generated keys must already be in
// normalized form. A test asserts idempotence to catch drift.
function normalizeModel(raw) {
  let m = String(raw).toLowerCase().trim();
  const slash = m.lastIndexOf('/');
  if (slash >= 0) m = m.slice(slash + 1);
  const dot = m.lastIndexOf('.');
  if (dot >= 0 && /^(claude|gpt|gemini|o\d|codex)/.test(m.slice(dot + 1))) {
    m = m.slice(dot + 1);
  }
  m = m.replace(/:[^:]*$/, '');
  m = m.replace(/-\d{8}$/, '');
  m = m.replace(/\./g, '-');
  return m;
}

// --- Anthropic ---------------------------------------------------------------

/** "Claude Haiku 3.5" is spelled claude-3-5-haiku in the API, unlike 4.x+. */
function claudeDisplayToKey(display) {
  let k = display.toLowerCase().replace(/\s+/g, '-');
  k = k.replace(/^claude-([a-z]+)-3-(\d)$/, 'claude-3-$2-$1');
  return normalizeModel(k);
}

function parseUSD(s) {
  const m = String(s).match(/\$\s*([\d.]+)/);
  return m ? Number(m[1]) : null;
}

function parseAnthropic(md) {
  const secStart = md.indexOf('## Model pricing');
  if (secStart < 0) throw new Error('anthropic: "## Model pricing" section not found');
  const secEnd = md.indexOf('\n## ', secStart + 5);
  const section = md.slice(secStart, secEnd < 0 ? md.length : secEnd);

  const out = new Map();
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 6 || /^:?-{3,}/.test(cells[0]) || /^model$/i.test(cells[0])) continue;
    let name = cells[0]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [text](link) -> text
      .replace(/\s*\([^)]*\)\s*/g, ' ') // annotations like "(retired, ...)"
      .replace(/\s+/g, ' ')
      .trim();
    if (!/^claude/i.test(name)) continue;
    const input = parseUSD(cells[1]);
    const cached = parseUSD(cells[4]);
    const output = parseUSD(cells[5]);
    if (input === null || output === null) continue;
    out.set(claudeDisplayToKey(name), {
      input,
      ...(cached !== null ? { cachedInput: cached } : {}),
      output,
    });
  }
  return out;
}

// --- OpenAI ------------------------------------------------------------------

function decodeEntities(s) {
  return s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Read the table's own structured tier instead of inferring it from nearby
// labels. In particular, tab controls and hidden tables also contain price data.
export function parseOpenAI(html) {
  if (!html.includes('content-switcher-latest-pricing')) {
    throw new Error('openai: flagship pricing switcher not found');
  }
  const tables = [];
  for (const [tag] of html.matchAll(/<astro-island\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/g)) {
    if (!/\scomponent-export=(["'])TextTokenPricingTables\1/.test(tag)) continue;
    const attr = tag.match(/\sprops=(?:"([^"]*)"|'([^']*)')/);
    if (!attr) throw new Error('openai: text-token table props not found');
    const props = JSON.parse(decodeEntities(attr[1] ?? attr[2]));
    if (props.tier?.[0] === 0 && props.tier[1] === 'standard') tables.push(props);
  }
  if (tables.length !== 1) {
    throw new Error(`openai: expected one Standard text-token table, got ${tables.length}`);
  }
  const [rowType, rows] = tables[0].rows ?? [];
  if (rowType !== 1 || !Array.isArray(rows)) {
    throw new Error('openai: malformed Standard text-token rows');
  }

  const out = new Map();
  // Astro encodes scalars as [0, value] and arrays as [1, values].
  const scalar = (cell) => cell?.[0] === 0 ? cell[1] : undefined;
  const isPrice = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  for (const [type, cells] of rows) {
    if (type !== 1 || !Array.isArray(cells)) {
      throw new Error('openai: malformed Standard text-token row');
    }
    const label = scalar(cells[0]);
    const raw = typeof label === 'string' ? label : scalar(label?.label);
    if (typeof raw !== 'string') throw new Error('openai: missing Standard model label');
    const name = raw.replace(/\s*\([^)]*\)\s*$/, '').trim();
    const key = normalizeModel(name);
    if (!FAMILIES.test(key)) continue;
    if (name !== raw.trim()) {
      const context = raw.trim().slice(name.length).trim();
      if (/^\((?:>=?|≥)\s*[\d.]+[km]?\s+context length\)$/i.test(context)) continue;
      if (!/^\((?:<=?|≤)\s*[\d.]+[km]?\s+context length\)$/i.test(context)) {
        throw new Error(`openai: unrecognized context annotation for ${raw}`);
      }
    }

    // Base table rows are [model, input, cached input, output] or include
    // cache-write immediately before output. Long-context overrides are not rows.
    const input = scalar(cells[1]);
    const cached = scalar(cells[2]);
    const output = scalar(cells.at(-1));
    if (![4, 5].includes(cells.length) || !isPrice(input) || !isPrice(output) ||
        (!isPrice(cached) && cached !== '-' && cached !== null)) {
      throw new Error(`openai: malformed Standard token prices for ${raw}`);
    }
    const price = { input, ...(isPrice(cached) ? { cachedInput: cached } : {}), output };
    const prev = out.get(key);
    if (prev && (prev.input !== price.input || prev.cachedInput !== price.cachedInput || prev.output !== price.output)) {
      throw new Error(`openai: conflicting Standard prices for ${key}`);
    }
    out.set(key, price);
  }
  if (!out.size) throw new Error('openai: no Standard text-token prices parsed');
  return out;
}

// --- Google ------------------------------------------------------------------

function htmlToText(s) {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseGoogle(html) {
  // the page (aistudio.google.com/docs/pricing) is devsite component syntax:
  // one `## Title {% id="model-id" %}` heading per model, tier tabs
  // (Standard/Batch/Flex/Priority) rendered with {% tab title="..." %}, and
  // tables as markdown bullet lists whose rows are separated by `---`.
  const h = html
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');

  const heads = [...h.matchAll(/^## (.+?)\s*\{%\s*id="([a-z0-9.-]+)"\s*%\}/gm)];
  const out = new Map();
  for (let i = 0; i < heads.length; i++) {
    const id = heads[i][2];
    const key = normalizeModel(id);
    if (!FAMILIES.test(key) || GOOGLE_DENY.test(key)) continue;

    const start = heads[i].index + heads[i][0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index : h.length;
    const section = h.slice(start, end);

    // only the Standard tier tab; Batch/Flex/Priority/Contributor follow
    const tabMatch = section.match(/\{%\s*tab title="Standard"\s*%\}([\s\S]*?)(?=\{%\s*tab title=|\{%\s*\/tabs\s*%\})/);
    if (!tabMatch) continue;
    const tableMatch = tabMatch[1].match(/\{%\s*table\s*%\}([\s\S]*?)\{%\s*\/table\s*%\}/);
    if (!tableMatch) continue;

    const cleanCell = (s) =>
      s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\{%[\s\S]*?%\}/g, ' ').replace(/\s+/g, ' ').trim();

    let input = null;
    let cached = null;
    let output = null;
    let perMTok = false;
    for (const row of tableMatch[1].split(/^  ---\s*$/m)) {
      const cells = row.split(/\n\s+\* ?/).map(cleanCell).filter(Boolean);
      if (!cells.length) continue;
      const label = cells[0].toLowerCase();
      if (cells.some((c) => /per 1m tokens/i.test(c))) {
        perMTok = true; // header row: gate for token-priced models
        continue;
      }
      // paid tier is the last cell; first $ value = base price (long-context
      // surcharges and future scheduled prices are ignored)
      const paid = cells[cells.length - 1];
      const price = parseUSD(paid);
      if (price === null) continue;
      if (label.startsWith('input price')) input = price;
      else if (label.startsWith('output price')) output = price;
      else if (label.startsWith('context caching')) cached = price;
    }
    if (!perMTok || input === null || output === null) continue;
    if (!out.has(key)) {
      out.set(key, { input, ...(cached !== null ? { cachedInput: cached } : {}), output });
    }
  }
  return out;
}

// --- community fallback (gap filler) -----------------------------------------

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

const r6 = (x) => Math.round(x * 1e6) / 1e6;

function parseCommunity(db) {
  const candidates = new Map();
  for (const [rawId, info] of Object.entries(db)) {
    const key = normalizeModel(rawId);
    if (!FAMILIES.test(key)) continue;
    if (key.includes('@') || key.includes(' ')) continue; // region-qualified / malformed ids
    const input = num(info?.input_cost_per_token);
    const output = num(info?.output_cost_per_token);
    if (input === null || output === null) continue;
    const cached = num(info?.cache_read_input_token_cost);
    const list = candidates.get(key) ?? [];
    list.push({ rawId, input, output, cached, exact: rawId === key });
    candidates.set(key, list);
  }
  const out = new Map();
  for (const [key, list] of candidates) {
    list.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        Number(b.cached !== null) - Number(a.cached !== null) ||
        a.rawId.localeCompare(b.rawId)
    );
    const w = list[0];
    out.set(key, {
      input: r6(w.input * 1e6),
      ...(w.cached !== null ? { cachedInput: r6(w.cached * 1e6) } : {}),
      output: r6(w.output * 1e6),
    });
  }
  return out;
}

// --- driver ------------------------------------------------------------------

const CURL_META = '\n__AGENTSTATS_CURL_META__';

/**
 * GET a URL via curl and classify failure modes, because "why did the fetch
 * fail" is the difference between "fix the parser" and "wait for the network":
 *   - redirected off-host        -> region block / bot challenge, not a layout change
 *   - HTTP 403/451               -> edge blocked this network
 *   - content marker missing     -> genuine layout change, parser needs updating
 */
async function curlGet(url) {
  const { stdout } = await execFileP(
    'curl',
    ['-sSL', '--max-time', '30', '-A', 'Mozilla/5.0', '-w', CURL_META + '%{http_code}|%{url_effective}', url],
    { maxBuffer: 64 * 1024 * 1024 }
  );
  const sep = stdout.lastIndexOf(CURL_META);
  if (sep < 0) throw new Error('curl produced no response (connection failed before any bytes)');
  return {
    body: stdout.slice(0, sep),
    status: Number(stdout.slice(sep + CURL_META.length).split('|')[0]) || 0,
    finalUrl: stdout.slice(sep + CURL_META.length).split('|')[1] || '',
  };
}

function classifyFailure(url, status, finalUrl) {
  let redirected = '';
  try {
    if (finalUrl && new URL(finalUrl).host !== new URL(url).host) {
      redirected = `redirected to ${finalUrl} - region block or bot challenge, NOT a page layout change`;
    }
  } catch {
    /* unparseable final url - ignore */
  }
  if (redirected) return redirected;
  if (status === 403 || status === 451) return `HTTP ${status} - edge blocked this network`;
  if (!status) return 'connection failed before any response';
  return `HTTP ${status}`;
}

/** Fetch a URL via curl (falls back to Node fetch); returns the body or throws a classified error. */
async function fetchText(url, expect) {
  const attempts = [];
  try {
    const { body, status, finalUrl } = await curlGet(url);
    let redirected = false;
    try {
      redirected = !!finalUrl && new URL(finalUrl).host !== new URL(url).host;
    } catch {
      /* keep false */
    }
    if (status >= 200 && status < 300 && body.length >= 500 && !redirected && (!expect || body.includes(expect))) {
      return body;
    }
    attempts.push(`${classifyFailure(url, status, finalUrl)}`);
  } catch (err) {
    attempts.push(err instanceof Error ? err.message : String(err));
  }
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30_000) });
    const body = await res.text();
    if (res.ok && body.length >= 500 && (!expect || body.includes(expect))) return body;
    attempts.push(`node fetch answered HTTP ${res.status}`);
  } catch (err) {
    attempts.push(`node fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  throw new Error(attempts.join(' | '));
}

function parsePrevTable(text) {
  const match = text.match(/export const GENERATED_PRICES[^=]*= \{([\s\S]*)\n\};/);
  if (!match) return {};
  const table = {};
  for (const m of match[1].matchAll(/'([^']+)': \{([^}]*)\}/g)) {
    const entry = {};
    for (const field of m[2].matchAll(/(input|cachedInput|output): ([0-9.eE+-]+)/g)) {
      entry[field[1]] = Number(field[2]);
    }
    if (entry.input !== undefined && entry.output !== undefined) table[m[1]] = entry;
  }
  return table;
}

async function main() {
  const sections = [];
  for (const src of SOURCES) {
    let text = null;
    let usedUrl = '';
    const attempts = [];
    for (const url of src.urls) {
      try {
        text = await fetchText(url, src.expect);
        usedUrl = url;
        break;
      } catch (err) {
        attempts.push(`- ${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (text === null) {
      throw new Error(`${src.id}: all ${src.urls.length} source(s) failed - run did NOT write anything\n${attempts.join('\n')}`);
    }
    const map = src.parse(text);
    if (map.size < src.min) {
      throw new Error(`${src.id}: only ${map.size} models parsed (expected >= ${src.min}) - page layout changed?`);
    }
    sections.push({ id: src.id, url: usedUrl, map });
    console.log(`${src.id}: ${map.size} models (${usedUrl})`);
  }

  const table = {};
  const sources = {};
  for (const sec of sections) {
    for (const [k, v] of sec.map) {
      table[k] = v; // official wins over everything parsed earlier
      sources[k] = sec.id;
    }
  }

  // community database fills models the official pages do not cover
  try {
    const db = JSON.parse(await fetchText(COMMUNITY_URL));
    if (db && typeof db === 'object' && !Array.isArray(db)) {
      let filled = 0;
      for (const [k, v] of parseCommunity(db)) {
        if (!(k in table)) {
          table[k] = v;
          sources[k] = COMMUNITY_ID;
          filled++;
        }
      }
      console.log(`${COMMUNITY_ID}: +${filled} models not on official pages`);
    }
  } catch (err) {
    console.warn(`warning: community fallback unavailable (${err instanceof Error ? err.message : err}) — official sources only`);
  }

  validate(table, sources);

  const order = [...SOURCES.map((s) => s.id), COMMUNITY_ID];
  const groups = new Map(order.map((id) => [id, []]));
  for (const k of Object.keys(table).sort()) groups.get(sources[k]).push(k);

  const fetchedAt = new Date().toISOString();
  const body = [
    '// AUTO-GENERATED by .github/scripts/update-prices.mjs - DO NOT EDIT BY HAND.',
    `// Fetched: ${fetchedAt} - ${Object.keys(table).length} models. Prices are USD per 1M tokens.`,
    '// Official vendor pages take precedence; the LiteLLM community database only',
    '// fills models the official pages do not cover. To pin a verified price use',
    '// MANUAL_PRICES in src/pricing.ts (wins over this file) or pricingOverrides in',
    '// ~/.agentstats/config.json (wins over everything).',
    "import type { ModelPrice } from './types.js';",
    '',
    'export const GENERATED_PRICES: Record<string, ModelPrice> = {',
    ...order.flatMap((id) => {
      const keys = groups.get(id);
      if (!keys.length) return [];
      return [
        `  // --- ${id} (${keys.length} models) ---`,
        ...keys.map((k) => {
          const p = table[k];
          const cached = p.cachedInput !== undefined ? `cachedInput: ${p.cachedInput}, ` : '';
          return `  '${k}': { input: ${p.input}, ${cached}output: ${p.output} },`;
        }),
      ];
    }),
    '};',
    '',
    `// ISO timestamp of the fetch that produced this table.`,
    `export const GENERATED_AT = '${fetchedAt}';`,
    '',
    '/** Provenance per model key (official-anthropic | official-openai | official-google | community-litellm). */',
    'export const GENERATED_SOURCES: Record<string, string> = {',
    ...order.flatMap((id) => groups.get(id).map((k) => `  '${k}': '${id}',`)),
    '};',
    '',
  ];

  // change summary against the previous generated file
  let stats = '';
  if (existsSync(OUT_FILE)) {
    const prev = parsePrevTable(readFileSync(OUT_FILE, 'utf8'));
    const added = Object.keys(table).filter((k) => !(k in prev)).length;
    const changed = Object.keys(table).filter((k) => k in prev && JSON.stringify(prev[k]) !== JSON.stringify(table[k])).length;
    const removed = Object.keys(prev).filter((k) => !(k in table)).length;
    stats = ` (+${added} new, ~${changed} changed, -${removed} gone)`;
  }

  writeFileSync(OUT_FILE, body.join('\n'));
  console.log(`updated src/prices.generated.ts: ${Object.keys(table).length} models${stats}, fetched ${fetchedAt}`);
}

function validate(table, sources) {
  const keys = Object.keys(table);
  const fail = (msg) => {
    throw new Error(`validation failed, NOT writing: ${msg}`);
  };
  if (keys.length < 40) fail(`only ${keys.length} models in merged table`);
  for (const family of ['claude-', 'gpt-', 'gemini-']) {
    if (!keys.some((k) => k.startsWith(family))) fail(`no models found for family '${family}'`);
  }
  for (const k of keys) {
    if (normalizeModel(k) !== k) fail(`key '${k}' is not in normalized form (normalization drift?)`);
    const p = table[k];
    if (![p.input, p.output].every((v) => Number.isFinite(v) && v >= 0) ||
        (p.cachedInput !== undefined && !(Number.isFinite(p.cachedInput) && p.cachedInput >= 0))) {
      fail(`model '${k}' has a non-finite or negative price: ${JSON.stringify(p)} (source: ${sources[k]})`);
    }
  }
  // a refresh that drops >30% of previously known models is suspicious
  if (existsSync(OUT_FILE)) {
    const prevKeys = Object.keys(parsePrevTable(readFileSync(OUT_FILE, 'utf8')));
    if (prevKeys.length > 0) {
      const gone = prevKeys.filter((k) => !(k in table));
      if (gone.length > prevKeys.length * 0.3) {
        fail(`${gone.length}/${prevKeys.length} previously known models disappeared from the sources`);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
