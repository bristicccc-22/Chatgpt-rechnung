import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAuthRateLimit,
  hashPassword,
  isValidAuthEmail,
  normalizeAuthEmail,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../src/server/supabaseAuth.ts';

test('hashPassword and verifyPassword use salted scrypt and reject wrong passwords', () => {
  const hash1 = hashPassword('SicheresPasswort123!');
  const hash2 = hashPassword('SicheresPasswort123!');

  assert.notEqual(hash1, hash2, 'Each password hash must have a unique salt');
  assert.ok(hash1.startsWith('scrypt$'));
  assert.equal(verifyPassword('SicheresPasswort123!', hash1), true);
  assert.equal(verifyPassword('FalschesPasswort', hash1), false);
  assert.equal(verifyPassword('', hash1), false);
  assert.equal(verifyPassword('SicheresPasswort123!', 'malformed'), false);
});

test('signSessionToken and verifySessionToken validate HMAC signature and expiry', () => {
  const now = 1_700_000_000;
  const token = signSessionToken(
    { uid: 'supa_abc123', email: 'Admin@Beispiel.AT', email_verified: true },
    { ttlSeconds: 3600, nowSeconds: now }
  );

  assert.ok(token.startsWith('fc1.'));

  const verified = verifySessionToken(token, now + 100);
  assert.ok(verified);
  assert.equal(verified.uid, 'supa_abc123');
  assert.equal(verified.email, 'admin@beispiel.at');
  assert.equal(verified.email_verified, true);
  assert.equal(verified.provider, 'supabase_postgres');

  // Expired token must be rejected
  assert.equal(verifySessionToken(token, now + 3601), null);

  // Tampered signature must be rejected
  const tampered = `${token.slice(0, -4)}AAAA`;
  assert.equal(verifySessionToken(tampered, now + 10), null);

  // Tampered payload must be rejected
  const parts = token.split('.');
  const fakePayload = Buffer.from(
    JSON.stringify({
      uid: 'supa_hacker',
      email: 'hacker@evil.test',
      email_verified: true,
      iat: now,
      exp: now + 99999,
    })
  ).toString('base64url');
  assert.equal(verifySessionToken(`fc1.${fakePayload}.${parts[2]}`, now + 10), null);
});

test('normalizeAuthEmail and isValidAuthEmail validate email formatting', () => {
  assert.equal(normalizeAuthEmail('  User@Example.AT  '), 'user@example.at');
  assert.equal(isValidAuthEmail('user@example.at'), true);
  assert.equal(isValidAuthEmail('not-an-email'), false);
  assert.equal(isValidAuthEmail('missing@tld'), false);
  assert.equal(isValidAuthEmail(''), false);
});

test('checkAuthRateLimit blocks excessive repeated attempts per bucket', () => {
  const bucketKey = `test-rate-${Date.now()}-${Math.random()}`;
  for (let i = 0; i < 20; i++) {
    assert.equal(checkAuthRateLimit(bucketKey), true);
  }
  assert.equal(checkAuthRateLimit(bucketKey), false);
});
