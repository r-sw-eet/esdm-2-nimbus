import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { parse as parseYaml } from '@std/yaml';
import { NimbusEventSourcingDbAdapter } from '../src/adapter/nimbus/nimbusAdapter.ts';
import { NimbusPostgresAdapter } from '../src/adapter/nimbus/nimbusPostgresAdapter.ts';
import { loadDirectory } from '../src/model/documentLoader.ts';
import { createModel } from '../src/model/modelFactory.ts';

type Service = {
    image?: string;
    build?: unknown;
    restart?: string;
    environment?: Record<string, string>;
    healthcheck?: { test?: string[] };
    depends_on?: string[] | Record<string, { condition?: string }>;
};

// Catches a plain depends_on list: the api booted while a store still refused connections.
for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
    for (const app of ['todo', 'external-systems']) {
        Deno.test(`${adapter.constructor.name} ${app}: every app service waits for healthy stores`, async () => {
            const model = createModel(
                await loadDirectory(new URL(`../examples/${app}/model`, import.meta.url).pathname),
            );
            const compose = adapter.generate(model, { appName: app }).files().get('compose.yaml')!;
            const services = (parseYaml(compose) as { services: Record<string, Service> }).services;
            const stores = Object.keys(services).filter((name) => services[name].image && !services[name].build);
            assert(stores.length > 0);
            for (const store of stores) {
                assert(services[store].healthcheck?.test?.length, `${store} has no healthcheck`);
            }
            for (const [name, service] of Object.entries(services)) {
                if (!service.build) continue;
                const depends = service.depends_on;
                assert(depends && !Array.isArray(depends), `${name}: depends_on carries no conditions`);
                // A one-shot job (migrate) waits for the stores its environment reaches; a running role for all.
                const urls = Object.values(service.environment ?? {}).join(' ');
                const reached = service.restart === 'no'
                    ? stores.filter((store) => new RegExp(`[/@]${store}:`).test(urls))
                    : stores;
                assert(reached.length > 0, `${name} reaches no store`);
                for (const store of reached) {
                    assertEquals(depends[store]?.condition, 'service_healthy', `${name} does not wait for ${store}`);
                }
            }
        });
    }
}

type LimitedService = Service & { cpus?: string; mem_limit?: string };

// Every app container runs with the same CPU and memory limit (owner rule 12:37), and the HTTP
// worker count follows APP_CPUS, the container's own limit, not the host core count.
for (const adapter of [new NimbusEventSourcingDbAdapter(), new NimbusPostgresAdapter()]) {
    for (const app of ['todo', 'external-systems']) {
        Deno.test(`${adapter.constructor.name} ${app}: every app container carries the same cpus and memory limit`, async () => {
            const model = createModel(
                await loadDirectory(new URL(`../examples/${app}/model`, import.meta.url).pathname),
            );
            const files = adapter.generate(model, { appName: app }).files();
            const services = (parseYaml(files.get('compose.yaml')!) as {
                services: Record<string, LimitedService>;
            }).services;
            for (const [name, service] of Object.entries(services)) {
                if (!service.build) continue;
                assertEquals(service.cpus, '2', `${name}: cpus must be 2`);
                assertEquals(service.mem_limit, '1g', `${name}: mem_limit must be 1g`);
            }
            assertStringIncludes(files.get('src/workers.ts')!, 'APP_CPUS');
        });
    }
}
