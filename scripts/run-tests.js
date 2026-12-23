import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const testDir = path.join(projectRoot, 'test');

// Only execute the project's actual test files. Do not let Node's automatic
// discovery walk runtime folders such as temp/, Chrome profiles or PM2 data.
const testFiles = fs.readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.test\.(?:js|mjs|cjs)$/i.test(entry.name))
    .map((entry) => path.join(testDir, entry.name))
    .sort();

if (testFiles.length === 0) {
    console.error(`[Tests] No *.test.js files found in ${testDir}`);
    process.exit(1);
}

// Test modules import lib/temp.js and perform cleanup tests. Give them a
// private temporary root so `npm test` can never touch a running PM2 bot's
// instance-pm2-* folders, even when pm_id is present in the shell environment.
const isolatedTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oska-whatsapp-bot-tests-'));
const testFixtureTempDir = path.join(isolatedTempRoot, 'fixtures');
const isolatedHomeDir = path.join(isolatedTempRoot, 'home');
fs.mkdirSync(testFixtureTempDir, { recursive: true });
fs.mkdirSync(path.join(isolatedHomeDir, 'Downloads'), { recursive: true });
const childEnv = {
    ...process.env,
    TEMP_DIR: isolatedTempRoot,
    TEST_FIXTURE_TMPDIR: testFixtureTempDir,
    HOME: isolatedHomeDir,
    USERPROFILE: isolatedHomeDir
};
delete childEnv.pm_id;

let exitCode = 1;
try {
    console.log(`[Tests] Running ${testFiles.length} test file(s) from test/`);
    console.log('[Tests] Bot temp, home/Downloads and reusable test fixtures are isolated; all are removed afterward.');

    const result = spawnSync(process.execPath, ['--test', ...testFiles], {
        cwd: projectRoot,
        env: childEnv,
        stdio: 'inherit'
    });

    if (result.error) {
        console.error('[Tests] Could not start Node test runner:', result.error.message);
        exitCode = 1;
    } else {
        exitCode = Number.isInteger(result.status) ? result.status : 1;
    }
} finally {
    try {
        fs.rmSync(isolatedTempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
        console.warn(`[Tests] Could not remove isolated test temp folder: ${error.message}`);
    }
}

process.exitCode = exitCode;
