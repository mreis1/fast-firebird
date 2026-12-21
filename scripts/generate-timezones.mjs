#!/usr/bin/env node
/**
 * Generates packages/core/src/types/timezones.ts — Firebird's named time zone
 * table (zone id = 65535 - index) — from the Firebird source clone in
 * references/firebird (src/common/TimeZones.h). Run it when the engine adds
 * zones; the order is fixed upstream (new zones are appended).
 *
 * Usage: node scripts/generate-timezones.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'references/firebird/src/common/TimeZones.h'), 'utf8');
const outFile = join(root, 'packages/core/src/types/timezones.ts');

const version = /BUILTIN_TIME_ZONE_VERSION\s*=\s*"([^"]+)"/.exec(src)?.[1];
const list = /BUILTIN_TIME_ZONE_LIST\[\]\s*=\s*\{([\s\S]*?)\};/.exec(src)?.[1];
if (!version || !list) throw new Error('TimeZones.h: unexpected format');
const names = [...list.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]);
if (names[0] !== 'GMT') throw new Error(`TimeZones.h: expected GMT first, got ${names[0]}`);

const out = `// Generated from Firebird's src/common/TimeZones.h (tzdata ${version}).
// Index i corresponds to time zone id (65535 - i) — the order is FIXED by
// the Firebird project (new zones are appended, existing ids never move).
// Regenerate with \`node scripts/generate-timezones.mjs\` if the engine adds zones.

/* eslint-disable */
export const TZ_NAMES: readonly string[] = [
${names.map((n) => `  '${n}',`).join('\n')}
];

/** Highest named-zone id (= 'GMT'). Ids descend from here through TZ_NAMES. */
export const TZ_MAX_ID = 65535;
`;
writeFileSync(outFile, out);
console.log(`timezones.ts: ${names.length} zones, tzdata ${version}`);
