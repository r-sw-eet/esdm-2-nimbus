import { camel } from '../support/str.ts';
import type { RawDocument } from './documentLoader.ts';

/** A kind or state name: lower-case kebab-case. */
export const KIND_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** A field name: camelCase or lower-case kebab-case. */
export const FIELD_NAME = /^[a-z][A-Za-z0-9]*(-[a-z0-9]+)*$/;

/** The longest name of any kind: a name is also a file name, a type name and an object key. */
export const MAX_NAME_LENGTH = 64;

// A key of this name changes the prototype or shadows a member of every generated object.
const PROTOTYPE_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);

/** Keys whose text value names a kind of the model. */
const KIND_REFERENCES = new Set([
    'domain',
    'boundedContext',
    'aggregate',
    'dynamicConsistencyBoundary',
    'event',
    'command',
    'readModel',
    'externalSystem',
]);

/** Lists whose entries name a kind of the model. */
const KIND_LISTS = new Set(['publishes', 'neutral', 'capabilities']);

/** Keys of a state machine whose values name a state. */
const STATE_KEYS = new Set(['initial', 'to', 'from']);

/** The parts of a JSON schema that hold further field schemas. */
const SCHEMA_PARTS = new Set(['items', 'additionalProperties', 'allOf', 'anyOf', 'oneOf']);

type Kind = 'kind' | 'state' | 'field';

const RULES: Record<Kind, { pattern: RegExp; text: string }> = {
    kind: { pattern: KIND_NAME, text: 'a kind name is lower-case kebab-case' },
    state: { pattern: KIND_NAME, text: 'a state name is lower-case kebab-case' },
    field: { pattern: FIELD_NAME, text: 'a field name is camelCase or lower-case kebab-case' },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const shown = (name: string): string => JSON.stringify(name.length > 80 ? name.slice(0, 80) + '...' : name);

/** Why a name is refused, or null when it is fine. */
export const nameProblem = (name: unknown, kind: Kind): string | null => {
    if (typeof name !== 'string') return null;
    const rule = RULES[kind];
    if (name.length > MAX_NAME_LENGTH) return `${shown(name)} has more than ${MAX_NAME_LENGTH} characters`;
    if (PROTOTYPE_NAMES.has(name)) return `${shown(name)} is a member of every JavaScript object`;
    if (!rule.pattern.test(name)) return `${shown(name)}: ${rule.text} (${rule.pattern.source})`;
    return null;
};

/**
 * Every name of one model document that the generator turns into code, a path or a key, by its pattern. The result
 * names the path of each refused name; empty when all pass.
 */
export const nameFindings = (document: RawDocument, file: string): string[] => {
    const errors: string[] = [];
    const docKind = String(document['kind'] ?? '');
    const at = `${file}: ${docKind || 'document'}${
        typeof document['name'] === 'string' ? ` ${shown(document['name'])}` : ''
    }`;
    const check = (name: unknown, kind: Kind, path: string) => {
        const problem = nameProblem(name, kind);
        if (problem !== null) errors.push(`${at}: ${path}: ${problem}`);
    };

    const schema = (node: unknown, path: string): void => {
        if (Array.isArray(node)) {
            node.forEach((entry, i) => schema(entry, `${path}[${i}]`));
            return;
        }
        if (!isRecord(node)) return;
        if (isRecord(node['properties'])) {
            const seen = new Map<string, string>();
            for (const [key, value] of Object.entries(node['properties'])) {
                const here = `${path}.properties[${shown(key)}]`;
                check(key, 'field', here);
                const twin = seen.get(camel(key));
                if (twin !== undefined && twin !== key) {
                    errors.push(`${at}: ${here}: ${shown(key)} and ${shown(twin)} give one name in the code`);
                }
                seen.set(camel(key), key);
                schema(value, here);
            }
        }
        if (Array.isArray(node['required'])) {
            node['required'].forEach((key, i) => check(key, 'field', `${path}.required[${i}]`));
        }
        for (const part of SCHEMA_PARTS) if (part in node) schema(node[part], `${path}.${part}`);
    };

    // Values of a scenario: the keys are field names, the values are data.
    const values = (node: unknown, path: string): void => {
        if (isRecord(node)) { for (const key of Object.keys(node)) check(key, 'field', `${path}[${shown(key)}]`); }
    };

    const walk = (node: unknown, path: string): void => {
        if (Array.isArray(node)) {
            node.forEach((entry, i) => walk(entry, `${path}[${i}]`));
            return;
        }
        if (!isRecord(node)) return;
        for (const [key, value] of Object.entries(node)) {
            const here = path === '' ? key : `${path}.${key}`;
            if (key === 'metadata' || key === 'description') continue;
            if (['data', 'state', 'schema', 'parameters', 'result'].includes(key) && isRecord(value)) {
                if (docKind === 'feature') values(value, here);
                else schema(value, here);
                continue;
            }
            if (docKind === 'field-types' && key === 'types' && isRecord(value)) {
                for (const name of Object.keys(value)) check(name, 'kind', `${here}[${shown(name)}]`);
                continue;
            }
            if (docKind === 'state-machine' && path !== '' && STATE_KEYS.has(key)) {
                (Array.isArray(value) ? value : [value]).forEach((state) => check(state, 'state', here));
                continue;
            }
            if (docKind === 'state-machine' && key === 'initial') {
                check(value, 'state', here);
                continue;
            }
            if (docKind === 'state-machine' && path.startsWith('states[') && key === 'name') {
                check(value, 'state', here);
                continue;
            }
            if (key === 'field' && typeof value === 'string') {
                check(value, 'field', here);
                continue;
            }
            if (KIND_REFERENCES.has(key) && typeof value === 'string') {
                check(value, 'kind', here);
                continue;
            }
            if (KIND_LISTS.has(key) && Array.isArray(value)) {
                value.forEach((name, i) => check(name, 'kind', `${here}[${i}]`));
                continue;
            }
            walk(value, here);
        }
    };

    check(document['name'], 'kind', 'name');
    const { name: _name, ...rest } = document;
    walk(rest, '');
    return errors;
};

// ---- wiring and auth.yaml ----------------------------------------------

/** The HTTP verbs an outbound call may use. */
export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** A call path: segments of unreserved or percent-encoded characters, `:` and `@`, and `{name}` holes. */
export const CALL_PATH = /^(\/([A-Za-z0-9._~:@-]|%[0-9A-Fa-f]{2}|\{[A-Za-z_][A-Za-z0-9_]*\})*)+$/;

/** A route path: the same characters, but no holes and no `:`, which the router would read as a pattern. */
export const ROUTE_PATH = /^(\/([A-Za-z0-9._~@-]|%[0-9A-Fa-f]{2})+)+\/?$/;

/** A header name: the token characters of RFC 9110. */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** An environment variable name. */
export const ENV_VAR = /^[A-Z][A-Z0-9_]*$/;

/** A key of the body a foreign system receives. */
export const BODY_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** A path hole: it becomes a name in the code. */
export const HOLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One segment of a claim path in `auth.yaml`. */
export const CLAIM_SEGMENT = /^[A-Za-z0-9_:/-]+$/;

const VALUE_TYPES = ['string', 'integer', 'number', 'boolean', 'array', 'object'];

/** Why a text is refused by a pattern, or null when it is fine. */
const patternProblem = (value: unknown, pattern: RegExp, text: string): string | null => {
    if (typeof value !== 'string') return `${shown(String(value))} is not a text`;
    if (value.length > MAX_NAME_LENGTH * 4) return `${shown(value)} has more than ${MAX_NAME_LENGTH * 4} characters`;
    if (PROTOTYPE_NAMES.has(value)) return `${shown(value)} is a member of every JavaScript object`;
    if (!pattern.test(value)) return `${shown(value)}: ${text} (${pattern.source})`;
    return null;
};

/**
 * Every name and text of one wiring file that the generator writes into code, a key or a path, by its pattern. The
 * result names the path of each refused value; empty when all pass. The lint of 0010 judges the rest. A finding on a
 * field that 0010 already gives a code starts with that code (`0010 E3: `), so it is reported under the spec's code.
 */
export const wiringFindings = (doc: RawDocument, file: string, side: 'outbound' | 'inbound'): string[] => {
    const errors: string[] = [];
    const at = (path: string, problem: string | null, code = '') => {
        if (problem !== null) errors.push(`${code === '' ? '' : `0010 ${code}: `}${file}: ${path}: ${problem}`);
    };
    const kindName = (path: string, value: unknown) => {
        if (value != null) at(path, nameProblem(String(value), 'kind'));
    };
    const pattern = (path: string, value: unknown, re: RegExp, text: string, code = '') => {
        if (value != null) at(path, patternProblem(value, re, text), code);
    };
    const env = (path: string, value: unknown) =>
        pattern(path, value, ENV_VAR, 'an env name is upper-case letters, digits and _', 'E3');
    const header = (path: string, value: unknown) =>
        pattern(path, value, HEADER_NAME, 'a header name has only the token characters of RFC 9110');
    const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
    const values = (path: string, raw: unknown, key: RegExp, text: string) => {
        for (const [name, spec] of Object.entries(record(raw))) {
            pattern(`${path}[${shown(name)}]`, name, key, text);
            const type = record(spec)['type'];
            if (type != null && !VALUE_TYPES.includes(String(type))) {
                at(
                    `${path}[${shown(name)}].type`,
                    `${shown(String(type))} is not one of ${VALUE_TYPES.join(', ')}`,
                    'E7',
                );
            }
        }
    };

    kindName('system', doc['system']);
    if (side === 'outbound') {
        const base = doc['base-url'];
        if (base != null && !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(String(base))) {
            pattern(
                'base-url',
                base,
                /^https?:\/\/[A-Za-z0-9._~:@%/!$&()*+,;=?#[\]-]+$/,
                'a base-url is an http(s) URL',
                'E7',
            );
        }
        const auth = record(doc['auth']);
        env('auth.env', auth['env']);
        header('auth.header', auth['header']);
        for (const [capability, raw] of Object.entries(record(doc['calls']))) {
            const here = `calls[${shown(capability)}]`;
            kindName(here, capability);
            const call = record(raw);
            const method = call['method'];
            if (method != null && !HTTP_METHODS.includes(String(method).toUpperCase())) {
                at(`${here}.method`, `${shown(String(method))} is not one of ${HTTP_METHODS.join(', ')}`, 'E7');
            }
            pattern(`${here}.path`, call['path'], CALL_PATH, 'a call path is a URL path with {name} holes', 'E7');
            values(`${here}.params`, call['params'], HOLE_NAME, 'a path hole is a name of letters, digits and _');
            values(`${here}.body`, call['body'], BODY_KEY, 'a body key is letters, digits, _, . and -');
        }
        return errors;
    }
    for (const [route, raw] of Object.entries(record(doc['routes']))) {
        const here = `routes[${shown(route)}]`;
        kindName(here, route);
        const spec = record(raw);
        kindName(`${here}.capability`, spec['capability']);
        kindName(`${here}.actor`, spec['actor']);
        pattern(`${here}.path`, spec['path'], ROUTE_PATH, 'a route path is a URL path without holes or :', 'E7');
        const token = record(spec['token']);
        env(`${here}.token.env`, token['env']);
        header(`${here}.token.header`, token['header']);
        const command = record(spec['command']);
        for (const key of ['boundedContext', 'aggregate', 'dynamicConsistencyBoundary', 'name']) {
            kindName(`${here}.command.${key}`, command[key]);
        }
    }
    return errors;
};

/** Every value of `auth.yaml` the app turns into an env name or a key it walks, by its pattern; empty when all pass. */
export const authFindings = (raw: RawDocument, file: string): string[] => {
    const errors: string[] = [];
    const auth = isRecord(raw['auth']) ? raw['auth'] : {};
    for (const key of ['key', 'issuer', 'audience']) {
        const value = auth[key];
        if (typeof value === 'string' && value.startsWith('${') && !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(value)) {
            errors.push(`${file}: auth.${key}: ${shown(value)}: an env reference is \${NAME}, NAME ${ENV_VAR.source}`);
        }
    }
    const issue = isRecord(auth['issue']) ? auth['issue'] : {};
    const privateKey = issue['privateKey'];
    if (typeof privateKey === 'string' && privateKey.startsWith('${') && !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(privateKey)) {
        errors.push(`${file}: auth.issue.privateKey: ${shown(privateKey)}: an env reference is \${NAME}`);
    }
    for (const [name, value] of Object.entries(isRecord(auth['claims']) ? auth['claims'] : {})) {
        if (typeof value !== 'string') continue;
        for (const segment of value.split('.')) {
            const problem = segment === '' ? null : patternProblem(
                segment,
                CLAIM_SEGMENT,
                'a claim path segment is letters, digits, _, :, / and -',
            );
            if (problem !== null) errors.push(`${file}: auth.claims.${name}: ${problem}`);
        }
    }
    return errors;
};
