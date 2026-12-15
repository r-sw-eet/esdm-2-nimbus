// Reactions (policies and process managers) name each command they send: the write side finds a command
// it already applied by that id, and an identity minted for the command follows from it.

import { createHash } from 'node:crypto';
// @v06 {
import { type Command, getRouter } from '@nimbus-cqrs/core';
import { span } from './telemetry.ts';
// @v06 }

// The RFC 4122 namespace for URLs, as bytes.
const NAMESPACE = Uint8Array.from('6ba7b8119dad11d180b400c04fd430c8'.match(/../g)!, (pair) => parseInt(pair, 16));

/** A command a reaction sent: it carries the reaction's id beside the fields every command has. */
export type Caused<C> = C & { causationid: string };

/** One command of a reaction: who reacted, to which event, and which of its commands this is. */
export const causationId = (reactor: string, eventId: string, index: number): string =>
    `${reactor}:${eventId}:${index}`;

/** A UUIDv5 of the reaction id: sending the command again mints the same identity. */
export const mintedId = (reaction: string): string => {
    const bytes = new Uint8Array(createHash('sha1').update(NAMESPACE).update(reaction).digest()).subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    return uuidText(bytes);
};

const uuidText = (bytes: Uint8Array): string => {
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
};

/** A new identity nothing caused: a UUIDv7 (RFC 9562), so ids minted later sort later. */
export const newId = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    let millis = Date.now();
    for (let i = 5; i >= 0; i--) {
        bytes[i] = millis % 256;
        millis = Math.floor(millis / 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    return uuidText(bytes);
};
// @v06 {

/**
 * R17-80: a reaction routes its command inside a span of the `subscription.handle` span of the event it handles, so
 * the command's `router.route` span and the events it appends carry that trace on.
 */
export const routeCaused = (reactor: string, command: Command & { causationid: string }): Promise<unknown> =>
    span(
        'reaction.send',
        'internal',
        { 'esdm.reaction': reactor, 'esdm.command.type': command.type, 'esdm.causation': command.causationid },
        () => getRouter('commandRouter').route(command),
    );
// @v06 }
