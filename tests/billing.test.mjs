// Tests for billing helpers: credit calculation and price formatting.
// The source is TypeScript, so we load it with Node's built-in type stripping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const billingTypes = pathToFileURL(path.join(here, '..', 'src', 'lib', 'billing', 'types.ts')).href;
const hybridTypes = pathToFileURL(path.join(here, '..', 'src', 'lib', 'billing', 'hybrid-types.ts')).href;

const { calculateCreditsNeeded, formatPrice } = await import(billingTypes);
const hybrid = await import(hybridTypes);

// ---- calculateCreditsNeeded (src/lib/billing/types.ts) ----

test('calculateCreditsNeeded applies the per-model rate per 1K tokens', () => {
  // gpt-4-turbo-preview rate is 10 credits per 1K tokens
  assert.equal(calculateCreditsNeeded('openai', 'gpt-4-turbo-preview', 500, 500), 10);
  assert.equal(calculateCreditsNeeded('openai', 'gpt-4-turbo-preview', 1000, 0), 10);
  assert.equal(calculateCreditsNeeded('openai', 'gpt-4-turbo-preview', 0, 2000), 20);
});

test('calculateCreditsNeeded rounds fractional credits up', () => {
  // 1500 tokens at rate 1 => 1.5 credits => ceil => 2
  assert.equal(calculateCreditsNeeded('openai', 'gpt-3.5-turbo', 1000, 500), 2);
  // 100 tokens at rate 1 => 0.1 => ceil => 1 (never charge zero for a real request)
  assert.equal(calculateCreditsNeeded('openai', 'gpt-3.5-turbo', 100, 0), 1);
});

test('calculateCreditsNeeded falls back to the default rate of 5 for unknown models', () => {
  // 2000 tokens at default rate 5 => 10 credits
  assert.equal(calculateCreditsNeeded('openai', 'some-unknown-model', 1000, 1000), 10);
});

test('calculateCreditsNeeded uses distinct rates per model', () => {
  // gpt-4 is 30 per 1K, gpt-3.5-turbo is 1 per 1K: same tokens must not cost the same
  const expensive = calculateCreditsNeeded('openai', 'gpt-4', 1000, 0);
  const cheap = calculateCreditsNeeded('openai', 'gpt-3.5-turbo', 1000, 0);
  assert.equal(expensive, 30);
  assert.equal(cheap, 1);
});

// ---- formatPrice (src/lib/billing/types.ts) ----

test('formatPrice converts pence to pounds and formats as GBP', () => {
  assert.equal(formatPrice(1999), '£19.99');
  assert.equal(formatPrice(0), '£0.00');
  assert.equal(formatPrice(500), '£5.00');
});

test('formatPrice honours the currency argument', () => {
  assert.equal(formatPrice(1000, 'EUR'), '€10.00');
});

// ---- hybrid-types helpers ----

test('hybrid calculateCreditsNeeded prices input and output tokens separately', () => {
  const rates = { 'openai:gpt-4o': { input: 2, output: 6 } };
  // 1000 input * 2/1K + 1000 output * 6/1K = 2 + 6 = 8
  assert.equal(hybrid.calculateCreditsNeeded('openai', 'gpt-4o', 1000, 1000, rates), 8);
  // 500 input * 2/1K + 0 = 1
  assert.equal(hybrid.calculateCreditsNeeded('openai', 'gpt-4o', 500, 0, rates), 1);
});

test('hybrid calculateCreditsNeeded falls back to default rate {input:1, output:2}', () => {
  // 1000 input * 1/1K + 1000 output * 2/1K = 3
  assert.equal(hybrid.calculateCreditsNeeded('openai', 'unknown-model', 1000, 1000, {}), 3);
});

test('hybrid DEFAULT_MODEL_RATES keys are provider:model pairs', () => {
  assert.ok(hybrid.DEFAULT_MODEL_RATES['openai:gpt-4o']);
  assert.ok(hybrid.DEFAULT_MODEL_RATES['anthropic:claude-sonnet-4-20250514']);
  // Output must always cost more than input in the default table
  for (const [key, rate] of Object.entries(hybrid.DEFAULT_MODEL_RATES)) {
    assert.ok(rate.output >= rate.input, `${key} output rate should be >= input rate`);
  }
});

test('isByokMode distinguishes byok from credits subscriptions', () => {
  assert.equal(hybrid.isByokMode({ subscription_mode: 'byok' }), true);
  assert.equal(hybrid.isByokMode({ subscription_mode: 'credits' }), false);
});

test('unlimited helpers only trigger on the sentinel values', () => {
  assert.equal(hybrid.hasUnlimitedCredits({ monthly_credits: 0 }), true);
  assert.equal(hybrid.hasUnlimitedCredits({ monthly_credits: 100 }), false);
  assert.equal(hybrid.hasUnlimitedChats({ max_chats: -1 }), true);
  assert.equal(hybrid.hasUnlimitedChats({ max_chats: 10 }), false);
  assert.equal(hybrid.hasUnlimitedIntegrations({ max_integrations: -1 }), true);
  assert.equal(hybrid.hasUnlimitedIntegrations({ max_integrations: 3 }), false);
  assert.equal(hybrid.hasUnlimitedWorkflows({ max_workflows: -1 }), true);
  assert.equal(hybrid.hasUnlimitedWorkflows({ max_workflows: 0 }), false);
});
