// Tests for API key encryption/masking (src/lib/billing/api-key-service.ts).
// The source is TypeScript, so we load it with Node's built-in type stripping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiKeyService = pathToFileURL(path.join(here, '..', 'src', 'lib', 'billing', 'api-key-service.ts')).href;

// The service requires API_KEY_ENCRYPTION_KEY (no built-in fallback key).
// Provide a test-only key before importing so the encryption tests can run.
process.env.API_KEY_ENCRYPTION_KEY = 'test-only-key-for-aes-256-encryption!';

const { encryptApiKey, decryptApiKey, maskApiKey } = await import(apiKeyService);

test('encryptApiKey produces the iv:authTag:ciphertext format', () => {
  const encrypted = encryptApiKey('sk-test-1234567890abcd');
  const parts = encrypted.split(':');
  assert.equal(parts.length, 3);
  // IV is 16 bytes => 32 hex chars, auth tag is 16 bytes => 32 hex chars
  assert.match(parts[0], /^[0-9a-f]{32}$/);
  assert.match(parts[1], /^[0-9a-f]{32}$/);
  assert.ok(parts[2].length > 0);
});

test('encryptApiKey uses a random IV so the same key encrypts differently', () => {
  const a = encryptApiKey('sk-same-key');
  const b = encryptApiKey('sk-same-key');
  assert.notEqual(a, b);
  // Both must still decrypt to the same plaintext
  assert.equal(decryptApiKey(a), 'sk-same-key');
  assert.equal(decryptApiKey(b), 'sk-same-key');
});

test('decryptApiKey round-trips the original plaintext', () => {
  const plaintext = 'sk-proj-abcDEF123!@#üñî';
  assert.equal(decryptApiKey(encryptApiKey(plaintext)), plaintext);
});

test('decryptApiKey rejects malformed encrypted keys', () => {
  assert.throws(() => decryptApiKey('not-a-valid-key'), /Invalid encrypted key format/);
  assert.throws(() => decryptApiKey('only:two'), /Invalid encrypted key format/);
});

test('decryptApiKey fails on tampered ciphertext (GCM auth tag)', () => {
  const encrypted = encryptApiKey('sk-secret-value');
  const parts = encrypted.split(':');
  // Flip a character in the ciphertext portion
  const last = parts[2];
  const flipped = (last[0] === 'a' ? 'b' : 'a') + last.slice(1);
  parts[2] = flipped;
  assert.throws(() => decryptApiKey(parts.join(':')));
});

test('maskApiKey shows only the last 4 characters', () => {
  const encrypted = encryptApiKey('sk-1234567890abcdef');
  const masked = maskApiKey(encrypted);
  assert.equal(masked, '••••cdef');
  assert.ok(!masked.includes('1234567890'));
});

test('maskApiKey fully masks keys of 4 characters or fewer', () => {
  assert.equal(maskApiKey(encryptApiKey('abcd')), '••••');
  assert.equal(maskApiKey(encryptApiKey('abc')), '••••');
});

test('maskApiKey returns a fixed mask for undecryptable input', () => {
  assert.equal(maskApiKey('garbage-input'), '••••••••');
});

test('encryption fails closed when API_KEY_ENCRYPTION_KEY is not set', () => {
  const saved = process.env.API_KEY_ENCRYPTION_KEY;
  delete process.env.API_KEY_ENCRYPTION_KEY;
  try {
    // Without the env var there must be no built-in fallback key:
    // encrypting and decrypting must throw instead of using a public key.
    assert.throws(() => encryptApiKey('sk-test-1234567890abcd'), /API_KEY_ENCRYPTION_KEY/);
    assert.throws(
      () => decryptApiKey('00000000000000000000000000000000:00000000000000000000000000000000:00'),
      /API_KEY_ENCRYPTION_KEY/
    );
  } finally {
    process.env.API_KEY_ENCRYPTION_KEY = saved;
  }
});
