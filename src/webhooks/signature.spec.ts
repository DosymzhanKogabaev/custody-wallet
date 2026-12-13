import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhook } from './signature.js';

const secret = `whsec_${Buffer.from('a'.repeat(32)).toString('base64')}`;
const body = JSON.stringify({ id: 'evt_1', type: 'deposit.credited' });
const now = 1_800_000_000_000;
const timestamp = now / 1000;
const headers = (overrides: Record<string, string> = {}) => ({
  'webhook-id': 'evt_1',
  'webhook-timestamp': String(timestamp),
  'webhook-signature': signWebhook(secret, 'evt_1', timestamp, body),
  ...overrides,
});

describe('webhook signatures', () => {
  it('verifies a signature it produced', () => {
    expect(verifyWebhook(secret, headers(), body, { now })).toBe(true);
  });

  it('accepts any of several space-separated signatures, as during a secret rotation', () => {
    const signature = `v1,b2xkLXNpZ25hdHVyZQ== ${signWebhook(secret, 'evt_1', timestamp, body)}`;
    expect(verifyWebhook(secret, headers({ 'webhook-signature': signature }), body, { now })).toBe(true);
  });

  it.each([
    ['a changed body', headers(), body.replace('credited', 'detected')],
    ['a changed id', headers({ 'webhook-id': 'evt_2' }), body],
    ['a missing signature', headers({ 'webhook-signature': '' }), body],
  ])('rejects %s', (_name, requestHeaders, requestBody) => {
    expect(verifyWebhook(secret, requestHeaders, requestBody, { now })).toBe(false);
  });

  it('rejects a correctly signed request that is too old, so it cannot be replayed later', () => {
    const old = timestamp - 301;
    const replayed = headers({
      'webhook-timestamp': String(old),
      'webhook-signature': signWebhook(secret, 'evt_1', old, body),
    });
    expect(verifyWebhook(secret, replayed, body, { now })).toBe(false);
    expect(verifyWebhook(secret, replayed, body, { now: now - 2_000 })).toBe(true);
  });

  it('rejects a signature made with another secret', () => {
    const other = `whsec_${Buffer.from('b'.repeat(32)).toString('base64')}`;
    expect(verifyWebhook(other, headers(), body, { now })).toBe(false);
  });
});
