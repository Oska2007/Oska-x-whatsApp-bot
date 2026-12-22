import fs from 'node:fs';
import path from 'node:path';

// Define isolated temporary paths before Baileys is imported by index.js.
// Baileys uses the OS temp directory for encrypted media upload artifacts.
const TEMP_BASE_DIR = path.resolve(process.env.TEMP_DIR || './temp');
const INSTANCE_ID = String(
    process.env.pm_id !== undefined
        ? `pm2-${process.env.pm_id}`
        : `pid-${process.pid}`
).replace(/[^a-zA-Z0-9_-]/g, '_');

export const INSTANCE_TEMP_ROOT = path.join(TEMP_BASE_DIR, `instance-${INSTANCE_ID}`);
export const TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'downloads');
export const BAILEYS_TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'baileys-tmp');
export const CINESUBZ_TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'cinesubz-browser');

// Set these before any outbound media send. Node's os.tmpdir() and libraries
// that honour TMPDIR/TMP/TEMP will now use this bot-instance-only directory.
process.env.TMPDIR = BAILEYS_TEMP_DIR;
process.env.TMP = BAILEYS_TEMP_DIR;
process.env.TEMP = BAILEYS_TEMP_DIR;

for (const directory of [TEMP_DIR, BAILEYS_TEMP_DIR, CINESUBZ_TEMP_DIR]) {
    fs.mkdirSync(directory, { recursive: true });
}
