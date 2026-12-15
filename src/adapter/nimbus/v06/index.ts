// The parts of 0.6 in hook order, after the parts of 0.5 (decision: Part05 objects with `release: '0.6'`).

import type { Part05 } from '../parts.ts';
import { schedulePart } from './schedule.ts';
import { mailTemplatePart } from './mailTemplate.ts';
import { notificationsPart } from './notifications.ts';
import { notifyChannelsPart } from './notifyChannels.ts';
import { webhooksPart } from './webhooks.ts';
import { streamPart } from './stream.ts';
import { telemetryPart } from './telemetry.ts';
import { versionsPart } from './versions.ts';
import { exportsPart } from './exports.ts';
import { exportPdfPart } from './exportPdf.ts';
import { personalExportPart } from './personalExport.ts';
import { importsPart } from './imports.ts';
import { hostAuthPart } from './hostAuth.ts';
import { customStubsPart } from './customStubs.ts';
import { mcpPart } from './mcp.ts';

export const PARTS_06: readonly Part05[] = [
    schedulePart,
    mailTemplatePart,
    notificationsPart,
    notifyChannelsPart,
    webhooksPart,
    streamPart,
    telemetryPart,
    versionsPart,
    exportsPart,
    exportPdfPart,
    personalExportPart,
    importsPart,
    hostAuthPart,
    customStubsPart,
    mcpPart,
];
