// The lints of Host platforms (0011 amendment, R17-157): 0011-E3 to E7 and W1 over `hosts` of auth.yaml; the codes
// and their owner are in ../v06Codes.ts.

import { readFeel } from '../../feel/feel.ts';
import type { Findings, Model } from '../../model/types.ts';
import type { V06Lint } from '../v06Rules.ts';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const filled = (v: unknown): boolean => typeof v === 'string' ? v.trim() !== '' : v !== undefined && v !== null;
const plain = (v: unknown): string => String(v ?? '').replace(/\/+$/, '');

/** The outbound call `<system>/<call>` exists in the 0010 wiring. */
const callExists = (model: Model, system: string, call: string): boolean =>
    Object.hasOwn(rec(model.wiring.outbound.get(system)?.['calls']), call);

const findings = (model: Model): Findings => {
    const out: Findings = { errors: [], warnings: [] };
    const hosts = model.auth.config?.hosts ?? [];
    if (hosts.length === 0) return out;
    const actors = new Set(model.actors.map((actor) => actor.name));
    const seen = new Set<string>();
    const ownIssuer = model.auth.config?.issuer ?? null;
    const withFeed = new Set<string>();
    hosts.forEach((host, index) => {
        const name = String(host['name'] ?? '');
        const at = `host "${name === '' ? `#${index + 1}` : name}"`;
        const error = (code: string, message: string) => out.errors.push(`0011-${code}: ${at}: ${message}`);
        if (!/^[a-z0-9]+$/.test(name)) error('E3', 'the name is not lower-case letters and digits');
        if (seen.has(name)) error('E3', 'two hosts have this name');
        seen.add(name);
        const issuer = String(host['issuer'] ?? '');
        if (ownIssuer !== null && issuer !== '' && plain(issuer) === plain(ownIssuer)) {
            error('E3', 'the issuer is the own issuer');
        }
        const tenants = issuer.split('{tenant}').length - 1;
        if (tenants > 1) error('E4', 'the issuer holds {tenant} more than once');
        if (tenants === 1 && !filled(host['tenant-claim'])) error('E4', 'an issuer with {tenant} needs tenant-claim');
        if (tenants === 1 && !filled(host['discovery'])) error('E4', 'an issuer with {tenant} needs discovery');
        if (!filled(host['audience'])) error('E5', 'it has no audience');
        if (!filled(rec(host['claims'])['subject'])) error('E5', 'it has no claims.subject');
        const own = host['actors'];
        if (own !== undefined && !Array.isArray(own)) error('E5', 'actors is not a list');
        for (const actor of Array.isArray(own) ? own : []) {
            if (!actors.has(String(actor))) error('E5', `actors names "${actor}", which is no actor of the domain`);
        }
        const admin = host['admin'];
        if (typeof admin !== 'string' || admin.trim() === '') {
            error('E6', 'it has no admin rule');
        } else {
            const { errors } = readFeel(admin, { claims: { is: 'object', of: null } }, 'predicate');
            if (errors.length > 0) {
                error('E6', `admin "${admin}" is not one boolean expression over claims: ${errors[0]}`);
            }
        }
        if (host['feed'] !== undefined) {
            const { system, call } = rec(host['feed']);
            if (typeof system !== 'string' || typeof call !== 'string' || !callExists(model, system, call)) {
                error('E7', `feed names no outbound call of 0010 (${String(system)}.${String(call)})`);
            } else {
                withFeed.add(name);
            }
        }
        if (tenants === 1 && host['organisations'] === undefined) {
            out.warnings.push(
                `0011-W1: ${at}: the issuer has {tenant} and no organisations, so any organisation may sign in`,
            );
        }
    });
    if (model.access.roleAdmins.length === 0) {
        out.errors.push(
            '0011-E6: auth.yaml has hosts and the domain has no role-admins: no one can start a tenant link',
        );
    }
    for (const notification of model.v06.notifications) {
        const channel = rec(rec(notification['channels'])['host-feed']);
        if (channel['host'] !== undefined && !withFeed.has(String(channel['host']))) {
            out.errors.push(
                `0011-E7: notification "${notification['name']}": the host-feed channel names host "${
                    channel['host']
                }", which has no feed`,
            );
        }
    }
    return out;
};

export const hostAuthLint: V06Lint = {
    findings,
    placement: () => [],
};
