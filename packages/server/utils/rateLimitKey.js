import jwt from 'jsonwebtoken';
import { ipKeyGenerator } from 'express-rate-limit';
import { getCookieValue } from './authCookie.js';

/**
 * Who a request counts against in the API rate limit (plan integral, 0.4). Every till, phone and
 * office computer of the shop leaves through the same public IP: counting by IP alone would block
 * the whole shop together. A request with a valid session token counts against its user; anything
 * else (no token, expired, forged) against its IP.
 */
export function rateLimitIdentity(req, jwtSecret) {
    const header = req.headers?.authorization;
    const token = (header?.startsWith('Bearer ') ? header.slice(7).trim() : null) || getCookieValue(req.headers?.cookie);
    if (token) {
        try {
            const payload = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
            if (payload?.id) return { key: `user:${payload.id}`, authenticated: true };
        } catch {
            // Not a valid session: it counts against the IP, like any anonymous request.
        }
    }
    return { key: `ip:${ipKeyGenerator(req.ip || '')}`, authenticated: false };
}