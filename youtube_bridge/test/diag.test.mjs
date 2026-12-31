import assert from 'node:assert/strict';
import test from 'node:test';

import { cookieDiagnostics, truncateBody } from '../diag.mjs';

test('summarizes a cookie header without values', () => {
  const diag = cookieDiagnostics('SAPISID=secret1; VISITOR_INFO1_LIVE=secret2; PREF=tz=UTC');
  assert.equal(diag.cookieCount, 3);
  assert.deepEqual(diag.cookieNames, ['SAPISID', 'VISITOR_INFO1_LIVE', 'PREF']);
  assert.equal(diag.hasSapisid, true);
  assert.ok(diag.cookieBytes > 0);
  assert.ok(!JSON.stringify(diag).includes('secret'));
});

test('handles empty and malformed cookie headers', () => {
  assert.deepEqual(cookieDiagnostics(''), {
    cookieBytes: 0,
    cookieCount: 0,
    cookieNames: [],
    hasSapisid: false
  });
  assert.equal(cookieDiagnostics(undefined).cookieCount, 0);
  assert.equal(cookieDiagnostics('no-equals; =orphan').cookieCount, 0);
});

test('flattens and truncates response bodies', () => {
  assert.equal(truncateBody('  a\n b\tc '), 'a b c');
  assert.equal(truncateBody(null), '');
  assert.equal(truncateBody(undefined), '');
  const long = truncateBody('x'.repeat(600), 500);
  assert.ok(long.startsWith('x'.repeat(500)));
  assert.ok(long.includes('[truncated 100 chars]'));
});
