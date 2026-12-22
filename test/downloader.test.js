import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { downloadQueue, processQueue, TEMP_DIR } from '../lib/downloader.js';

test('download queue streams a file to disk and passes a file path to WhatsApp', async () => {
    assert.equal(downloadQueue.length, 0, 'queue should start empty');

    const sourcePath = path.join(os.tmpdir(), `wa-bot-source-${process.pid}.bin`);
    const sourceSize = 12 * 1024 * 1024;
    const source = createWriteStream(sourcePath);
    for (let i = 0; i < 12; i++) {
        if (!source.write(Buffer.alloc(1024 * 1024, i))) {
            await new Promise((resolve) => source.once('drain', resolve));
        }
    }
    source.end();
    await new Promise((resolve, reject) => {
        source.once('finish', resolve);
        source.once('error', reject);
    });

    const server = http.createServer((request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="large-test.bin"'
        });
        const input = createReadStream(sourcePath);
        input.on('error', (error) => response.destroy(error));
        input.pipe(response);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const sentFileSizes = [];
    const fakeSocket = {
        async sendMessage(jid, content) {
            if (content?.document?.url) {
                const stats = await fs.promises.stat(content.document.url);
                sentFileSizes.push(stats.size);
                assert.equal(path.dirname(content.document.url), TEMP_DIR);
                assert.equal(stats.size, sourceSize);
            }
        }
    };

    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/large-test.bin`,
            from: 'test@s.whatsapp.net',
            msg: { key: { id: 'test-message' } },
            fileName: 'large-test.bin',
            fileSize: '12 MB',
            sizeInBytes: sourceSize,
            status: 'pending'
        });

        await processQueue(fakeSocket);
        assert.deepEqual(sentFileSizes, [sourceSize]);
        assert.equal(downloadQueue.length, 0);
        assert.deepEqual(await fs.promises.readdir(TEMP_DIR), []);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('season episode media can be routed to a destination JID with an identifying caption', async () => {
    const sourcePath = path.join(os.tmpdir(), `wa-bot-route-source-${process.pid}.bin`);
    const sourceSize = 256 * 1024;
    await fs.promises.writeFile(sourcePath, Buffer.alloc(sourceSize, 7));

    const server = http.createServer((request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="episode.bin"'
        });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const sent = [];
    const fakeSocket = {
        async sendMessage(jid, content, options) {
            sent.push({ jid, content, options });
            if (content?.document?.url) {
                const stats = await fs.promises.stat(content.document.url);
                assert.equal(stats.size, sourceSize);
            }
        }
    };

    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/S01E01`,
            from: 'owner@s.whatsapp.net',
            deliveryJid: '94771234567@s.whatsapp.net',
            msg: { key: { id: 'season-route-test' } },
            fileName: 'S01E01 - The Show.mkv',
            preserveFileName: true,
            caption: '📺 The Show — ✅ Complete Season 1 — S01E01 (1/1)',
            batch: {
                title: 'The Show',
                season: 1,
                quality: '720p',
                totalEpisodes: 1,
                queuedCount: 1,
                succeeded: 0,
                failed: 0,
                remaining: 1,
                from: 'owner@s.whatsapp.net',
                msg: { key: { id: 'season-route-test' } },
                deliveryJid: '94771234567@s.whatsapp.net',
                cancelled: false,
                reported: false
            },
            fileSize: '256 KB',
            sizeInBytes: sourceSize,
            status: 'pending'
        });

        await processQueue(fakeSocket);
        const media = sent.find((entry) => entry.content?.document?.url);
        assert.ok(media);
        assert.equal(media.jid, '94771234567@s.whatsapp.net');
        assert.match(media.content.caption, /Complete Season 1/);
        assert.equal(media.options, undefined, 'a message from the source chat must not be quoted in the destination chat');
        assert.ok(sent.some((entry) => entry.jid === 'owner@s.whatsapp.net' && /Complete Season delivered|Season delivery finished/.test(entry.content?.text || '')));
        assert.equal(downloadQueue.length, 0);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});
