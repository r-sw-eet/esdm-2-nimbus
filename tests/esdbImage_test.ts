import { assert, assertEquals } from '@std/assert';
import { parse as parseYaml } from '@std/yaml';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';

const MINIMUM = [1, 3, 0];
const REPOSITORY = 'thenativeweb/eventsourcingdb';

// Catches a compose that keeps 1.2.x (about 11 fsync per write request) or floats on `latest`.
Deno.test('emitted compose pins EventSourcingDB 1.3.0 or newer', async () => {
    const model = createModel(await loadDirectory(new URL('../examples/todo/model', import.meta.url).pathname));
    const compose = new NimbusEventSourcingDbAdapter().generate(model, { appName: 'todo' }).files().get(
        'compose.yaml',
    )!;
    const services = (parseYaml(compose) as { services: Record<string, { image?: string }> }).services;
    const images = Object.values(services).map((s) => s.image ?? '').filter((i) => i.startsWith(`${REPOSITORY}:`));
    assertEquals(images.length, 1, `expected exactly one ${REPOSITORY} image, got ${images.join(', ')}`);

    const tag = images[0].slice(REPOSITORY.length + 1);
    const match = tag.match(/^(\d+)\.(\d+)\.(\d+)$/);
    assert(match, `the image tag must be a pinned x.y.z version, got "${tag}"`);
    const version = match.slice(1).map(Number);
    const tooOld = version[0] !== MINIMUM[0]
        ? version[0] < MINIMUM[0]
        : version[1] !== MINIMUM[1]
        ? version[1] < MINIMUM[1]
        : version[2] < MINIMUM[2];
    assert(!tooOld, `${REPOSITORY}:${tag} is older than ${MINIMUM.join('.')}`);
});
