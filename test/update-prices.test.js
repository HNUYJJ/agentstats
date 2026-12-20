import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGoogle, parseOpenAI } from '../.github/scripts/update-prices.mjs';
import { eventCost } from '../dist/pricing.js';

// A small, offline fixture matching the shapes served by the pricing page.
const atom = (value) => [0, value];
const row = (...cells) => [1, cells.map(atom)];
const page = (...blocks) => '<div id="content-switcher-latest-pricing">' + blocks.join('') + '</div>';
function table(tier, rows, extra = {}, component = 'TextTokenPricingTables') {
  const props = JSON.stringify({ tier: atom(tier), rows: [1, rows], ...extra })
    .replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<astro-island props="${props}" component-export="${component}"></astro-island>`;
}

test('OpenAI selects Standard and ignores hidden and unfamiliar tiers', () => {
  const model = 'gpt-6.3-astra';
  const price = parseOpenAI(page(
    table('batch', [row(model, 4, 0.2, 5, 20)]),
    table('standard', [row(model, 8, 0.4, 10, 40)]),
    table('fast', [row(model, 16, 0.8, 20, 80)]),
    table('ultrafast', [row(model, 24, 1.2, 30, 120)]),
    table('new-speed', [row(model, 80, 8, 100, 400)]),
    table('standard', [row(model, 99, 9, 100, 999)], {}, 'PricingTable'),
  )).get('gpt-6-3-astra');
  assert.deepEqual(price, { input: 8, cachedInput: 0.4, output: 40 });
  assert.equal(eventCost({ input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, price), 12);
});

test('OpenAI uses short/base prices and accepts supported four- and five-cell rows', () => {
  const prices = parseOpenAI(page(table('standard', [
    row('gpt-5.4 (<272K context length)', 2.5, 0.25, '-', 15),
    row('gpt-5.4 (>272K context length)', 5, 0.5, '-', 30),
    row({ label: atom('gpt-5.4-nano'), deprecated: atom(true) }, 0.2, 0.02, 1.25),
    row('gpt-5.2-pro', 21, '-', 168),
  ], { longContextPrices: atom({ 'gpt-5.4': row(5, 0.5, 30) }) })));
  assert.deepEqual([...prices], [
    ['gpt-5-4', { input: 2.5, cachedInput: 0.25, output: 15 }],
    ['gpt-5-4-nano', { input: 0.2, cachedInput: 0.02, output: 1.25 }],
    ['gpt-5-2-pro', { input: 21, output: 168 }],
  ]);
});

test('OpenAI rejects missing or ambiguous Standard tables and conflicting rows', () => {
  const v = row('gpt-6.3-astra', 8, 0.4, 10, 40);
  const valid = table('standard', [v]);
  assert.throws(() => parseOpenAI(page(table('fast', [v]))), /one Standard text-token table, got 0/);
  assert.throws(() => parseOpenAI(page(valid, valid)), /one Standard text-token table, got 2/);
  assert.throws(() => parseOpenAI(page(table('standard', [
    v, row('gpt-6.3-astra', 16, 0.8, 20, 80),
  ]))), /conflicting Standard prices/);
  assert.throws(() => parseOpenAI(page(table('standard', [row('gpt-6.3-astra', 8, 0.4)]))), /malformed Standard token prices/);
});

function googleTier(tier, rows, unit = 'per 1M tokens in USD') {
  return tier + '\n\n<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, ' +
    unit + '</th></tr></thead><tbody>' + rows.map(([label, paid], i) => {
      const tag = i === 0 ? 'th' : 'td';
      return '<tr><' + tag + '>' + label + '</' + tag + '><' + tag +
        '>Free of charge</' + tag + '><' + tag + '>' + paid + '</' + tag + '></tr>';
    }).join('') + '</tbody></table>\n';
}

test('Google reads only Standard paid base token prices from model sections', () => {
  const standard = googleTier('Standard', [
    ['Input price', '$0.75 through December 31.\n$1.50 starting January 1.'],
    ['Output price (including thinking tokens)', '$3.75 through December 31.\n$7.50 starting January 1.'],
    ['Context caching price', '$0.075 (text)\n$0.15 (audio)\n$1.00 / 1,000,000 tokens per hour'],
  ]);
  const batch = googleTier('Batch', [['Input price', '$0.25'], ['Output price', '$2.50']]);
  const priority = googleTier('Priority', [['Input price', '$2.00'], ['Output price', '$8.00']]);
  const md = '## Gemini Flash {#gemini-3.8-flash}\n\n' + batch + '\n' + standard + '\n' + priority;
  assert.deepEqual([...parseGoogle(md)], [['gemini-3-8-flash', { input: 0.75, cachedInput: 0.075, output: 3.75 }]]);
});

test('Google ignores non-token tables, non-text models, and storage-only cache prices', () => {
  const rows = [['Input price', '$1.50'], ['Output price', '$7.50']];
  const standard = googleTier('Standard', [...rows, ['Context caching price', '$1.00 / 1,000,000 tokens per hour']]);
  const md = '## Valid model {#gemini-helium}\n' + standard +
    '\n## Different unit {#gemini-unit-test}\n' + googleTier('Standard', rows, 'per request') +
    '\n## TTS {#gemini-tts}\n' + standard +
    '\n## No Standard {#gemini-batch-only}\n' + googleTier('Batch', rows);
  assert.deepEqual([...parseGoogle(md)], [['gemini-helium', { input: 1.5, output: 7.5 }]]);
  assert.throws(() => parseGoogle(md + '\n## Duplicate {#gemini-helium}\n' + standard), /duplicate Standard/);
});
