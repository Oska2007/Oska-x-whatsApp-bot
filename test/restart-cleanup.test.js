import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    TEMP_DIR,
    BAILEYS_TEMP_DIR,
    downloadQueue,
    stopAllDownloadJobs
} from '../lib/downloader.js';
import { CINESUBZ_TEMP_DIR } from '../lib/tempPaths.js';

test('clean restart drops the queue and clears this PM2 instance temp files', async () => {
    const downloadArtifact = path.join(TEMP_DIR, 'restart-test.download');
    const uploadArtifact = path.join(BAILEYS_TEMP_DIR, 'restart-test.tmp');
    const browserArtifact = path.join(CINESUBZ_TEMP_DIR, 'chrome-test', 'cache.tmp');

    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    await fs.promises.mkdir(BAILEYS_TEMP_DIR, { recursive: true });
    await fs.promises.mkdir(path.dirname(browserArtifact), { recursive: true });
    await fs.promises.writeFile(downloadArtifact, 'download');
    await fs.promises.writeFile(uploadArtifact, 'upload');
    await fs.promises.writeFile(browserArtifact, 'browser');

    downloadQueue.push({ fileName: 'queued-one.mp4' }, { fileName: 'queued-two.mp4' });
    const result = await stopAllDownloadJobs({ timeoutMs: 100 });

    assert.equal(result.cancelledJobs, 2);
    assert.equal(result.timedOut, false);
    assert.equal(downloadQueue.length, 0);
    await assert.rejects(fs.promises.access(downloadArtifact));
    await assert.rejects(fs.promises.access(uploadArtifact));
    await assert.rejects(fs.promises.access(browserArtifact));
    assert.deepEqual(await fs.promises.readdir(TEMP_DIR), []);
    assert.deepEqual(await fs.promises.readdir(BAILEYS_TEMP_DIR), []);
    assert.deepEqual(await fs.promises.readdir(CINESUBZ_TEMP_DIR), []);
});
