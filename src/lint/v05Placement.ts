// The 0.5 lints only the raw document shows (R16-4): a rate annotation off a door and the domain (1002-E4), an audit
// rule without its actor list (0003-E12). The model factory calls it for every document.

import { ANNOTATION } from '../model/marks.ts';

const RATE_NAMES = [ANNOTATION.rateLimit, ANNOTATION.rateBurst, ANNOTATION.rateKey];
const DOOR_KINDS = ['command', 'query'];

export const placementFindings05 = (kind: string, at: string, annotations: Record<string, string>): string[] => {
    const errors: string[] = [];
    for (const name of RATE_NAMES.filter((n) => annotations[n] !== undefined)) {
        if (!DOOR_KINDS.includes(kind) && kind !== 'domain') {
            errors.push(`1002-E4: ${at}: ${name} sits on a ${kind}, which is no door and not the domain`);
        }
    }
    if (kind === 'aggregate' && annotations[ANNOTATION.audit] === undefined) {
        for (const name of [ANNOTATION.auditAccess, ANNOTATION.auditPersonal]) {
            if (annotations[name] !== undefined) errors.push(`0003-E12: ${at}: ${name} without audit`);
        }
    }
    if (
        kind === 'domain' && annotations[ANNOTATION.auditCallers] === undefined &&
        annotations[ANNOTATION.auditCallersAccess] !== undefined
    ) {
        errors.push(`0003-E12: ${at}: ${ANNOTATION.auditCallersAccess} without audit-callers`);
    }
    return errors;
};
