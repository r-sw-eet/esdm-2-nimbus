// The bytes the fix of R15-51 changes in an app of an earlier release with `flags: url`: one isolate reads FLAGS_URL
// and hands the values to the HTTP workers, where before each isolate polled on its own.

const WORKERS_LINES = ["import { shareFlags } from './shared/flags.ts';\n", '        shareFlags(worker);\n'];

/** The text with that fix undone; `flags.ts` itself is not compared, its tests are v06FlagsIsolates and v04W3DoorsFlags. */
export const beforeFlagShare = (path: string, text: string): string => {
    if (/(^|\/)flags\.ts$/.test(path) && text.includes('export const startFlags')) return '';
    return path === 'src/workers.ts' ? WORKERS_LINES.reduce((out, line) => out.replace(line, ''), text) : text;
};
