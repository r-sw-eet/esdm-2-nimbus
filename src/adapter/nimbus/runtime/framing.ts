// The headers every answer of the app carries against framing and sniffing (R15-78, R16-13, R16-14).

import type { Context, Hono, Next } from 'hono';
import { secureHeaders } from 'hono/secure-headers';

// No answer is a page: it loads nothing and no page frames it; a stored file is also sandboxed (R15-78).
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

/** Adds the framing headers to every answer of `app`; with the dev console a page of another origin may use it. */
export const applyFraming = (app: Hono, devConsole: boolean): void => {
    app.use(secureHeaders(devConsole ? { crossOriginResourcePolicy: 'cross-origin' } : {}));
    app.use(async (c: Context, next: Next) => {
        await next();
        c.res.headers.set(
            'Content-Security-Policy',
            c.req.path.startsWith('/files/') ? API_CSP + '; sandbox' : API_CSP,
        );
    });
};
