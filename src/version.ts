import denoJson from '../deno.json' with { type: 'json' };

/** The generator's own version, read from deno.json so it is written in one place. */
export const GENERATOR_VERSION: string = denoJson.version;

/** The family blueprint version this generator implements (esdm-extensions/blueprint). */
export const BLUEPRINT_VERSION = '0.3.0';
