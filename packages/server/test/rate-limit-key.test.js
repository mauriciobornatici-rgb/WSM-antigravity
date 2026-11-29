import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

import { rateLimitIdentity } from '../utils/rateLimitKey.js';
import { AUTH_COOKIE_NAME } from '../utils/authCookie.js';

const SECRET = 'test-secret';
const token = (payload, secret = SECRET, options = {}) => jwt.sign(payload, secret, { algorithm: 'HS256', ...options });

// Plan integral 0.4: the tills of a shop share one public IP and must not block each other.
test('a valid session counts against its user, by bearer token or by cookie', () => {
    const bearer = rateLimitIdentity({ ip: '200.1.1.1', headers: { authorization: `Bearer ${token({ id: 'u1' })}` } }, SECRET);
    assert.deepEqual(bearer, { key: 'user:u1', authenticated: true });
    const cookie = rateLimitIdentity({ ip: '200.1.1.1', headers: { cookie: `${AUTH_COOKIE_NAME}=${token({ id: 'u2' })}` } }, SECRET);
    assert.deepEqual(cookie, { key: 'user:u2', authenticated: true });
});

test('no token, a forged one or an expired one count against the IP', () => {
    const anonymous = rateLimitIdentity({ ip: '200.1.1.1', headers: {} }, SECRET);
    assert.deepEqual(anonymous, { key: 'ip:200.1.1.1', authenticated: false });
    const forged = rateLimitIdentity({ ip: '200.1.1.1', headers: { authorization: `Bearer ${token({ id: 'u1' }, 'other')}` } }, SECRET);
    assert.equal(forged.authenticated, false);
    const expired = rateLimitIdentity({ ip: '200.1.1.1', headers: { authorization: `Bearer ${token({ id: 'u1' }, SECRET, { expiresIn: -10 })}` } }, SECRET);
    assert.equal(expired.key, 'ip:200.1.1.1');
    assert.equal(rateLimitIdentity({ headers: { authorization: `Bearer ${token({ role: 'admin' })}` } }, SECRET).authenticated, false);
});