import { assertEquals, assertThrows } from '@std/assert';
import {
    compareBytes,
    distanceM as distance,
    matchFactor,
    mongoFilter,
    mongoSort,
    osaDistance as osa,
    type ParamSpec,
    parseParams,
    QueryRefusal,
    reindex as hiddenOf,
    search,
    type SearchConfig,
    secondWords,
    sortCopy,
    stem,
    words,
} from '../src/adapter/nimbus/runtime/query.ts';

// Catches a sort by plain lower case (Öhler after Zimmer) and a digit sort by text (12 before 5).
Deno.test('sort copy orders like a German phone book (0008 §4)', () => {
    assertEquals(sortCopy('Öhler Stahl'), 'oehler stahl');
    assertEquals(sortCopy('baco Metall'), 'baco metall');
    assertEquals(sortCopy('b & p Metall'), 'b p metall');
    assertEquals(sortCopy('10 Achsen'), '0210 achsen');
    assertEquals(sortCopy('007'), '017');
    const names = ['Zimmer', 'Müller', 'Öhler', '10 Achsen', 'Bergmann', 'Mueller', 'baco', 'Altrup', '2 Achsen'];
    names.sort((a, b) => compareBytes(sortCopy(a), sortCopy(b)) || compareBytes(a, b));
    assertEquals(names, [
        '2 Achsen',
        '10 Achsen',
        'Altrup',
        'baco',
        'Bergmann',
        'Mueller',
        'Müller',
        'Öhler',
        'Zimmer',
    ]);
});

// Catches a fold without NFC (a decomposed ä would stay "a" plus a mark) and a missing accent strip.
Deno.test('words fold umlauts, sharp s and accents, and cut at non-letters (0009 §2)', () => {
    assertEquals(words('Gießerei'), ['giesserei']);
    assertEquals(words('Fräsen'), ['fraesen']);
    assertEquals(words('5-Achs-Fräsen'), ['5', 'achs', 'fraesen']);
    assertEquals(words('Café C++'), ['cafe', 'c']);
    assertEquals(words('++'), []);
    assertEquals(secondWords('Müller für Gießerei'), ['muller', 'fur']);
});

// Catches UTF-16 code unit order, which puts U+FF5E after an astral character.
Deno.test('compareBytes is UTF-8 byte order', () => {
    assertEquals(compareBytes('u', 'ü') < 0, true);
    assertEquals(compareBytes('～', '\u{1f600}') < 0, true);
});

const specs: ParamSpec[] = [
    { name: 'districts', type: 'array', items: 'string', required: false },
    { name: 'page', type: 'integer', items: null, required: false, default: 1, minimum: 1 },
    { name: 'pageSize', type: 'integer', items: null, required: false, default: 15, minimum: 1, maximum: 50 },
    { name: 'sort', type: 'string', items: null, required: false, default: 'name', enum: ['name', '-listedOn'] },
];

const refusal = (raw: Record<string, string[]>): Record<string, unknown> => {
    try {
        parseParams('find-companies', specs, raw);
    } catch (e) {
        if (e instanceof QueryRefusal) return { message: e.message, ...e.details };
        throw e;
    }
    throw new Error('not refused');
};

// Catches a parser that ignores unknown keys (a misspelled filter would return the whole model).
Deno.test('parseParams refuses unknown keys, wrong types and broken limits (0008 §5)', () => {
    assertEquals(refusal({ district: ['ML'] }).errorCode, 'UNKNOWN_PARAMETER');
    assertEquals(refusal({ district: ['ML'] }).parameter, 'district');
    assertEquals(refusal({ page: ['two'] }).message, 'page must be an integer');
    assertEquals(refusal({ pageSize: ['51'] }).message, 'pageSize must be at most 50');
    assertEquals(refusal({ page: ['0'] }).message, 'page must be at least 1');
    assertEquals(refusal({ sort: ['-name'] }).parameter, 'sort');
});

// Catches defaults that are not applied and a single list value that is not a list of one.
Deno.test('parseParams applies defaults and keeps a list of one', () => {
    assertEquals(parseParams('q', specs, { districts: ['ML'] }), {
        districts: ['ML'],
        page: 1,
        pageSize: 15,
        sort: 'name',
    });
    assertEquals(parseParams('q', specs, { districts: ['ML', 'OQ'] }).districts, ['ML', 'OQ']);
});

// Catches applying a constraint whose parameter is absent, and dropping the facet exclusion.
Deno.test('mongoFilter skips absent parameters and the excepted field', () => {
    const constraints = [
        {
            name: 'd',
            params: ['districts'],
            fields: ['district'],
            filter: (p: Record<string, unknown>) => ({ district: { $in: p.districts } }),
        },
        {
            name: 'b',
            params: ['branch'],
            fields: ['branchCodes'],
            filter: (p: Record<string, unknown>) => ({ branchCodes: p.branch }),
        },
    ];
    assertEquals(mongoFilter(constraints, {}), {});
    assertEquals(mongoFilter(constraints, { districts: ['ML'] }), { district: { $in: ['ML'] } });
    assertEquals(mongoFilter(constraints, { districts: ['ML'], branch: 'x' }).$and.length, 2);
    assertEquals(mongoFilter(constraints, { districts: ['ML'], branch: 'x' }, 'district'), { branchCodes: 'x' });
});

// Catches a sort without the key as the last field (ties would come back in store order).
Deno.test('mongoSort sorts the copy, then the bytes, then the key', () => {
    assertEquals(mongoSort([{ field: 'name', desc: false, kind: 'text' }], 'id'), [['_sort.name', 1], ['name', 1], [
        'id',
        1,
    ]]);
    assertEquals(mongoSort([{ field: 'listedOn', desc: true, kind: 'bytes' }], 'id'), [['listedOn', -1], ['id', 1]]);
    assertEquals(mongoSort([], 'id'), [['id', 1]]);
});

// Catches plain Levenshtein (a swap would count 2) and the wrong suffix order in the stemmer.
Deno.test('osa counts a swap as one step; the light stemmer cuts one suffix', () => {
    assertEquals(osa('werkzueg', 'werkzeug', 2), 1);
    assertEquals(osa('dron', 'dorn', 2), 1);
    assertEquals(osa('giesserai', 'giesserei', 2), 1);
    assertEquals(stem('werkzeugen'), 'werkzeug');
    assertEquals(stem('drehen'), 'drehen');
    assertEquals(stem('fraesen'), 'fraes');
    assertEquals(stem('blaues'), 'blaue');
});

const companies: SearchConfig = {
    fields: [
        { name: 'name', weight: 3, list: false },
        { name: 'branchTitles', weight: 1.5, list: true },
        { name: 'city', weight: 1, list: false },
        { name: 'description', weight: 1, list: false },
    ],
    prefix: 3,
    typos: [5, 9],
    second: true,
    synonyms: [],
    stemming: false,
    branchFields: null,
    geo: ['lat', 'lng'],
    facets: ['district'],
};

const row = (
    id: string,
    name: string,
    city: string,
    district: string,
    titles: string[],
    description: string,
    lat: number,
    lng: number,
) => {
    const doc = { id, name, city, district, branchTitles: titles, description, lat, lng };
    return { ...doc, ...hiddenOf(doc, [], companies) };
};

const rows = [
    row(
        'a',
        'Acme Fräsen',
        'Lüdenbracht',
        'ML',
        ['Herstellung von Werkzeugmaschinen für die Metallbearbeitung'],
        'Simultanfräsen und Drehen nach Zeichnung',
        51.2195,
        -12.3727,
    ),
    row(
        'c',
        'Altrup Werkzeug',
        'Altrup',
        'ML',
        ['Herstellung von Werkzeugen', 'Herstellung von Werkzeugmaschinen für die Metallbearbeitung'],
        'Stanzwerkzeuge und Vorrichtungen',
        51.2986,
        -12.3269,
    ),
    row(
        'b',
        'Bergmann Gießerei',
        'Olda',
        'OQ',
        ['Eisengießereien'],
        'Grauguss und Sphäroguss für den Maschinenbau',
        51.0289,
        -12.1486,
    ),
    row(
        'e',
        'Öhler Stahl',
        'Soret',
        'SP',
        ['Erzeugung von Roheisen, Stahl und Ferrolegierungen'],
        'Stahlhandel und Zuschnitt, auch Fräsen',
        51.5711,
        -11.8908,
    ),
];

const relevance = [{ field: 'relevance', desc: false, kind: 'relevance' as const }, {
    field: 'name',
    desc: false,
    kind: 'text' as const,
}];

const ask = (params: Record<string, unknown>) =>
    search(
        companies,
        'find-companies',
        { page: 1, pageSize: 15, ...params },
        rows,
        { district: rows },
        relevance,
        'id',
        null,
    );

// Each case pins one row of the 0009 example table: a wrong weight, kind factor or second-spelling
// halving changes the order or the hits.
Deno.test('search scores exact, prefix, typo and second spelling as 0009 §4 says', () => {
    assertEquals(ask({ q: 'werkzeug' }).items.map((d) => d.id), ['c', 'a']);
    assertEquals(ask({ q: 'werkzeug' }).hits, [{ matchedIn: ['name', 'branchTitles'] }, {
        matchedIn: ['branchTitles'],
    }]);
    assertEquals(ask({ q: 'frasen' }).items.map((d) => d.id), ['a', 'e']);
    assertEquals(ask({ q: 'fur' }).items.map((d) => d.id), ['a', 'c', 'b']);
    assertEquals(ask({ q: 'sta' }).items.map((d) => d.id), ['e', 'c']);
    assertEquals(ask({ q: 'sta' }).hits?.[0], { matchedIn: ['name', 'branchTitles', 'description'] });
    assertEquals(ask({ q: 'gi' }).total, 0);
    assertEquals(ask({ q: 'Werkzueg' }).items.map((d) => d.id), ['c']);
    assertEquals(ask({ q: 'altrup' }).hits, [{ matchedIn: ['name', 'city'] }]);
    assertEquals(ask({ q: 'C++' }).total, 0);
});

// Catches facets that count only the current page, or that apply the facet's own filter.
Deno.test('facets order by count, then value bytes', () => {
    assertEquals(ask({}).facets?.district, [{ value: 'ML', count: 2 }, { value: 'OQ', count: 1 }, {
        value: 'SP',
        count: 1,
    }]);
    assertEquals(ask({ q: 'fraesen' }).facets?.district, [{ value: 'ML', count: 1 }, { value: 'SP', count: 1 }]);
});

// Catches rounding down instead of half-up, and a flat-earth distance.
Deno.test('distance is haversine in whole meters', () => {
    assertEquals(distance(51.2195, -12.3727, 51.2986, -12.3269), 9355);
    assertEquals(distance(51.2195, -12.3727, 51.0289, -12.1486), 26340);
    assertEquals(distance(51.2195, -12.3727, 51.5711, -11.8908), 51442);
    const near = search(
        companies,
        'f',
        { page: 1, pageSize: 15, near: '51.2195,-12.3727' },
        rows,
        {},
        [{ field: 'distance', desc: false, kind: 'distance' }],
        'id',
        null,
    );
    assertEquals(near.items.map((d) => d.id), ['a', 'c', 'b', 'e']);
    assertEquals(near.hits?.[1], { matchedIn: [], distance: 9355 });
});

// Catches a distance sort that silently falls back to the key, and an unchecked point.
Deno.test('search refuses distance without near and a point off the map', () => {
    const sortByDistance = [{ field: 'distance', desc: false, kind: 'distance' as const }];
    assertThrows(() => search(companies, 'f', {}, rows, {}, sortByDistance, 'id', null), QueryRefusal);
    assertThrows(() => search(companies, 'f', { near: '91,7' }, rows, {}, sortByDistance, 'id', null), QueryRefusal);
    assertThrows(() => search(companies, 'f', { near: 'north' }, rows, {}, sortByDistance, 'id', null), QueryRefusal);
});

// Catches a typo allowance below the configured length (dron would find dorn by default).
Deno.test('matchFactor honours the prefix and typo lengths', () => {
    assertEquals(matchFactor(companies, 'dron', 'dorn'), 0);
    assertEquals(matchFactor({ ...companies, typos: [4, 8] }, 'dron', 'dorn'), 0.25);
    assertEquals(matchFactor(companies, 'gies', 'giesserei'), 0.5);
    assertEquals(matchFactor({ ...companies, prefix: 4 }, 'sta', 'stahl'), 0);
});
