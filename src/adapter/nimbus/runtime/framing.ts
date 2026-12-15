// The headers every answer of the app carries against framing and sniffing (R15-78, R16-13, R16-14). No page may
// frame the app unless FRAME_ANCESTORS names it; the dev console never may.

import type { Context, Hono, Next } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { Misconfigured } from './errors.ts';

// No answer is a page: it loads nothing and no page frames it; a stored file is also sandboxed (R15-78).
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST = `(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*`;
const PORT = '(?::\\d{1,5})?';
const HTTPS_ORIGIN = new RegExp(`^https://${HOST}${PORT}$`, 'i');
const DEV_ORIGIN = new RegExp(`^http://localhost${PORT}$`, 'i');

/**
 * FRAME_ANCESTORS as a list (R16-14): `https://host` with an optional port and one leading wildcard label, or
 * `'self'`; `http://localhost` only in dev mode. Null when unset or `'none'` alone. Anything else is Misconfigured.
 */
export const frameAncestors = (text: string | undefined, devConsole: boolean): string[] | null => {
    const entries = (text ?? '').split(/\s+/).filter((entry) => entry !== '');
    if (entries.length === 0) return null;
    if (entries.includes("'none'")) {
        if (entries.length > 1) throw new Misconfigured("FRAME_ANCESTORS: 'none' stands alone");
        return null;
    }
    for (const entry of entries) {
        const ok = entry === "'self'" || HTTPS_ORIGIN.test(entry) || devConsole && DEV_ORIGIN.test(entry);
        if (!ok) {
            throw new Misconfigured(
                `FRAME_ANCESTORS: "${entry}" is no https origin, no https://*.host and not 'self'` +
                    (devConsole ? '' : ' (http://localhost only with DEV_CONSOLE=true)'),
            );
        }
    }
    return entries;
};

let ancestors: string[] | null = null;

/** R16-50: the context key under which a file download leaves its own Cross-Origin-Resource-Policy. */
export const FILE_CORP = 'fileCorp';

/** The policy of every answer outside `/_dev`. */
export const apiCsp = (): string =>
    ancestors === null ? API_CSP : `default-src 'none'; frame-ancestors ${ancestors.join(' ')}`;

/** The policy of a stored file: the answer policy, sandboxed. */
export const fileCsp = (): string => apiCsp() + '; sandbox';

const isDev = (path: string): boolean => path === '/_dev' || path.startsWith('/_dev/');

/**
 * Adds the framing headers to every answer of `app`; with the dev console a page of another origin may use it. A
 * bad FRAME_ANCESTORS ends the process (exit 78) before the app serves.
 */
export const applyFraming = (app: Hono, devConsole: boolean): void => {
    try {
        ancestors = frameAncestors(Deno.env.get('FRAME_ANCESTORS'), devConsole);
    } catch (error) {
        console.error(`configuration error: ${(error as Error).message}`);
        Deno.exit(78);
    }
    // R16-50: a file answer keeps the resource policy its download chose; the app-wide value below would replace it.
    app.use(async (c: Context, next: Next) => {
        await next();
        const corp: unknown = c.get(FILE_CORP);
        if (typeof corp === 'string') c.res.headers.set('Cross-Origin-Resource-Policy', corp);
    });
    app.use(
        secureHeaders({ xFrameOptions: false, ...(devConsole ? { crossOriginResourcePolicy: 'cross-origin' } : {}) }),
    );
    app.use(async (c: Context, next: Next) => {
        await next();
        const path = c.req.path;
        const deny = ancestors === null || isDev(path);
        const policy = deny ? API_CSP : apiCsp();
        c.res.headers.set('Content-Security-Policy', path.startsWith('/files/') ? policy + '; sandbox' : policy);
        if (deny) c.res.headers.set('X-Frame-Options', 'DENY');
        else c.res.headers.delete('X-Frame-Options');
    });
};
