import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {
    cleanFileName,
    formatBytes,
    getDiskSpaceInfo,
    getSwapMemoryInfo,
    parseContentDisposition
} from '../lib/utils.js';
import { checkDownloadDiskCapacity } from '../lib/downloader.js';
import { TEST_FIXTURE_TMPDIR } from './helpers/temp.js';

test('filename cleanup removes path separators and unsafe control characters', () => {
    assert.equal(cleanFileName('../some\\movie.mp4'), '.._some_movie.mp4');
    assert.equal(cleanFileName(''), 'downloaded_file');
});

test('content-disposition supports UTF-8 filename* values', () => {
    assert.equal(
        parseContentDisposition("attachment; filename*=UTF-8''The%20Movie%20%282025%29.mp4"),
        'The Movie (2025).mp4'
    );
});

test('formatBytes returns readable byte values', () => {
    assert.equal(formatBytes(0), '0 Bytes');
    assert.equal(formatBytes(1024), '1 KB');
});

test('disk and swap information are returned separately from RAM', async () => {
    const tempDir = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-space-test-${process.pid}`);
    await fs.promises.mkdir(tempDir, { recursive: true });
    try {
        const disk = await getDiskSpaceInfo(tempDir);
        const swap = getSwapMemoryInfo();
        assert.ok(disk.freeBytes > 0);
        assert.ok(disk.totalBytes >= disk.freeBytes);
        assert.ok(disk.reserveBytes >= 64 * 1024 * 1024);
        assert.ok(swap.totalBytes >= 0);
        assert.ok(swap.freeBytes >= 0);
        assert.ok(swap.usedBytes >= 0);
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
});

test('disk preflight rejects a file larger than available disk capacity', async () => {
    const check = await checkDownloadDiskCapacity(Number.MAX_SAFE_INTEGER);
    assert.equal(check.sufficient, false);
    assert.ok(check.requiredBytes > check.freeBytes || !check.sameFilesystem);
});
