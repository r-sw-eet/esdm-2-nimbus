// The lints of custom code stubs (1005, R17-158); the codes and their owner are in ../v06Codes.ts. 1005-E3 is the drift
// refusal of the generation, 1005-W1 and W2 are said by the ledger (src/cli/stubLedger.ts): both need the output folder.

import { ANNOTATION } from '../../model/marks.ts';
import type { Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';

const NAME = /^[a-z][a-z0-9-]*$/;
const CODE = /^[A-Z][A-Z0-9_]*$/;

/** The codes of the family's error tables (blueprint section 2 and the tables of 0.4 to 0.6): no stub may answer one. */
export const FAMILY_CODES: ReadonlySet<string> = new Set([
    'ACCESS_DENIED',
    'ACTING_AS_REFUSED',
    'ACTING_SESSION_CLOSED',
    'API_VERSION_RETIRED',
    'API_VERSION_UNKNOWN',
    'BAD_REQUEST',
    'BODY_TOO_LARGE',
    'BUSY',
    'CHALLENGE_FAILED',
    'CHALLENGE_REQUIRED',
    'CONCURRENCY_CONFLICT',
    'CONCURRENT_WRITE',
    'CONFLICT',
    'CUSTOM_REFUSAL',
    'DUPLICATE_IMPORT_KEY',
    'EXPORT_EXPIRED',
    'EXPORT_JOBS_BUSY',
    'EXPORT_NOT_READY',
    'EXPORT_TOO_LARGE',
    'FACTOR_REQUIRED',
    'FILE_INFECTED',
    'FILE_KIND',
    'FILE_TOO_LARGE',
    'FLAG_OFF',
    'FORBIDDEN',
    'GONE',
    'GUARD_VIOLATION',
    'HOST_TENANT_LINKED',
    'IDEMPOTENCY_KEY_MISSING',
    'ILLEGAL_TRANSITION',
    'IMPORT_REFUSED',
    'INTERNAL_SERVER_ERROR',
    'INVALID_FILE',
    'INVALID_ID',
    'INVALID_INPUT',
    'INVALID_PARAMETER',
    'INVARIANT_VIOLATION',
    'LIMIT_REACHED',
    'LOGOUT_TOKEN_INVALID',
    'METHOD_NOT_ALLOWED',
    'NAME_TAKEN',
    'NOT_ACCEPTABLE',
    'NOT_CONFIRMED',
    'NOT_FOUND',
    'NOT_IMPLEMENTED',
    'ORIGIN_REFUSED',
    'PERSONAL_WRITE_LIMIT',
    'PRECONDITION_REQUIRED',
    'PREFERENCE_LOCKED',
    'PROTOCOL_VERSION',
    'RATE_LIMITED',
    'ROLE_ABOVE_GRANTOR',
    'SCAN_UNAVAILABLE',
    'SERVICE_UNAVAILABLE',
    'SIGN_IN_FAILED',
    'STARTING',
    'STORE_UNAVAILABLE',
    'STUB_EMPTY',
    'SUBJECT_NOT_PRISTINE',
    'TOKEN_INVALID',
    'TOKEN_MISSING',
    'TOO_MANY_ATTEMPTS',
    'TOO_MANY_REQUESTS',
    'TOO_MANY_ROWS',
    'TOO_MANY_STREAMS',
    'TYPE_IN_USE',
    'UNAUTHORIZED',
    'UNKNOWN_COLUMN',
    'UNPROCESSABLE',
    'UNSUPPORTED_MEDIA_TYPE',
]);

const codesOf = (value: string): string[] => value.split(',').map((code) => code.trim());

const findings = (model: Model): Findings => {
    const errors: string[] = [];
    const seats: [string, string][] = [
        ...model.aggregates().flatMap((aggregate) =>
            aggregate.commands.flatMap((command): [string, string][] => {
                const name = command.annotations[ANNOTATION.custom];
                return name === undefined ? [] : [[name, `command "${command.name}"`]];
            })
        ),
        ...model.policies.flatMap((policy): [string, string][] => {
            const name = policy.annotations[ANNOTATION.custom];
            return name === undefined ? [] : [[name, `policy "${policy.name}"`]];
        }),
    ];
    const seen = new Map<string, string>();
    for (const [name, at] of seats) {
        const first = seen.get(name);
        if (first !== undefined) errors.push(`1005-E2: ${at}: the custom stub "${name}" is declared by ${first} too`);
        else seen.set(name, at);
    }
    for (const policy of model.policies) {
        if (policy.annotations[ANNOTATION.custom] === undefined) continue;
        const at = `policy "${policy.name}"`;
        if (policy.annotations[ANNOTATION.mapping] !== undefined) {
            errors.push(`1005-E5: ${at}: custom and mapping both fill the command; keep one`);
        }
        if (policy.emits.length !== 1) {
            errors.push(
                `1005-E1: ${at}: a custom policy sends exactly one command, this one sends ${policy.emits.length}`,
            );
        }
    }
    return { errors, warnings: [] };
};

const placement = (kind: string, at: string, annotations: Record<string, string>): string[] => {
    const errors: string[] = [];
    const name = annotations[ANNOTATION.custom];
    const codes = annotations[ANNOTATION.customErrors];
    if (name !== undefined && kind !== 'command' && kind !== 'policy') {
        errors.push(`1005-E1: ${at}: custom sits on a ${kind}; only a command or a policy has a stub`);
    } else if (name !== undefined && !NAME.test(name)) {
        errors.push(`1005-E1: ${at}: the stub name "${name}" is not lower case letters, digits and hyphens`);
    }
    if (codes === undefined) return errors;
    if (kind !== 'command' || name === undefined) {
        errors.push(`1005-E4: ${at}: custom-errors needs custom on a command`);
    }
    for (const code of codesOf(codes)) {
        if (!CODE.test(code)) {
            errors.push(`1005-E4: ${at}: "${code}" is not upper case letters, digits and underscores`);
        } else if (FAMILY_CODES.has(code)) {
            errors.push(`1005-E4: ${at}: "${code}" is a code of the family's error tables`);
        }
    }
    return errors;
};

export const customStubsLint: V06Lint = { findings, placement };
