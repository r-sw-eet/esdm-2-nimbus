/** Control characters, DEL and the two line separators end or bend a line inside a literal. */
const unsafe = (code: number): boolean => code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;

/** A single-quoted TypeScript string literal; line ends, control and line separator characters are escaped too. */
export const q = (value: string): string => {
    let text = '';
    for (const char of value) {
        const code = char.charCodeAt(0);
        if (char === '\\' || char === "'") text += '\\' + char;
        else if (unsafe(code)) text += '\\u' + code.toString(16).padStart(4, '0');
        else text += char;
    }
    return `'${text}'`;
};
