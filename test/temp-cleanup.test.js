import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupStaleInstanceDirectories, clearDirectoryContents } from '../lib/temp.js';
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
