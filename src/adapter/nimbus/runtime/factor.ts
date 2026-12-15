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

/** The rule of `claims.factor` (R16-36): one list, `amr` or `acr`. */
export interface FactorPolicy {
    amr?: readonly string[];
    acr?: readonly string[];
}

/** FACTOR_HEADER of R16-35, with the `acr` values of an `acr` rule. */
export const factorHeader = (rule: FactorPolicy | null): string =>
    'Bearer error="insufficient_user_authentication", error_description="A second factor is required"' +
    (rule?.acr === undefined ? '' : `, acr_values="${rule.acr.join(' ')}"`);

/** Whether a token passes the rule; without a rule nothing passes. */
export const factorPasses = (rule: FactorPolicy | null, factor: TokenFactor | undefined): boolean => {
    if (rule === null || factor === undefined) return false;
    if (rule.amr !== undefined) return (factor.amr ?? []).some((value) => rule.amr!.includes(value));
    if (rule.acr !== undefined) return factor.acr !== null && rule.acr.includes(factor.acr);
    return false;
};

// ---- TOTP of RFC 6238 with TOTP_PARAMS, and the recovery codes of R16-40 ----------

export const TOTP_DIGITS = 6;
export const TOTP_STEP_S = 30;
export const TOTP_DRIFT = 1;
export const TOTP_SECRET_BYTES = 20;
export const RECOVERY_CODES = 10;
const RECOVERY_BYTES = 10;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding. */
export const base32 = (bytes: Uint8Array): string => {
    let out = '';
    let bits = 0;
    let value = 0;
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
    return out;
};

/** The bytes of a base32 text (case and padding ignored); null when a character is outside the alphabet. */
export const unbase32 = (text: string): Uint8Array<ArrayBuffer> | null => {
    const clean = text.replace(/=+$/, '').toUpperCase();
    const out: number[] = [];
    let bits = 0;
    let value = 0;
    for (const char of clean) {
        const index = ALPHABET.indexOf(char);
        if (index < 0) return null;
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return new Uint8Array(out);
};

/** A new TOTP secret as base32 (TOTP_SECRET_BYTES random bytes). */
export const newTotpSecret = (): string => base32(crypto.getRandomValues(new Uint8Array(TOTP_SECRET_BYTES)));

/** The step of a moment in milliseconds. */
export const totpStep = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_STEP_S);

/** The code of one step (RFC 4226 dynamic truncation), `digits` long. */
export const totpCode = async (
    secret: Uint8Array<ArrayBuffer>,
    step: number,
    digits = TOTP_DIGITS,
): Promise<string> => {
    const counter = new Uint8Array(8);
    new DataView(counter.buffer).setBigUint64(0, BigInt(step));
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
    const offset = mac[mac.length - 1] & 15;
    const value = new DataView(mac.buffer).getUint32(offset) & 0x7fffffff;
    return String(value % 10 ** digits).padStart(digits, '0');
};

/** The steps within the drift window whose code is `code`, newest first; none for a code of the wrong shape. */
export const matchingSteps = async (secretBase32: string, code: string, nowMs: number): Promise<number[]> => {
    const secret = unbase32(secretBase32);
    if (secret === null || !/^\d{6}$/.test(code)) return [];
    const now = totpStep(nowMs);
    const found: number[] = [];
    for (let step = now + TOTP_DRIFT; step >= now - TOTP_DRIFT; step--) {
        if (await totpCode(secret, step) === code) found.push(step);
    }
    return found;
};

/** The `otpauth://` URI an authenticator app reads (R16-37). */
export const otpauthUri = (audience: string, name: string, secretBase32: string): string =>
    `otpauth://totp/${encodeURIComponent(audience)}:${encodeURIComponent(name)}?secret=${secretBase32}` +
    `&issuer=${encodeURIComponent(audience)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_S}`;

/** R16-40: 80 random bits as 16 lower case base32 characters in four groups of four. */
export const newRecoveryCode = (): string =>
    base32(crypto.getRandomValues(new Uint8Array(RECOVERY_BYTES))).toLowerCase().match(/.{4}/g)!.join('-');

/** A recovery code without `-`, spaces and case: what is hashed and compared. */
export const foldRecoveryCode = (code: string): string => code.replace(/[-\s]/g, '').toLowerCase();
