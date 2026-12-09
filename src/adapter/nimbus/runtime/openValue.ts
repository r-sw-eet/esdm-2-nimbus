/** Names that a driver or a language of the family takes for something else than a key. */
const isForeign = (key: string): boolean => key.startsWith('$') || key === '__proto__' || key === '_bsontype';

/** Why an open value would not come back from the stores as it was sent, or null. A list of open values, no recursion. */
export const unkept = (value: unknown): string | null => {
    const open: unknown[] = [value];
    while (open.length > 0) {
        const next = open.pop();
        if (typeof next === 'number' && Math.abs(next) > Number.MAX_SAFE_INTEGER) {
            return 'a number beyond 2^53 is not kept';
        }
        if (next === null || typeof next !== 'object') continue;
        for (const [key, child] of Object.entries(next)) {
            if (!Array.isArray(next) && isForeign(key)) return `the key "${key}" is not kept`;
            open.push(child);
        }
    }
    return null;
};
