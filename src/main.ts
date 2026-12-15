import denoJson from '../deno.json' with { type: 'json' };
import { AdapterRegistry } from './adapter/registry.ts';
import { runCustom } from './cli/custom.ts';
import { runGenerate } from './cli/generate.ts';

const usage = `esdm-2-nimbus ${denoJson.version}: generates Nimbus apps from ESDM models

Usage:
  deno task gen <app-dir> [--target <name>] [--model <dir>] [--out <dir>] [--skip-lint] [--strict] [--check]
  deno task custom status <app-dir> [<name>] [--target <name>] [--model <dir>] [--out <dir>]
  deno task custom adopt <app-dir> <name> [--target <name>] [--model <dir>] [--out <dir>]
  deno task targets [--json]

Authoring from BPMN (proposal 2001) is bpmn-2-esdm, a separate tool: it writes the
ESDM this generator then reads. https://github.com/r-sw-eet/bpmn-2-esdm
`;

const [command, ...rest] = Deno.args;

switch (command) {
    case 'generate': {
        Deno.exit(await runGenerate(rest));
        break;
    }
    case 'custom': {
        Deno.exit(await runCustom(rest));
        break;
    }
    case 'targets': {
        const adapters = AdapterRegistry.withDefaults().all();
        if (rest.includes('--json')) {
            const data = adapters.map((a) => ({ name: a.name(), description: a.description(), slug: a.slug() }));
            console.log(JSON.stringify(data));
            break;
        }
        for (const adapter of adapters) {
            console.log(`${adapter.name()}\n    ${adapter.description()}`);
        }
        break;
    }
    default: {
        console.log(usage);
        Deno.exit(command === undefined || command === 'help' ? 0 : 1);
    }
}
