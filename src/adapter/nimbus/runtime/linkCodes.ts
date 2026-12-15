// The link codes of the host platforms (R17-147): drawn uniformly, shown `XXXX-XXXX`, read without case, hyphens and
// spaces, and stored only as the SHA-256 of their 8 characters.

/** HOST_LINK_CODE_MS of the blueprint constants: how long a link code is good, on the app clock. */
export const HOST_LINK_CODE_MS = 600_000;
/** HOST_LINK_ALPHABET of the blueprint constants: 20 consonants, as RFC 8628 suggests. */
export const HOST_LINK_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
export const HOST_LINK_CODE_LENGTH = 8;
// The largest multiple of the alphabet below 256: a byte above it is skipped, so every character is equally likely.
const UNIFORM_BELOW = 256 - 256 % HOST_LINK_ALPHABET.length;

/** The code the random bytes give, by rejection sampling; null when they run out before 8 characters. */
export const codeOf = (bytes: Uint8Array): string | null => {
    let code = '';
    for (const byte of bytes) {
        if (byte >= UNIFORM_BELOW) continue;
        code += HOST_LINK_ALPHABET[byte % HOST_LINK_ALPHABET.length];
        if (code.length === HOST_LINK_CODE_LENGTH) return code;
    }
    return null;
};

/** The form a person reads: `XXXX-XXXX`. */
export const shownCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

/** A typed code without case, hyphens and spaces; null when it cannot be a code. */
export const readCode = (text: string): string | null => {
    const plain = text.replace(/[-\s]/g, '').toUpperCase();
    return plain.length === HOST_LINK_CODE_LENGTH && [...plain].every((ch) => HOST_LINK_ALPHABET.includes(ch))
        ? plain
        : null;
};

/** The SHA-256 of the 8 upper-case characters, hex: all the store keeps of a code. */
export const codeHash = async (code: string): Promise<string> =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))))
        .map((byte) => byte.toString(16).padStart(2, '0')).join('');
