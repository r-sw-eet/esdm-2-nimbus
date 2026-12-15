// R17-1: the lints of the 0.6 drafts. Each lane fills its own module under v06/; this file only calls them in part
// order, so a lane never edits a shared file for a lint.

import type { RawDocument } from '../model/documentLoader.ts';
import type { Findings, Model } from '../model/types.ts';
import { customStubsLint } from './v06/customStubs.ts';
import { exportPdfLint } from './v06/exportPdf.ts';
import { exportsLint } from './v06/exports.ts';
import { hostAuthLint } from './v06/hostAuth.ts';
import { importsLint } from './v06/imports.ts';
import { mailTemplateLint } from './v06/mailTemplate.ts';
import { mcpLint } from './v06/mcp.ts';
import { notificationsLint } from './v06/notifications.ts';
import { notifyChannelsLint } from './v06/notifyChannels.ts';
import { personalExportLint } from './v06/personalExport.ts';
import { scheduleLint } from './v06/schedule.ts';
import { streamLint } from './v06/stream.ts';
import { telemetryLint } from './v06/telemetry.ts';
import { versionsLint } from './v06/versions.ts';
import { webhooksLint } from './v06/webhooks.ts';

/** The lints of one part of 0.6. Both answer nothing for a model that does not use the part (R17-3). */
export interface V06Lint {
    /** Findings over the resolved model, each beginning with its code of v06Codes.ts, such as `0013-E1: `. */
    findings(model: Model): Findings;
    /** Errors only the raw document shows; called by the model factory for every document. */
    placement(kind: string, at: string, annotations: Record<string, string>, document: RawDocument): string[];
}

/** The lint modules in the order of the parts. */
export const V06_LINTS: readonly V06Lint[] = [
    scheduleLint,
    mailTemplateLint,
    notificationsLint,
    notifyChannelsLint,
    webhooksLint,
    streamLint,
    telemetryLint,
    versionsLint,
    exportsLint,
    exportPdfLint,
    personalExportLint,
    importsLint,
    hostAuthLint,
    customStubsLint,
    mcpLint,
];

/** R17-1: every finding of the 0.6 lints. */
export const v06Findings = (model: Model): Findings => {
    const all = V06_LINTS.map((lint) => lint.findings(model));
    return { errors: all.flatMap((f) => f.errors), warnings: all.flatMap((f) => f.warnings) };
};
