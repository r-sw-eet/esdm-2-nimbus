// What a token says about how its person signed in (RFC 8176 `amr`, OIDC `acr`); the second factor check reads it.

/** The authentication claims of a token; null where the token has none. */
export interface TokenFactor {
    amr: readonly string[] | null;
    acr: string | null;
}

/** The `amr` and `acr` of a verified token payload. */
export const tokenFactor = (payload: Record<string, unknown>): TokenFactor => {
    const amr = payload['amr'];
    const acr = payload['acr'];
    return {
        amr: Array.isArray(amr) ? amr.filter((value): value is string => typeof value === 'string') : null,
        acr: typeof acr === 'string' ? acr : null,
    };
};
