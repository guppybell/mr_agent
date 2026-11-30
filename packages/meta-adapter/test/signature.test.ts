import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifySignature, signBody } from '../src/signature';

const SECRET = 'test-app-secret';
const body = Buffer.from('{"object":"whatsapp_business_account","entry":[]}');
const good = 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

describe('verifySignature', () => {
  it('accepts the correct HMAC over the raw body', () => {
    expect(verifySignature(body, good, SECRET)).toBe(true);
    expect(verifySignature(body.toString('utf8'), good, SECRET)).toBe(true);
    expect(signBody(body, SECRET)).toBe(good);
  });
  it('accepts upper-case hex and prefix, and surrounding spaces', () => {
    expect(verifySignature(body, ' SHA256=' + good.slice(7).toUpperCase() + ' ', SECRET)).toBe(true);
  });
  it('rejects a body changed by one byte', () => {
    const changed = Buffer.from(body.toString().replace('[]', '[ ]'));
    expect(verifySignature(changed, good, SECRET)).toBe(false);
  });
  it('rejects re-serialised JSON (must hash raw bytes)', () => {
    const pretty = JSON.stringify(JSON.parse(body.toString()), null, 2);
    expect(verifySignature(pretty, good, SECRET)).toBe(false);
  });
  it('rejects the wrong secret', () => {
    expect(verifySignature(body, good, 'other')).toBe(false);
  });
  it('rejects missing, malformed or duplicated headers', () => {
    for (const h of [undefined, null, '', 'sha256=', 'sha1=' + good.slice(7), good.slice(7), 'sha256=zz' + good.slice(9),
      good + '00', good.slice(0, -2), [good, good]]) {
      expect(verifySignature(body, h as never, SECRET)).toBe(false);
    }
  });
  it('fails closed when the secret is missing', () => {
    const noSecret = 'sha256=' + createHmac('sha256', '').update(body).digest('hex');
    expect(verifySignature(body, noSecret, '')).toBe(false);
    expect(verifySignature(body, noSecret, undefined)).toBe(false);
  });
  it('rejects a missing body', () => {
    expect(verifySignature(null, good, SECRET)).toBe(false);
  });
});
