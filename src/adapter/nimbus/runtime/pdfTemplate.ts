// The layout of a pdf export (R17-118): the texts of a template with their holes, each value in the locale's form, and
// the pages of a table, or of one record per page, as placed lines of text. The renderer draws this plan.

/** The keys of an `export-pdf` template this layout reads; the PdfLayout of exportPdf.ts fits it. */
export interface PdfTemplate {
    readonly page?: { readonly size?: string; readonly orientation?: string };
    readonly locales: Readonly<Record<string, Readonly<Record<string, string>>>>;
    readonly table?: readonly Readonly<Record<string, unknown>>[];
    readonly fields?: readonly Readonly<Record<string, unknown>>[];
    readonly 'default-locale': string;
}

/** What the door hands over besides the rows; the PdfContext of exportPdf.ts fits it. */
export interface PdfScope {
    readonly locale: string;
    readonly params: Readonly<Record<string, string | string[]>>;
    readonly caller: { readonly subject: string | null; readonly tenant: string | null };
    readonly now: string;
    readonly total: number;
}

/** What a compiled hole reads; a bare `now` of a hole is compiled to `exportTime`. */
export interface PdfValues {
    readonly params: Readonly<Record<string, string | string[]>>;
    readonly caller: { readonly subject: string | null; readonly tenant: string | null };
    readonly exportTime: string;
    readonly total: number;
    readonly page: number;
    readonly pages: number;
    readonly row: Readonly<Record<string, unknown>> | null;
}

export type PdfHole = (v: PdfValues) => unknown;

/** The compiled holes of one template, by their source text as written (trimmed). */
export type PdfHoles = Readonly<Record<string, PdfHole>>;

/** The width of a text in points at a font size. */
export type Measure = (text: string, size: number) => number;

export interface PlacedText {
    readonly text: string;
    readonly x: number;
    /** The baseline, from the bottom of the page. */
    readonly y: number;
    readonly size: number;
}

export interface PlacedLine {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
}

export interface PlannedPage {
    readonly width: number;
    readonly height: number;
    readonly texts: PlacedText[];
    readonly lines: PlacedLine[];
}

/** Page sizes in points, portrait. */
export const PAGE_SIZES: Readonly<Record<string, readonly [number, number]>> = {
    a4: [595.28, 841.89],
    a3: [841.89, 1190.55],
    letter: [612, 792],
};

export const MARGIN = 36;
export const TITLE_SIZE = 16;
export const HEADER_SIZE = 9;
export const BODY_SIZE = 9;
export const FOOTER_SIZE = 8;
const LEADING = 1.25;
const PAD = 3;
const GAP = 8;

interface LocaleForm {
    date(y: string, m: string, d: string): string;
    decimal: string;
    yes: string;
    no: string;
}

const dmy = (sep: string) => (y: string, m: string, d: string) => `${d}${sep}${m}${sep}${y}`;
const ymd = (sep: string) => (y: string, m: string, d: string) => `${y}${sep}${m}${sep}${d}`;
const unpadded = (form: (y: string, m: string, d: string) => string) => (y: string, m: string, d: string) =>
    form(y, String(Number(m)), String(Number(d)));

/** The fixed table of locale forms (short date, decimal mark, yes and no); a locale not in it takes ISO and `.`. */
export const LOCALE_FORMS: Readonly<Record<string, LocaleForm>> = {
    cs: { date: (y, m, d) => `${Number(d)}. ${Number(m)}. ${y}`, decimal: ',', yes: 'Ano', no: 'Ne' },
    da: { date: dmy('.'), decimal: ',', yes: 'Ja', no: 'Nej' },
    de: { date: dmy('.'), decimal: ',', yes: 'Ja', no: 'Nein' },
    'de-ch': { date: dmy('.'), decimal: '.', yes: 'Ja', no: 'Nein' },
    el: { date: unpadded(dmy('/')), decimal: ',', yes: 'Ναι', no: 'Όχι' },
    en: { date: (y, m, d) => `${Number(m)}/${Number(d)}/${y}`, decimal: '.', yes: 'Yes', no: 'No' },
    'en-au': { date: dmy('/'), decimal: '.', yes: 'Yes', no: 'No' },
    'en-gb': { date: dmy('/'), decimal: '.', yes: 'Yes', no: 'No' },
    'en-ie': { date: dmy('/'), decimal: '.', yes: 'Yes', no: 'No' },
    'en-nz': { date: dmy('/'), decimal: '.', yes: 'Yes', no: 'No' },
    es: { date: dmy('/'), decimal: ',', yes: 'Sí', no: 'No' },
    fi: { date: unpadded(dmy('.')), decimal: ',', yes: 'Kyllä', no: 'Ei' },
    fr: { date: dmy('/'), decimal: ',', yes: 'Oui', no: 'Non' },
    it: { date: dmy('/'), decimal: ',', yes: 'Sì', no: 'No' },
    nb: { date: dmy('.'), decimal: ',', yes: 'Ja', no: 'Nei' },
    nl: { date: dmy('-'), decimal: ',', yes: 'Ja', no: 'Nee' },
    no: { date: dmy('.'), decimal: ',', yes: 'Ja', no: 'Nei' },
    pl: { date: dmy('.'), decimal: ',', yes: 'Tak', no: 'Nie' },
    pt: { date: dmy('/'), decimal: ',', yes: 'Sim', no: 'Não' },
    ru: { date: dmy('.'), decimal: ',', yes: 'Да', no: 'Нет' },
    sv: { date: ymd('-'), decimal: ',', yes: 'Ja', no: 'Nej' },
    tr: { date: dmy('.'), decimal: ',', yes: 'Evet', no: 'Hayır' },
    uk: { date: dmy('.'), decimal: ',', yes: 'Так', no: 'Ні' },
};

const ISO_FORM: LocaleForm = { date: ymd('-'), decimal: '.', yes: 'Yes', no: 'No' };

/** The form of a locale: the code itself, else its primary subtag, else ISO. */
export const localeForm = (locale: string): LocaleForm => {
    const code = locale.toLowerCase();
    return LOCALE_FORMS[code] ?? LOCALE_FORMS[code.split('-')[0]] ?? ISO_FORM;
};

/** A number in plain decimal digits, never with an exponent; -0 is 0. */
const plainNumber = (value: number): string => {
    if (value === 0) return '0';
    const text = String(value);
    const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
    if (m === null) return text;
    const [, sign, head, tail = '', power] = m;
    const digits = head + tail;
    const point = 1 + Number(power);
    if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
    if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
    return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

const validDate = (y: string, m: string, d: string): boolean => {
    const at = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
    return at.getUTCFullYear() === Number(y) && at.getUTCMonth() === Number(m) - 1 && at.getUTCDate() === Number(d);
};

const dateTimeText = (at: Date, form: LocaleForm): string => {
    const iso = at.toISOString();
    return `${form.date(iso.slice(0, 4), iso.slice(5, 7), iso.slice(8, 10))} ${iso.slice(11, 16)} UTC`;
};

/** A value as the pdf prints it: null and erased empty, a date short, a number with the decimal mark, yes or no. */
export const valueText = (value: unknown, locale: string): string => {
    const form = localeForm(locale);
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') {
        const date = DATE.exec(value);
        if (date !== null) return validDate(date[1], date[2], date[3]) ? form.date(date[1], date[2], date[3]) : value;
        if (DATE_TIME.test(value)) {
            const at = new Date(value);
            return Number.isNaN(at.getTime()) ? value : dateTimeText(at, form);
        }
        return value;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? plainNumber(value).replace('.', form.decimal) : '';
    if (typeof value === 'boolean') return value ? form.yes : form.no;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : dateTimeText(value, form);
    if (Array.isArray(value)) return value.map((item) => valueText(item, locale)).filter((t) => t !== '').join(', ');
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return '';
    }
};

/** One line of text without control characters; a line break stays for the wrap. */
const clean = (text: string): string =>
    [...text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')].filter((char) => {
        const code = char.charCodeAt(0);
        return char === '\n' || (code >= 0x20 && code !== 0x7f);
    }).join('');

/** The value of one hole; a hole that throws, or that the generator did not compile, is empty. */
const holeValue = (holes: PdfHoles, source: string, values: PdfValues): unknown => {
    const hole = holes[source.trim()];
    if (hole === undefined) return null;
    try {
        return hole(values);
    } catch {
        return null;
    }
};

/** A text of the template with each `{{ expression }}` hole filled. */
export const fillText = (text: string, holes: PdfHoles, values: PdfValues, locale: string): string => {
    let out = '';
    let at = 0;
    while (at < text.length) {
        const open = text.indexOf('{{', at);
        const close = open < 0 ? -1 : text.indexOf('}}', open + 2);
        if (open < 0 || close < 0) break;
        out += text.slice(at, open) + valueText(holeValue(holes, text.slice(open + 2, close), values), locale);
        at = close + 2;
    }
    return clean(out + text.slice(at));
};

/** A title or label: one text for every locale, or one per locale (else the default locale's, else the first). */
export const localized = (value: unknown, locale: string, fallback: string): string => {
    if (typeof value === 'string') return value;
    if (value === null || typeof value !== 'object') return '';
    const map = value as Record<string, unknown>;
    const pick = map[locale] ?? map[fallback] ?? Object.values(map)[0];
    return typeof pick === 'string' ? pick : '';
};

/** The lines of a text in a width: words wrap, a word wider than the width breaks between characters. */
export const wrap = (text: string, width: number, size: number, measure: Measure): string[] => {
    const out: string[] = [];
    const space = measure(' ', size);
    for (const paragraph of clean(text).split('\n')) {
        let line = '';
        let used = 0;
        for (const word of paragraph.split(/ +/)) {
            if (word === '') continue;
            const w = measure(word, size);
            if (line !== '' && used + space + w <= width) {
                line += ' ' + word;
                used += space + w;
                continue;
            }
            if (line !== '') out.push(line);
            if (w <= width) {
                line = word;
                used = w;
                continue;
            }
            let piece = '';
            for (const char of word) {
                if (piece !== '' && measure(piece + char, size) > width) {
                    out.push(piece);
                    piece = char;
                } else piece += char;
            }
            line = piece;
            used = measure(piece, size);
        }
        out.push(line);
    }
    return out;
};

const lineHeight = (size: number): number => size * LEADING;

/** The page size of a template: `size` A4, A3 or letter (A4 when absent or unknown), `orientation` landscape turns it. */
export const pageSize = (template: PdfTemplate): [number, number] => {
    const [w, h] = PAGE_SIZES[String(template.page?.size ?? 'A4').toLowerCase()] ?? PAGE_SIZES.a4;
    return String(template.page?.orientation ?? '').toLowerCase() === 'landscape' ? [h, w] : [w, h];
};

interface Column {
    title: string;
    from: string;
    share: number;
    right: boolean;
}

const columnsOf = (items: readonly Readonly<Record<string, unknown>>[], locale: string, fallback: string): Column[] =>
    items.map((item) => {
        const share = Number(item.width ?? 1);
        return {
            title: localized(item.title ?? item.label, locale, fallback),
            from: String(item.from ?? ''),
            share: Number.isFinite(share) && share > 0 ? share : 1,
            right: item.align === 'right',
        };
    });

/**
 * The pages of an export: the title on the first page, the header on each, then the table with its column titles
 * repeated on each page (a row never splits), or one record per page; `empty` without rows; the footer last.
 */
export const planPdf = async (
    template: PdfTemplate,
    rows: AsyncIterable<readonly Readonly<Record<string, unknown>>[]>,
    scope: PdfScope,
    holes: PdfHoles,
    measure: Measure,
): Promise<PlannedPage[]> => {
    const fallback = template['default-locale'];
    const locale = scope.locale;
    const texts = template.locales[locale] ?? template.locales[fallback] ?? {};
    const base: PdfValues = {
        params: scope.params,
        caller: scope.caller,
        exportTime: scope.now,
        total: scope.total,
        page: 0,
        pages: 0,
        row: null,
    };
    const fill = (text: string | undefined, values: PdfValues = base): string =>
        text === undefined ? '' : fillText(text, holes, values, locale);
    const [width, height] = pageSize(template);
    const inner = width - 2 * MARGIN;
    const bottom = MARGIN + lineHeight(FOOTER_SIZE) + GAP;
    const title = fill(texts.title);
    const header = fill(texts.header);
    const pages: PlannedPage[] = [];
    let page: PlannedPage = { width, height, texts: [], lines: [] };
    let y = 0;

    const place = (lines: string[], x: number, size: number, right = 0): void => {
        for (const line of lines) {
            const at = right > 0 ? x + right - measure(line, size) : x;
            page.texts.push({ text: line, x: at, y: y - size, size });
            y -= lineHeight(size);
        }
    };
    const newPage = (): void => {
        page = { width, height, texts: [], lines: [] };
        pages.push(page);
        y = height - MARGIN;
        if (pages.length === 1 && title !== '') {
            place(wrap(title, inner, TITLE_SIZE, measure), MARGIN, TITLE_SIZE);
            y -= GAP / 2;
        }
        if (header !== '') {
            place(wrap(header, inner, HEADER_SIZE, measure), MARGIN, HEADER_SIZE);
        }
        y -= GAP;
    };
    /** Cells side by side in one band; the band is cut to `room` lines when it would not fit an empty page. */
    const band = (cells: string[][], xs: number[], widths: number[], right: boolean[], room: number): void => {
        const top = y;
        const most = Math.min(Math.max(1, ...cells.map((c) => c.length)), room);
        cells.forEach((lines, i) => {
            y = top - PAD;
            place(lines.slice(0, most), xs[i] + PAD, BODY_SIZE, right[i] ? widths[i] - 2 * PAD : 0);
        });
        y = top - PAD * 2 - most * lineHeight(BODY_SIZE);
        page.lines.push({ x1: MARGIN, y1: y, x2: width - MARGIN, y2: y });
    };
    const bandHeight = (cells: string[][]): number =>
        PAD * 2 + Math.max(1, ...cells.map((c) => c.length)) * lineHeight(BODY_SIZE);
    const roomLines = (): number => Math.max(1, Math.floor((y - bottom - PAD * 2) / lineHeight(BODY_SIZE)));

    newPage();
    let count = 0;
    if (template.fields !== undefined) {
        const fields = columnsOf(template.fields, locale, fallback);
        const labelWidth = inner * 0.3;
        const xs = [MARGIN, MARGIN + labelWidth];
        const widths = [labelWidth, inner - labelWidth];
        for await (const chunk of rows) {
            for (const row of chunk) {
                if (count > 0) newPage();
                count++;
                const values = { ...base, row };
                for (const field of fields) {
                    const cells = [
                        wrap(field.title, widths[0] - 2 * PAD, BODY_SIZE, measure),
                        wrap(
                            valueText(holeValue(holes, field.from, values), locale),
                            widths[1] - 2 * PAD,
                            BODY_SIZE,
                            measure,
                        ),
                    ];
                    if (y - bandHeight(cells) < bottom) newPage();
                    band(cells, xs, widths, [false, false], roomLines());
                }
            }
        }
    } else {
        const columns = columnsOf(template.table ?? [], locale, fallback);
        const shares = columns.reduce((sum, c) => sum + c.share, 0) || 1;
        const widths = columns.map((c) => (inner * c.share) / shares);
        const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((sum, w) => sum + w, 0));
        const right = columns.map((c) => c.right);
        const cellsOf = (texts: string[]) => texts.map((t, i) => wrap(t, widths[i] - 2 * PAD, BODY_SIZE, measure));
        const titles = cellsOf(columns.map((c) => c.title));
        const titleBand = (): void => {
            page.lines.push({ x1: MARGIN, y1: y, x2: width - MARGIN, y2: y });
            band(titles, xs, widths, right, roomLines());
        };
        let onPage = 0;
        for await (const chunk of rows) {
            for (const row of chunk) {
                const values = { ...base, row };
                const cells = cellsOf(columns.map((c) => valueText(holeValue(holes, c.from, values), locale)));
                if (count === 0) titleBand();
                else if (onPage > 0 && y - bandHeight(cells) < bottom) {
                    newPage();
                    titleBand();
                    onPage = 0;
                }
                band(cells, xs, widths, right, roomLines());
                onPage++;
                count++;
            }
        }
    }
    if (count === 0 && texts.empty !== undefined) {
        place(wrap(fill(texts.empty), inner, BODY_SIZE, measure), MARGIN, BODY_SIZE);
    }
    pages.forEach((p, i) => {
        const footer = fill(texts.footer, { ...base, page: i + 1, pages: pages.length });
        if (footer === '') return;
        const line = wrap(footer, inner, FOOTER_SIZE, measure)[0] ?? '';
        p.texts.push({ text: line, x: (width - measure(line, FOOTER_SIZE)) / 2, y: MARGIN, size: FOOTER_SIZE });
    });
    return pages;
};
