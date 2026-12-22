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

test('season episode sends media only to destination JID and reports completion to requester', async () => {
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
            fileName: 'The Show 720p.mp4',
            preserveFileName: false,
            seasonNumber: 1,
            episodeNumber: 1,
            resolveUrl: async () => `http://127.0.0.1:${address.port}/S01E01`,
            batch: {
                title: 'The Show',
                season: 1,
                quality: '720p',
                totalEpisodes: 1,
                queuedCount: 1,
                succeeded: 0,
                failed: 0,
                remaining: 1,
                resolveFailedEpisodeNumbers: [],
                deliveryFailedEpisodeNumbers: [],
                unavailableEpisodes: [],
                pageFailedEpisodes: [],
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
        assert.equal(media.content.caption, undefined, 'season media must be sent without a caption');
        assert.match(media.content.fileName, /^S01E01 - /);
        assert.equal(media.options, undefined, 'a message from the source chat must not be quoted in the destination chat');
        assert.equal(sent.filter((entry) => entry.jid === '94771234567@s.whatsapp.net').length, 1, 'destination gets media only, no status text');
        assert.ok(sent.some((entry) => entry.jid === 'owner@s.whatsapp.net' && /Complete Season 1 delivered/.test(entry.content?.text || '')));
        assert.equal(downloadQueue.length, 0);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});


test('a season download re-resolves a temporary failed final URL and retries the HTTP download', async () => {
    const sourcePath = path.join(os.tmpdir(), `wa-bot-retry-source-${process.pid}.bin`);
    const sourceSize = 64 * 1024;
    await fs.promises.writeFile(sourcePath, Buffer.alloc(sourceSize, 9));
    let httpRequests = 0;
    let resolveCalls = 0;
    const server = http.createServer((request, response) => {
        httpRequests += 1;
        if (httpRequests === 1) {
            response.writeHead(503, { 'Content-Type': 'text/plain' });
            response.end('temporarily unavailable');
            return;
        }
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="avatar-episode.mp4"'
        });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const sent = [];
    const fakeSocket = {
        async sendMessage(jid, content) {
            sent.push({ jid, content });
        }
    };

    try {
        downloadQueue.push({
            url: 'https://cinesubz.net/intermediate-download-page/',
            resolveUrl: async () => {
                resolveCalls += 1;
                return `http://127.0.0.1:${address.port}/signed-file`;
            },
            from: 'owner@s.whatsapp.net',
            msg: { key: { id: 'retry-test' } },
            deliveryJid: '94771234567@s.whatsapp.net',
            fileName: 'Avatar 720p.mp4',
            preserveFileName: false,
            seasonNumber: 2,
            episodeNumber: 1,
            batch: {
                title: 'Avatar', season: 2, quality: '720p', totalEpisodes: 1,
                queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
                resolveFailedEpisodeNumbers: [], deliveryFailedEpisodeNumbers: [],
                unavailableEpisodes: [], pageFailedEpisodes: [],
                from: 'owner@s.whatsapp.net', msg: { key: { id: 'retry-test' } },
                deliveryJid: '94771234567@s.whatsapp.net', cancelled: false, reported: false
            },
            sizeInBytes: 0,
            status: 'pending'
        });

        await processQueue(fakeSocket);
        const media = sent.find((entry) => entry.content?.document?.url);
        assert.ok(media);
        assert.equal(media.jid, '94771234567@s.whatsapp.net');
        assert.equal(resolveCalls, 2, 'retry should request a fresh short-lived signed URL');
        assert.equal(httpRequests, 2);
        assert.match(media.content.fileName, /^S02E01 - /);
        assert.equal(media.content.caption, undefined);
        assert.ok(sent.some((entry) => entry.jid === 'owner@s.whatsapp.net' && /Complete Season 2 delivered/.test(entry.content?.text || '')));
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('failed season link resolution is reported only to requester, never to destination JID', async () => {
    const sent = [];
    const fakeSocket = {
        async sendMessage(jid, content) { sent.push({ jid, content }); }
    };
    const batch = {
        title: 'Avatar', season: 2, quality: '480p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], deliveryFailedEpisodeNumbers: [],
        unavailableEpisodes: [], pageFailedEpisodes: [],
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'resolve-fail-test' } },
        deliveryJid: '250298413097117@lid', cancelled: false, reported: false
    };
    downloadQueue.push({
        url: 'https://cinesubz.net/intermediate-download-page/',
        resolveUrl: async () => { throw new Error('simulated final URL timeout'); },
        from: batch.from, deliveryJid: batch.deliveryJid, msg: batch.msg,
        fileName: 'Avatar.mp4', seasonNumber: 2, episodeNumber: 5,
        batch, sizeInBytes: 0, status: 'pending'
    });

    await processQueue(fakeSocket);
    assert.equal(sent.some((entry) => entry.jid === '250298413097117@lid'), false);
    const summary = sent.find((entry) => entry.jid === 'owner@s.whatsapp.net' && entry.content?.text);
    assert.ok(summary);
    assert.match(summary.content.text, /E05/);
    assert.match(summary.content.text, /delivery finished/);
});
