// The key ring and forget after a restore (R16-20 to R16-27). The ring, the key ids, the boot check and the forget
// replay live behind the @v05 marks of the store modules (secrets.ts, personalStore.ts, pgDb.ts, the classed
// stores), so they come with the store whatever part switched the hooks on; this part adds the verbs and settings.

import type { Model } from '../../../model/types.ts';
import type { EnvEntry, OpsVerb, Part05 } from '../parts.ts';
import { needsPersonalStore, needsSecretsKey } from '../storeEmitter.ts';

const VERBS = "import { opsForgottenExport, opsForgottenImport, opsRekey } from './eventstore/opsKeyRing.ts';";

const README = `## Key ring and forget list

- \`SECRETS_KEY\` writes every new \`encrypt\` secret and lookup hash; \`SECRETS_KEYS_OLD\` (a comma list) only reads. Each
  key is 32 bytes, as 64 hex digits or as base64. Every row carries the key id of the key that wrote it; boot refuses a
  key id no key of the ring has (exit 78).
- To change the key: put the old one into \`SECRETS_KEYS_OLD\`, the new one into \`SECRETS_KEY\`, restart, then run
  \`ops rekey\` until it exits 0. \`ops rekey --check\` counts what is left per key id. After that the old key may leave
  the ring; keep it as long as a backup needs it.
- A restore must not bring a forgotten person back: boot erases every subject the event store's forget events name.
  Export the forget list with every backup (\`ops forgotten-export <file>\`) and import the newest one after a restore,
  before the first boot (\`ops forgotten-import <file>\`).`;

export const keyRingPart: Part05 = {
    moduleNames: ['keyRing'],
    used: (model: Model) => needsPersonalStore(model),
    runtime: () => [['opsKeyRing.ts', 'src/eventstore/opsKeyRing.ts']],
    opsVerbs: (): OpsVerb[] => [
        { name: 'rekey', usage: 'rekey [--check]', imports: [VERBS], run: 'opsRekey' },
        { name: 'forgotten-export', usage: 'forgotten-export <file>', imports: [VERBS], run: 'opsForgottenExport' },
        { name: 'forgotten-import', usage: 'forgotten-import <file>', imports: [VERBS], run: 'opsForgottenImport' },
    ],
    envNames: (model: Model): EnvEntry[] =>
        needsSecretsKey(model)
            ? [{
                name: 'SECRETS_KEYS_OLD',
                value: '',
                comment: 'earlier SECRETS_KEY values, comma separated; they only read',
            }]
            : [],
    composeEnv: (model: Model) => needsSecretsKey(model) ? ['SECRETS_KEYS_OLD'] : [],
    readme: () => README,
};
