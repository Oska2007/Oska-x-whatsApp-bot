import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
    cleanupStaleInstanceDirectories,
    cleanupLegacyCineSubzDownloads,
    clearDirectoryContents,
    resetInstanceTempDirectory,
    killChromeProcessesForInstanceRoot,
    INSTANCE_TEMP_ROOT,
    TEMP_DIR,
    BAILEYS_TEMP_DIR,
    CINESUBZ_TEMP_DIR
} from '../lib/temp.js';
import { spawn } from 'node:child_process';
import { TEST_FIXTURE_TMPDIR } from './helpers/temp.js';

async function makeTempRoot() {
    return fs.promises.mkdtemp(path.join(TEST_FIXTURE_TMPDIR, 'oska-temp-cleanup-test-'));
}

test('stale-temp cleanup removes dead process folders but preserves live and active folders', async () => {
    const baseDir = await makeTempRoot();
    const activeRoot = path.join(baseDir, 'instance-current');
    const deadRoot = path.join(baseDir, 'instance-dead');
    const liveRoot = path.join(baseDir, 'instance-live');

    try {
        await fs.promises.mkdir(activeRoot, { recursive: true });
        await fs.promises.mkdir(deadRoot, { recursive: true });
        await fs.promises.mkdir(liveRoot, { recursive: true });
        await fs.promises.writeFile(path.join(deadRoot, '.owner.json'), JSON.stringify({ pid: 2147483647 }));
        await fs.promises.writeFile(path.join(liveRoot, '.owner.json'), JSON.stringify({ pid: process.pid }));
        await fs.promises.writeFile(path.join(activeRoot, 'keep.tmp'), 'active');

        const removed = await cleanupStaleInstanceDirectories({ baseDir, activeRoot });

        assert.deepEqual(removed, [deadRoot]);
        await assert.rejects(fs.promises.access(deadRoot));
        await fs.promises.access(liveRoot);
        await fs.promises.access(path.join(activeRoot, 'keep.tmp'));
    } finally {
        await fs.promises.rm(baseDir, { recursive: true, force: true });
    }
});

test('stale-temp cleanup preserves ownerless PM2 folders whose process cannot be verified', async () => {
    const baseDir = await makeTempRoot();
    const legacyPm2Root = path.join(baseDir, 'instance-pm2-7');
    const deadLegacyPidRoot = path.join(baseDir, 'instance-pid-2147483647');

    try {
        await fs.promises.mkdir(legacyPm2Root, { recursive: true });
        await fs.promises.mkdir(deadLegacyPidRoot, { recursive: true });

        const removed = await cleanupStaleInstanceDirectories({
            baseDir,
            activeRoot: path.join(baseDir, 'instance-not-present')
        });

        assert.deepEqual(removed, [deadLegacyPidRoot]);
        await fs.promises.access(legacyPm2Root);
        await assert.rejects(fs.promises.access(deadLegacyPidRoot));
    } finally {
        await fs.promises.rm(baseDir, { recursive: true, force: true });
    }
});

test('clearDirectoryContents removes nested files while preserving the temp root', async () => {
    const root = await makeTempRoot();
    try {
        await fs.promises.mkdir(path.join(root, 'nested'), { recursive: true });
        await fs.promises.writeFile(path.join(root, 'nested', 'media.tmp'), 'temporary media');
        await clearDirectoryContents(root);
        assert.deepEqual(await fs.promises.readdir(root), []);
    } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
    }
});



test('legacy Downloads cleanup removes only recognizable CineSubz media and Chrome partials', async () => {
    const downloadsDir = await makeTempRoot();
    const cineSubzOld = path.join(downloadsDir, 'CineSubz.com - Old Movie 720p.mp4');
    const cineSubzTagged = path.join(downloadsDir, 'Another Movie [CineSubz.co]-1080p.mkv');
    const chromePartial = path.join(downloadsDir, 'Unconfirmed 581857.crdownload');
    const cinesubzPartial = path.join(downloadsDir, 'Movie [CineSubz.co].mp4.crdownload');
    const personalVideo = path.join(downloadsDir, 'family-video.mp4');
    const unrelatedPartial = path.join(downloadsDir, 'other-download.crdownload');
    const nestedDir = path.join(downloadsDir, 'keep-folder');

    try {
        await fs.promises.mkdir(nestedDir, { recursive: true });
        for (const file of [cineSubzOld, cineSubzTagged, chromePartial, cinesubzPartial, personalVideo, unrelatedPartial]) {
            await fs.promises.writeFile(file, 'fixture');
        }
        await fs.promises.writeFile(path.join(nestedDir, 'CineSubz nested.mp4'), 'keep nested item');

        const openHandle = await fs.promises.open(cineSubzTagged, 'r');
        const firstPass = await cleanupLegacyCineSubzDownloads({ downloadsDir });
        await openHandle.close();
        assert.ok(await fs.promises.stat(cineSubzTagged), 'an open matching download must be preserved');

        const secondPass = await cleanupLegacyCineSubzDownloads({ downloadsDir });
        const removed = [...firstPass, ...secondPass];
        assert.deepEqual(removed.sort(), [cineSubzOld, cineSubzTagged, chromePartial, cinesubzPartial].sort());

        for (const file of [cineSubzOld, cineSubzTagged, chromePartial, cinesubzPartial]) {
            await assert.rejects(fs.promises.access(file));
        }
        await fs.promises.access(personalVideo);
        await fs.promises.access(unrelatedPartial);
        await fs.promises.access(path.join(nestedDir, 'CineSubz nested.mp4'));
    } finally {
        await fs.promises.rm(downloadsDir, { recursive: true, force: true });
    }
});

test('startup temp reset removes old bot temp and legacy CineSubz Downloads while preserving unrelated files', async () => {
    const sessionFixture = path.join(TEST_FIXTURE_TMPDIR, 'session-must-survive');
    const sessionMarker = path.join(sessionFixture, 'creds.json');
    const homeDownloads = path.join(os.homedir(), 'Downloads');
    const oldLegacyDownload = path.join(homeDownloads, 'Old Movie [CineSubz.co]-720p.mp4');
    const unrelatedDownload = path.join(homeDownloads, 'personal-file.mp4');
    try {
        await fs.promises.mkdir(homeDownloads, { recursive: true });
        await fs.promises.writeFile(oldLegacyDownload, 'old CineSubz file');
        await fs.promises.writeFile(unrelatedDownload, 'keep user file');
        await fs.promises.mkdir(path.join(TEMP_DIR, 'old-job'), { recursive: true });
        await fs.promises.mkdir(path.join(BAILEYS_TEMP_DIR, 'old-upload'), { recursive: true });
        await fs.promises.mkdir(path.join(CINESUBZ_TEMP_DIR, 'oska-cinesubz-old', 'Default', 'Cache'), { recursive: true });
        await fs.promises.writeFile(path.join(TEMP_DIR, 'old-job', 'partial.media'), 'partial download');
        await fs.promises.writeFile(path.join(BAILEYS_TEMP_DIR, 'old-upload', 'partial-enc'), 'partial encrypted upload');
        await fs.promises.writeFile(path.join(CINESUBZ_TEMP_DIR, 'oska-cinesubz-old', 'Default', 'Cache', 'cache.bin'), 'chrome cache');
        await fs.promises.mkdir(sessionFixture, { recursive: true });
        await fs.promises.writeFile(sessionMarker, 'registered-session-fixture');

        await resetInstanceTempDirectory();

        assert.deepEqual(await fs.promises.readdir(TEMP_DIR), []);
        assert.deepEqual(await fs.promises.readdir(BAILEYS_TEMP_DIR), []);
        assert.deepEqual(await fs.promises.readdir(CINESUBZ_TEMP_DIR), []);
        await assert.rejects(fs.promises.access(oldLegacyDownload));
        assert.equal(await fs.promises.readFile(unrelatedDownload, 'utf8'), 'keep user file');
        assert.equal(await fs.promises.readFile(sessionMarker, 'utf8'), 'registered-session-fixture');
        assert.ok(await fs.promises.stat(path.join(INSTANCE_TEMP_ROOT, '.owner.json')));
    } finally {
        await fs.promises.rm(sessionFixture, { recursive: true, force: true });
        await fs.promises.rm(homeDownloads, { recursive: true, force: true });
    }
});

test('orphan Chrome process groups inside this bot profile root are terminated on Linux', async (t) => {
    if (process.platform !== 'linux') {
        t.skip('Chrome process-group cleanup uses Linux /proc on the target Ubuntu VPS.');
        return;
    }

    const root = await makeTempRoot();
    const profile = path.join(root, 'chrome-tmp', 'oska-cinesubz-test');
    await fs.promises.mkdir(profile, { recursive: true });

    const child = spawn(process.execPath, [
        '-e',
        'setInterval(() => {}, 1000)',
        'chromium-helper',
        `--user-data-dir=${profile}`
    ], {
        detached: true,
        stdio: 'ignore'
    });

    try {
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        const killed = killChromeProcessesForInstanceRoot(root);
        assert.equal(killed, 1);

        await Promise.race([
            new Promise((resolve) => child.once('exit', resolve)),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Orphan browser process did not exit.')), 2000))
        ]);
    } finally {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        await fs.promises.rm(root, { recursive: true, force: true });
    }
});
