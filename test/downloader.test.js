import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { downloadQueue, processQueue, getQueueSnapshot, TEMP_DIR, BAILEYS_TEMP_DIR } from '../lib/downloader.js';
import { TEST_FIXTURE_TMPDIR } from './helpers/temp.js';

test('download queue streams a file to disk and passes a file path to WhatsApp', async () => {
    assert.equal(downloadQueue.length, 0, 'queue should start empty');

    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-source-${process.pid}.bin`);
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
                assert.ok(path.dirname(content.document.url).startsWith(`${TEMP_DIR}${path.sep}`), 'each job must use a private workspace under this instance temp directory');
                assert.equal(stats.size, sourceSize);
                await fs.promises.writeFile(path.join(BAILEYS_TEMP_DIR, 'simulated-baileys-encrypted-upload.tmp'), 'temporary encrypted upload');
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
        assert.deepEqual(await fs.promises.readdir(TEMP_DIR), [], 'the downloaded source file must be deleted after WhatsApp send');
        assert.deepEqual(await fs.promises.readdir(BAILEYS_TEMP_DIR), [], 'Baileys/OS temporary upload files must be deleted after WhatsApp send');
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('failed WhatsApp upload attempt temp files are cleared before retry', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-retry-cleanup-source-${process.pid}.bin`);
    const sourceSize = 32 * 1024;
    await fs.promises.writeFile(sourcePath, Buffer.alloc(sourceSize, 6));

    const server = http.createServer((request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="retry-cleanup.bin"'
        });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const previousAttempts = process.env.WHATSAPP_MEDIA_SEND_ATTEMPTS;
    process.env.WHATSAPP_MEDIA_SEND_ATTEMPTS = '2';
    let mediaAttempts = 0;
    const fakeSocket = {
        async sendMessage(jid, content) {
            if (!content?.document?.url) return;
            mediaAttempts += 1;
            if (mediaAttempts === 1) {
                await fs.promises.writeFile(path.join(BAILEYS_TEMP_DIR, 'failed-upload.tmp'), 'failed attempt');
                throw new Error('socket hang up');
            }
            assert.deepEqual(
                await fs.promises.readdir(BAILEYS_TEMP_DIR),
                [],
                'temporary encrypted files from the failed attempt must be gone before retry'
            );
            await fs.promises.writeFile(path.join(BAILEYS_TEMP_DIR, 'successful-upload.tmp'), 'successful attempt');
        }
    };

    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/retry-cleanup.bin`,
            from: 'test@s.whatsapp.net',
            msg: { key: { id: 'retry-cleanup-test' } },
            fileName: 'retry-cleanup.bin',
            fileSize: '32 KB',
            sizeInBytes: sourceSize,
            status: 'pending'
        });

        await processQueue(fakeSocket);
        assert.equal(mediaAttempts, 2, 'the transient upload error should be retried once');
        assert.deepEqual(await fs.promises.readdir(TEMP_DIR), []);
        assert.deepEqual(await fs.promises.readdir(BAILEYS_TEMP_DIR), []);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        if (previousAttempts === undefined) delete process.env.WHATSAPP_MEDIA_SEND_ATTEMPTS;
        else process.env.WHATSAPP_MEDIA_SEND_ATTEMPTS = previousAttempts;
        downloadQueue.length = 0;
    }
});

test('season episode sends media only to destination JID and reports completion to requester', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-route-source-${process.pid}.bin`);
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
        assert.equal(media.options?.quoted, undefined, 'a message from the source chat must not be quoted in the destination chat');
        assert.ok(media.options?.mediaUploadTimeoutMs > 0, 'Baileys media uploads must have a finite timeout');
        assert.equal(sent.filter((entry) => entry.jid === '94771234567@s.whatsapp.net' && entry.content?.document).length, 1, 'destination gets exactly one media file');
        assert.ok(!sent.some((entry) => entry.jid === '94771234567@s.whatsapp.net' && entry.content?.text), 'personal destination receives media only');
        assert.ok(sent.some((entry) => entry.jid === 'owner@s.whatsapp.net' && /Complete Season 1 delivered/.test(entry.content?.text || '')));
        assert.equal(downloadQueue.length, 0);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});



test('season queue prefetches one next episode during the current upload without cross-cleaning files', async () => {
    const episodeContent = {
        '/S01E01': Buffer.alloc(384 * 1024, 1),
        '/S01E02': Buffer.alloc(512 * 1024, 2)
    };
    const requests = [];
    const server = http.createServer((request, response) => {
        const body = episodeContent[request.url];
        if (!body) {
            response.writeHead(404).end();
            return;
        }
        requests.push(request.url);
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(body.length),
            'Content-Disposition': `attachment; filename="${request.url.slice(1)}.bin"`
        });
        response.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const destination = '94770000000@s.whatsapp.net';
    const batch = {
        title: 'Prefetch Test',
        season: 1,
        quality: '720p',
        totalEpisodes: 2,
        queuedCount: 2,
        succeeded: 0,
        failed: 0,
        remaining: 2,
        unavailableEpisodes: [],
        pageFailedEpisodes: [],
        resolveFailedEpisodeNumbers: [],
        downloadFailedEpisodeNumbers: [],
        deliveryFailedEpisodeNumbers: [],
        failureReasons: {},
        recipientFailureCounts: {},
        deliveredCopies: 0,
        cancelled: false,
        reported: false,
        from: 'owner@s.whatsapp.net',
        msg: { key: { id: 'prefetch-test' } },
        deliveryJids: [destination]
    };
    const makeTask = (episode) => ({
        url: `${baseUrl}/S01E0${episode}`,
        from: 'owner@s.whatsapp.net',
        deliveryJids: [destination],
        deliveryJid: destination,
        msg: { key: { id: `prefetch-episode-${episode}` } },
        fileName: `S01E0${episode} - Prefetch Test.mp4`,
        preserveFileName: true,
        validateMedia: false,
        seasonNumber: 1,
        episodeNumber: episode,
        batch,
        batchPosition: episode,
        batchTotal: 2,
        sizeInBytes: episodeContent[`/S01E0${episode}`].length,
        status: 'pending'
    });
    const firstTask = makeTask(1);
    const secondTask = makeTask(2);
    let overlapped = false;
    const fakeSocket = {
        async sendMessage(jid, content) {
            if (!content?.document?.url) return;
            const stats = await fs.promises.stat(content.document.url);
            assert.ok(stats.size > 0, 'the active episode source must remain available during its upload');
            if (/S01E01/.test(content.fileName || '')) {
                const deadline = Date.now() + 10_000;
                while (secondTask.status !== 'prefetched' && Date.now() < deadline) {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                assert.equal(secondTask.status, 'prefetched', 'the next episode must finish downloading while this upload is still awaiting completion');
                assert.ok(await fs.promises.stat(secondTask.tempFilePath));
                overlapped = true;
            }
            return undefined;
        }
    };

    try {
        downloadQueue.push(firstTask, secondTask);
        await processQueue(fakeSocket);
        assert.equal(overlapped, true);
        assert.deepEqual(requests, ['/S01E01', '/S01E02']);
        assert.equal(downloadQueue.length, 0);
        assert.deepEqual(await fs.promises.readdir(TEMP_DIR), [], 'both isolated episode workspaces must be deleted after their uploads');
        assert.deepEqual(await fs.promises.readdir(BAILEYS_TEMP_DIR), [], 'Baileys upload temp files must be cleaned after the send attempts');
    } finally {
        server.close();
        downloadQueue.length = 0;
    }
});


test('a season download re-resolves a temporary failed final URL and retries the HTTP download', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-retry-source-${process.pid}.bin`);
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

test('failed season link resolution sends a minimal partial report to destination and details to requester', async () => {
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
        maxDownloadAttempts: 2,
        from: batch.from, deliveryJid: batch.deliveryJid, msg: batch.msg,
        fileName: 'Avatar.mp4', seasonNumber: 2, episodeNumber: 5,
        batch, sizeInBytes: 0, status: 'pending'
    });

    await processQueue(fakeSocket);
    const destinationSummary = sent.find((entry) => entry.jid === '250298413097117@lid' && entry.content?.text);
    assert.equal(destinationSummary, undefined, 'personal destination receives only media, no status/errors');
    const summary = sent.find((entry) => entry.jid === 'owner@s.whatsapp.net' && entry.content?.text);
    assert.ok(summary);
    assert.match(summary.content.text, /E05/);
    assert.match(summary.content.text, /delivery finished/);
});


test('multi-JID season sends the media payload once without a Forwarded marker and reports to every JID and group', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-relay-media-${process.pid}.mp4`);
    const mp4 = Buffer.alloc(1024);
    mp4.writeUInt32BE(24, 0); mp4.write('ftyp', 4); mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12); mp4.write('isom', 16); mp4.write('iso2', 20); mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.length) });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const recipients = ['94770000031@s.whatsapp.net', '94770000032@s.whatsapp.net', '120363000000000001@g.us'];
    const directUploads = [];
    const relays = [];
    const summaries = [];
    const fakeSocket = {
        async sendMessage(jid, content, options) {
            if (content?.document?.url) {
                directUploads.push({ jid, content, options });
                await fs.promises.stat(content.document.url);
                return {
                    key: { id: 'seed-message-id', remoteJid: jid, fromMe: true },
                    message: {
                        documentMessage: {
                            url: 'https://mmg.whatsapp.net/v/t62.7118-24/test',
                            mediaKey: Buffer.from('test-media-key'),
                            fileName: content.fileName,
                            mimetype: content.mimetype,
                            contextInfo: { isForwarded: true, forwardingScore: 3 }
                        }
                    }
                };
            }
            if (content?.text) summaries.push({ jid, content, options });
        },
        async relayMessage(jid, message, options) {
            relays.push({ jid, message, options });
            assert.ok(message.documentMessage, 'raw uploaded media message is relayed');
            assert.equal(message.documentMessage.contextInfo?.isForwarded, undefined, 'forwarded marker removed');
            assert.equal(message.documentMessage.contextInfo?.forwardingScore, undefined, 'forwarding score removed');
        }
    };
    const batch = {
        title: 'Test Show', season: 1, quality: '720p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], downloadFailedEpisodeNumbers: [],
        deliveryFailedEpisodeNumbers: [], unavailableEpisodes: [], pageFailedEpisodes: [],
        recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'relay-season-test' } },
        deliveryJids: recipients, cancelled: false, reported: false
    };
    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/episode.mp4`, from: batch.from,
            deliveryJids: recipients, msg: batch.msg, fileName: 'Test Show.mp4',
            validateMedia: true, seasonNumber: 1, episodeNumber: 1, batch,
            sizeInBytes: 0, status: 'pending'
        });
        await processQueue(fakeSocket);

        assert.equal(directUploads.length, 1, 'one encrypted media upload is used as the relay source');
        assert.equal(directUploads[0].jid, recipients[0]);
        assert.deepEqual(relays.map((entry) => entry.jid), recipients.slice(1));
        assert.ok(relays.every((entry) => entry.options.messageId));
        assert.equal(batch.deliveredCopies, 3);
        assert.equal(batch.relayedCopies, 2);
        assert.equal(batch.succeeded, 1);
        for (const jid of recipients.slice(0, 2)) {
            assert.equal(summaries.some((entry) => entry.jid === jid), false, 'personal recipients receive media only');
        }
        const groupSummary = summaries.find((entry) => entry.jid === recipients[2]);
        assert.equal(groupSummary?.content?.text, '*Season 01✅*', 'group receives only the compact season marker');
        const ownerSummary = summaries.find((entry) => entry.jid === batch.from);
        assert.ok(ownerSummary, 'requester receives the full consolidated summary');
        assert.match(ownerSummary.content.text, /Complete Season 1 delivered/);
        assert.equal(summaries.length, 2);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('a failed raw media relay falls back to direct upload for that destination and continues', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-relay-fallback-${process.pid}.mp4`);
    const mp4 = Buffer.alloc(1024);
    mp4.writeUInt32BE(24, 0); mp4.write('ftyp', 4); mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12); mp4.write('isom', 16); mp4.write('iso2', 20); mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.length) });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const recipients = ['94770000041@s.whatsapp.net', '94770000042@s.whatsapp.net', '120363000000000002@g.us'];
    const directUploads = [];
    const relayAttempts = [];
    const summaries = [];
    const fakeSocket = {
        async sendMessage(jid, content) {
            if (content?.document?.url) {
                directUploads.push(jid);
                await fs.promises.stat(content.document.url);
                return { key: { id: `seed-${directUploads.length}` }, message: {
                    documentMessage: { url: 'https://mmg.whatsapp.net/media', mediaKey: Buffer.from('key'), fileName: content.fileName }
                } };
            }
            if (content?.text) summaries.push({ jid, text: content.text });
        },
        async relayMessage(jid, message, options) {
            relayAttempts.push(jid);
            assert.ok(options.messageId);
            if (jid === recipients[1]) throw new Error('simulated raw relay rejected');
        }
    };
    const batch = {
        title: 'Test Show', season: 5, quality: '720p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], downloadFailedEpisodeNumbers: [], deliveryFailedEpisodeNumbers: [],
        unavailableEpisodes: [], pageFailedEpisodes: [], recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'relay-fallback-test' } },
        deliveryJids: recipients, cancelled: false, reported: false
    };
    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/episode.mp4`, from: batch.from,
            deliveryJids: recipients, msg: batch.msg, fileName: 'Test Show.mp4',
            validateMedia: true, seasonNumber: 5, episodeNumber: 1, batch, sizeInBytes: 0, status: 'pending'
        });
        await processQueue(fakeSocket);
        assert.deepEqual(directUploads, [recipients[0], recipients[1]], 'only the first destination and failed-relay fallback upload the file');
        assert.deepEqual(relayAttempts, recipients.slice(1), 'the bot still attempts relay for each later destination');
        assert.equal(batch.deliveredCopies, 3);
        assert.equal(batch.relayedCopies, 1);
        assert.equal(summaries.some((entry) => entry.jid === recipients[0]), false, 'personal recipient receives media only');
        assert.equal(summaries.some((entry) => entry.jid === recipients[1]), false, 'personal recipient receives media only');
        assert.equal(summaries.find((entry) => entry.jid === recipients[2])?.text, '*Season 05✅*', 'group receives compact marker');
        assert.ok(summaries.some((entry) => entry.jid === batch.from && /Complete Season 5 delivered/.test(entry.text)));
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('HTML error pages are never sent; a fresh media response is retried and sent to multiple JIDs only', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-valid-mp4-${process.pid}.mp4`);
    const sourceSize = 1024;
    const mp4 = Buffer.alloc(sourceSize);
    mp4.writeUInt32BE(24, 0);
    mp4.write('ftyp', 4);
    mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12);
    mp4.write('isom', 16);
    mp4.write('iso2', 20);
    mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);

    let requests = 0;
    let resolveCalls = 0;
    const server = http.createServer((request, response) => {
        requests += 1;
        if (requests === 1) {
            const html = Buffer.from('<!doctype html><html><body>Expired link</body></html>');
            response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(html.length) });
            response.end(html);
            return;
        }
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="episode.mp4"'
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
                assert.equal(stats.size, sourceSize, 'only the actual MP4 should be uploaded');
            }
        }
    };
    const batch = {
        title: 'Test Show', season: 1, quality: '720p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], deliveryFailedEpisodeNumbers: [],
        unavailableEpisodes: [], pageFailedEpisodes: [],
        recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'multi-jid-html-test' } },
        deliveryJids: ['94770000001@s.whatsapp.net', '94770000002@s.whatsapp.net'],
        cancelled: false, reported: false
    };

    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/intermediate`,
            resolveUrl: async () => {
                resolveCalls += 1;
                return `http://127.0.0.1:${address.port}/signed-video`;
            },
            from: batch.from,
            deliveryJids: batch.deliveryJids,
            msg: batch.msg,
            fileName: 'Test Show 720p.mp4',
            validateMedia: true,
            seasonNumber: 1,
            episodeNumber: 1,
            batch,
            sizeInBytes: 0,
            status: 'pending'
        });

        await processQueue(fakeSocket);

        const destinationMessages = sent.filter((entry) => batch.deliveryJids.includes(entry.jid) && entry.content?.document);
        assert.equal(destinationMessages.length, 2, 'each recipient receives exactly one file');
        assert.ok(destinationMessages.every((entry) => entry.content.document && !entry.content.caption));
        assert.ok(destinationMessages.every((entry) => entry.options?.quoted === undefined), 'destination receives no quoted messages');
        assert.ok(destinationMessages.every((entry) => entry.options?.mediaUploadTimeoutMs > 0), 'media uploads have a finite timeout');
        assert.equal(sent.some((entry) => entry.content?.fileName?.endsWith('.html')), false);
        assert.equal(sent.filter((entry) => entry.jid === batch.from && entry.content?.document).length, 0);
        assert.equal(sent.filter((entry) => entry.jid === batch.from && entry.content?.text).length, 1, 'requester receives one final summary');
        assert.match(sent.find((entry) => entry.jid === batch.from && entry.content?.text).content.text, /Complete Season 1 delivered/);
        assert.match(sent.find((entry) => entry.jid === batch.from && entry.content?.text).content.text, /Media copies sent: 2\/2/);
        for (const jid of batch.deliveryJids) {
            assert.equal(sent.some((entry) => entry.jid === jid && entry.content?.text), false, 'personal destination receives media only');
        }
        assert.equal(resolveCalls, 2, 'retry asks for a fresh final URL');
        assert.equal(requests, 2, 'HTML challenge response is rejected before sending, then retried');
        assert.equal(batch.succeeded, 1);
        assert.equal(batch.deliveredCopies, 2);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('a batch continues to the next recipient when one destination upload throws', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-multi-jid-fail-${process.pid}.mp4`);
    const mp4 = Buffer.alloc(1024);
    mp4.writeUInt32BE(24, 0); mp4.write('ftyp', 4); mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12); mp4.write('isom', 16); mp4.write('iso2', 20); mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.length) });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const sent = [];
    const recipients = ['94770000003@s.whatsapp.net', '94770000004@s.whatsapp.net'];
    const fakeSocket = {
        async sendMessage(jid, content) {
            sent.push({ jid, content });
            if (jid === recipients[0]) throw new Error('simulated recipient unavailable');
        }
    };
    const batch = {
        title: 'Test Show', season: 2, quality: '480p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], deliveryFailedEpisodeNumbers: [],
        unavailableEpisodes: [], pageFailedEpisodes: [], recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'multi-jid-failure-test' } },
        deliveryJids: recipients, cancelled: false, reported: false
    };
    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/video.mp4`, from: batch.from,
            deliveryJids: recipients, msg: batch.msg, fileName: 'Test Show.mp4',
            validateMedia: true, seasonNumber: 2, episodeNumber: 1, batch,
            sizeInBytes: 0, status: 'pending'
        });
        await processQueue(fakeSocket);
        assert.equal(sent.filter((entry) => entry.jid === recipients[0] && entry.content?.document).length, 1);
        assert.equal(sent.filter((entry) => entry.jid === recipients[1] && entry.content.document).length, 1,
            'second recipient still receives the file after first recipient fails');
        assert.equal(batch.failed, 1);
        assert.equal(batch.succeeded, 0);
        assert.equal(batch.deliveredCopies, 1);
        const summary = sent.find((entry) => entry.jid === batch.from && entry.content.text);
        assert.ok(summary);
        assert.match(summary.content.text, /Season 2 delivery finished/);
        for (const jid of recipients) {
            assert.equal(sent.some((entry) => entry.jid === jid && entry.content?.text), false, 'personal destinations receive media only');
        }
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});

test('CineSubz rejects HTML disguised as octet-stream and forces extension from real video signature', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-octet-html-valid-mp4-${process.pid}.mp4`);
    const sourceSize = 1024;
    const mp4 = Buffer.alloc(sourceSize);
    mp4.writeUInt32BE(24, 0);
    mp4.write('ftyp', 4);
    mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12);
    mp4.write('isom', 16);
    mp4.write('iso2', 20);
    mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);

    let requests = 0;
    let resolveCalls = 0;
    const server = http.createServer((request, response) => {
        requests += 1;
        if (requests === 1) {
            const html = Buffer.from('<!-- edge response -->\\n<!doctype html><html><head><title>Expired link</title></head><body>Access denied</body></html>');
            response.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(html.length),
                'Content-Disposition': 'attachment; filename="expired.html"'
            });
            response.end(html);
            return;
        }
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(sourceSize),
            'Content-Disposition': 'attachment; filename="download.html"'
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
    const batch = {
        title: 'Test Show', season: 3, quality: '480p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], downloadFailedEpisodeNumbers: [],
        deliveryFailedEpisodeNumbers: [], unavailableEpisodes: [], pageFailedEpisodes: [],
        recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'octet-html-test' } },
        deliveryJids: ['94770000011@s.whatsapp.net'], cancelled: false, reported: false
    };

    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/intermediate`,
            resolveUrl: async () => {
                resolveCalls += 1;
                return `http://127.0.0.1:${address.port}/signed-file`;
            },
            from: batch.from,
            deliveryJids: batch.deliveryJids,
            msg: batch.msg,
            fileName: 'S03E01 - Test Show 480p.mp4',
            validateMedia: true,
            seasonNumber: 3,
            episodeNumber: 1,
            batch,
            sizeInBytes: 0,
            status: 'pending'
        });

        await processQueue(fakeSocket);
        const media = sent.find((entry) => entry.content?.document?.url);
        assert.ok(media, 'a real MP4 is delivered after rejecting the disguised HTML response');
        assert.equal(media.content.fileName, 'S03E01 - Test Show 480p.mp4', 'the HTML content-disposition filename must not overwrite the video name');
        assert.equal(requests, 2);
        assert.equal(resolveCalls, 2);
        assert.equal(sent.filter((entry) => entry.content?.document?.url).length, 1);
        assert.ok(sent.some((entry) => entry.jid === batch.from && /Complete Season 3 delivered/.test(entry.content?.text || '')));
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});


test('season media send retries transient WhatsApp transport errors before marking a JID failed', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-send-retry-${process.pid}.mp4`);
    const mp4 = Buffer.alloc(1024);
    mp4.writeUInt32BE(24, 0); mp4.write('ftyp', 4); mp4.write('isom', 8);
    mp4.writeUInt32BE(0x200, 12); mp4.write('isom', 16); mp4.write('iso2', 20); mp4.write('avc1', 24);
    await fs.promises.writeFile(sourcePath, mp4);
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4.length) });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const recipient = '94770000021@s.whatsapp.net';
    let recipientAttempts = 0;
    const sent = [];
    const fakeSocket = {
        async sendMessage(jid, content) {
            sent.push({ jid, content });
            if (jid === recipient && content?.document && ++recipientAttempts === 1) {
                const error = new Error('socket hang up');
                error.code = 'ECONNRESET';
                throw error;
            }
        }
    };
    const batch = {
        title: 'Test Show', season: 4, quality: '720p', totalEpisodes: 1,
        queuedCount: 1, succeeded: 0, failed: 0, remaining: 1,
        resolveFailedEpisodeNumbers: [], downloadFailedEpisodeNumbers: [],
        deliveryFailedEpisodeNumbers: [], unavailableEpisodes: [], pageFailedEpisodes: [],
        recipientFailureCounts: {}, deliveredCopies: 0,
        from: 'owner@s.whatsapp.net', msg: { key: { id: 'send-retry-test' } },
        deliveryJids: [recipient], cancelled: false, reported: false
    };
    try {
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/video.mp4`, from: batch.from,
            deliveryJids: batch.deliveryJids, msg: batch.msg, fileName: 'S04E01 - Test Show.mp4',
            validateMedia: true, seasonNumber: 4, episodeNumber: 1, batch,
            sizeInBytes: 0, status: 'pending'
        });
        await processQueue(fakeSocket);
        assert.equal(recipientAttempts, 2, 'the transient upload error should be retried once');
        assert.equal(batch.deliveredCopies, 1);
        assert.equal(batch.succeeded, 1);
        assert.equal(batch.failed, 0);
        const summary = sent.find((entry) => entry.jid === batch.from && entry.content?.text);
        assert.ok(summary);
        assert.match(summary.content.text, /Complete Season 4 delivered/);
    } finally {
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});



test('queue snapshot always exposes the active resolver and waiting jobs', async () => {
    const sourcePath = path.join(TEST_FIXTURE_TMPDIR, `wa-bot-queue-snapshot-${process.pid}.bin`);
    await fs.promises.writeFile(sourcePath, Buffer.alloc(4096, 3));
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '4096' });
        createReadStream(sourcePath).pipe(response);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    let releaseResolver;
    let markResolverStarted;
    const resolverGate = new Promise((resolve) => { releaseResolver = resolve; });
    const resolverStarted = new Promise((resolve) => { markResolverStarted = resolve; });
    const fakeSocket = { async sendMessage() {} };

    try {
        downloadQueue.push({
            url: 'https://cinesubz.net/intermediate',
            resolveUrl: async () => {
                markResolverStarted();
                await resolverGate;
                return `http://127.0.0.1:${address.port}/active.bin`;
            },
            from: 'owner@s.whatsapp.net',
            msg: { key: { id: 'queue-active' } },
            fileName: 'active.mp4',
            fileSize: 'Unknown until download',
            sizeInBytes: 0,
            status: 'pending'
        });
        downloadQueue.push({
            url: `http://127.0.0.1:${address.port}/waiting.bin`,
            from: 'owner@s.whatsapp.net',
            msg: { key: { id: 'queue-waiting' } },
            fileName: 'waiting.mp4',
            fileSize: '4 KB',
            sizeInBytes: 4096,
            status: 'pending'
        });

        const running = processQueue(fakeSocket);
        await resolverStarted;
        const snapshot = getQueueSnapshot();
        assert.equal(snapshot.active?.fileName, 'active.mp4');
        assert.equal(snapshot.active?.status, 'resolving');
        assert.equal(snapshot.pending.length, 1);
        assert.equal(snapshot.pending[0].fileName, 'waiting.mp4');
        releaseResolver();
        await running;
        assert.equal(getQueueSnapshot().active, null);
        assert.equal(getQueueSnapshot().pending.length, 0);
    } finally {
        releaseResolver();
        server.close();
        await fs.promises.rm(sourcePath, { force: true });
        downloadQueue.length = 0;
    }
});
