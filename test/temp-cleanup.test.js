import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearDirectoryContents } from '../lib/tempCleanup.js';

test('owned temporary directory cleanup recursively removes files and reports freed bytes', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-bot-cleanup-test-'));
    const nested = path.join(root, 'nested', 'more');
    await fs.promises.mkdir(nested, { recursive: true });
    await fs.promises.writeFile(path.join(root, 'upload.tmp'), Buffer.alloc(2048));
    await fs.promises.writeFile(path.join(nested, 'encrypted.bin'), Buffer.alloc(4096));

    try {
        const result = await clearDirectoryContents(root);
        assert.equal(result.filesRemoved, 2);
        assert.equal(result.bytesFreed, 6144);
        assert.equal(result.remaining, 0);
        assert.deepEqual(result.errors, []);
        assert.deepEqual(await fs.promises.readdir(root), []);
    } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
    }
});
