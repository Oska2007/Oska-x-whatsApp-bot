import fs from 'fs';
import path from 'path';
import os from 'os';
import axios from 'axios';
import mime from 'mime-types';
import { fileTypeFromFile } from 'file-type';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { cleanFileName, formatBytes, getDiskSpaceInfo, parseContentDisposition } from './utils.js';

const TEMP_BASE_DIR = path.resolve(process.env.TEMP_DIR || './temp');
const INSTANCE_ID = String(process.env.pm_id !== undefined ? `pm2-${process.env.pm_id}` : `pid-${process.pid}`).replace(/[^a-zA-Z0-9_-]/g, '_');
const INSTANCE_TEMP_ROOT = path.join(TEMP_BASE_DIR, `instance-${INSTANCE_ID}`);
export const TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'downloads');
export const BAILEYS_TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'baileys-tmp');

// Keep this bot process's downloaded files and Baileys' encrypted upload files
// separate from other PM2 bot instances running on the same VPS.
process.env.TMPDIR = BAILEYS_TEMP_DIR;
process.env.TMP = BAILEYS_TEMP_DIR;
process.env.TEMP = BAILEYS_TEMP_DIR;
fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(BAILEYS_TEMP_DIR, { recursive: true });

export const downloadQueue = [];
export let isProcessingQueue = false;
let queueProcessorPromise = null;
let activeTask = null;
let shutdownRequested = false;

export function isShuttingDown() {
    return shutdownRequested;
}

/** Remove this PM2 instance's downloads and Baileys upload temp files only. */
export async function clearOwnTemporaryFiles() {
    await fs.promises.rm(INSTANCE_TEMP_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    await fs.promises.mkdir(BAILEYS_TEMP_DIR, { recursive: true });
}

const DISK_CHECK_INTERVAL_BYTES = Math.max(
    8 * 1024 * 1024,
    (Number.parseInt(process.env.DOWNLOAD_DISK_CHECK_MB || '32', 10) || 32) * 1024 * 1024
);

/**
 * File downloads are streamed to disk. Only disk capacity is relevant to the
 * file's size; free RAM must never be used as a maximum-file-size calculation.
 */
export async function checkDownloadDiskCapacity(fileSizeBytes = 0, options = {}) {
    const fileBytes = Number.isFinite(Number(fileSizeBytes)) ? Math.max(0, Number(fileSizeBytes)) : 0;
    const downloadedBytes = Number.isFinite(Number(options.downloadedBytes))
        ? Math.max(0, Number(options.downloadedBytes))
        : 0;
    const beforeUpload = options.beforeUpload === true;
    const [downloadDisk, uploadDisk] = await Promise.all([
        getDiskSpaceInfo(TEMP_DIR),
        getDiskSpaceInfo(os.tmpdir())
    ]);
    const sameFilesystem = downloadDisk.deviceId === uploadDisk.deviceId;
    const remainingDownloadBytes = beforeUpload ? 0 : Math.max(0, fileBytes - downloadedBytes);
    const reserveBytes = Math.max(downloadDisk.reserveBytes, uploadDisk.reserveBytes);

    let downloadRequiredBytes;
    let uploadRequiredBytes;
    if (sameFilesystem) {
        // Baileys 7 writes a second, encrypted copy to os.tmpdir() before
        // uploading. The source file remains in TEMP_DIR until sendMessage()
        // completes, so both copies temporarily occupy the same filesystem.
        downloadRequiredBytes = (beforeUpload ? fileBytes : remainingDownloadBytes + fileBytes) + reserveBytes;
        uploadRequiredBytes = 0;
    } else {
        downloadRequiredBytes = (beforeUpload ? 0 : remainingDownloadBytes) + reserveBytes;
        uploadRequiredBytes = fileBytes + reserveBytes;
    }

    const sufficient = downloadDisk.freeBytes >= downloadRequiredBytes &&
        uploadDisk.freeBytes >= uploadRequiredBytes;
    return {
        downloadDisk,
        uploadDisk,
        sameFilesystem,
        fileBytes,
        downloadedBytes,
        reserveBytes,
        downloadRequiredBytes,
        uploadRequiredBytes,
        requiredBytes: sameFilesystem ? downloadRequiredBytes : Math.max(downloadRequiredBytes, uploadRequiredBytes),
        freeBytes: Math.min(downloadDisk.freeBytes, uploadDisk.freeBytes),
        sufficient
    };
}

function diskSpaceError(disk) {
    const requirements = disk.sameFilesystem
        ? `Free: ${formatBytes(disk.downloadDisk.freeBytes)}; needed: ${formatBytes(disk.downloadRequiredBytes)} (download + Baileys encrypted copy + reserve).`
        : `Download disk free: ${formatBytes(disk.downloadDisk.freeBytes)}, needed: ${formatBytes(disk.downloadRequiredBytes)}. ` +
          `Upload temp disk free: ${formatBytes(disk.uploadDisk.freeBytes)}, needed: ${formatBytes(disk.uploadRequiredBytes)}.`;
    return new Error(
        `Not enough disk space. ${requirements} Keep at least ${formatBytes(disk.reserveBytes)} free.`
    );
}

async function safeSend(sock, jid, content, options) {
    try {
        await sock.sendMessage(jid, content, options);
    } catch (error) {
        console.error(`[WhatsApp send failed] ${error?.message || error}`);
    }
}

async function finishBatchTask(sock, batch) {
    if (!batch || batch.cancelled || batch.reported || shutdownRequested) return;
    batch.remaining = Math.max(0, Number(batch.remaining || 0) - 1);
    if (batch.remaining !== 0) return;

    batch.reported = true;
    const allSent = batch.succeeded === batch.queuedCount && batch.queuedCount === batch.totalEpisodes;
    const heading = allSent ? '✅ *Complete Season delivered*' : '⚠️ *Season delivery finished with missing/failed files*';
    const lines = [
        heading,
        '',
        `📺 *${batch.title}*`,
        `📀 Season ${batch.season}`,
        `🎞 Quality: ${batch.quality}`,
        `📤 Destination: ${batch.deliveryJid}`,
        `✅ Uploaded: ${batch.succeeded}/${batch.queuedCount}`
    ];
    if (batch.failed > 0) lines.push(`❌ Failed: ${batch.failed}`);
    if (batch.queuedCount < batch.totalEpisodes) lines.push(`⚠️ Not queued: ${batch.totalEpisodes - batch.queuedCount}`);
    await safeSend(sock, batch.from, { text: lines.join('\n') }, batch.msg ? { quoted: batch.msg } : undefined);
}

function createProgressTransform(task, totalBytes) {
    let lastDiskCheckBytes = 0;
    return new Transform({
        transform(chunk, encoding, callback) {
            task.downloadedBytes += chunk.length;
            const elapsedSeconds = (Date.now() - task.startTime) / 1000;
            if (elapsedSeconds > 0) task.speed = task.downloadedBytes / elapsedSeconds;

            const shouldCheckDisk =
                task.downloadedBytes - lastDiskCheckBytes >= DISK_CHECK_INTERVAL_BYTES;

            if (!shouldCheckDisk) {
                callback(null, chunk);
                return;
            }

            lastDiskCheckBytes = task.downloadedBytes;
            checkDownloadDiskCapacity(totalBytes, { downloadedBytes: task.downloadedBytes })
                .then((disk) => {
                    if (!disk.sufficient) callback(diskSpaceError(disk));
                    else callback(null, chunk);
                })
                .catch(callback);
        }
    });
}

function createAbortError(message = 'The job was cancelled.') {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

function throwIfTaskStopped(task) {
    if (shutdownRequested || task.abortController?.signal.aborted) {
        throw createAbortError(shutdownRequested ? 'Bot is restarting.' : 'The job was cancelled.');
    }
}

async function runQueue(sock) {
    while (downloadQueue.length > 0 && !shutdownRequested) {
        const task = downloadQueue[0];
        if (!task) break;

        activeTask = task;
        task.status = 'downloading';
        task.downloadedBytes = 0;
        task.totalBytes = 0;
        task.startTime = Date.now();
        task.speed = 0;
        task.abortController = new AbortController();

        const tempFilePath = path.join(
            TEMP_DIR,
            `${Date.now()}_${Math.random().toString(36).slice(2, 9)}.download`
        );

        try {
            await safeSend(sock, task.from, { react: { text: '⏳', key: task.msg.key } });
            throwIfTaskStopped(task);

            const response = await axios.get(task.url, {
                responseType: 'stream',
                signal: task.abortController.signal,
                timeout: Number.parseInt(process.env.DOWNLOAD_TIMEOUT_MS || '0', 10) || 0,
                maxRedirects: 8,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                }
            });
            throwIfTaskStopped(task);

            const responseLength = Number(response.headers['content-length'] || 0);
            const declaredLength = Number(task.sizeInBytes || 0);
            const totalBytes = Number.isFinite(responseLength) && responseLength > 0
                ? responseLength
                : declaredLength;
            task.totalBytes = totalBytes;

            // Preflight the actual response size. Unknown-size downloads are
            // allowed, but the streaming monitor keeps the disk reserve safe.
            const initialDisk = await checkDownloadDiskCapacity(totalBytes);
            if (!initialDisk.sufficient) {
                response.data?.destroy?.();
                throw diskSpaceError(initialDisk);
            }
            throwIfTaskStopped(task);

            const writer = fs.createWriteStream(tempFilePath, { flags: 'wx' });
            const progress = createProgressTransform(task, totalBytes);
            await pipeline(response.data, progress, writer, {
                signal: task.abortController.signal
            });
            throwIfTaskStopped(task);

            const fileStats = await fs.promises.stat(tempFilePath);
            if (!fileStats.size) throw new Error('The server returned an empty file.');
            task.downloadedBytes = fileStats.size;

            task.status = 'uploading';
            let mimeType = response.headers['content-type']?.split(';')[0] || 'application/octet-stream';
            let ext = mime.extension(mimeType) || '';

            const detectedType = await fileTypeFromFile(tempFilePath).catch(() => null);
            throwIfTaskStopped(task);
            if (detectedType) {
                mimeType = detectedType.mime;
                ext = detectedType.ext;
            }

            let fileName = task.fileName || 'downloaded_file';
            const parsedName = parseContentDisposition(response.headers['content-disposition']);
            if (parsedName && !task.preserveFileName) fileName = parsedName;
            fileName = cleanFileName(fileName);

            const hasKnownExt = /\.[a-z0-9]{2,5}$/i.test(fileName);
            if (!hasKnownExt || fileName.toLowerCase().endsWith('.bin')) {
                const baseName = fileName.replace(/\.bin$/i, '');
                fileName = ext ? `${baseName}.${ext}` : baseName;
            }
            task.fileName = fileName;

            // Baileys creates an encrypted temporary copy while the source
            // file is still present. The temp directory is isolated per PM2 id.
            const uploadDisk = await checkDownloadDiskCapacity(fileStats.size, {
                downloadedBytes: fileStats.size,
                beforeUpload: true
            });
            if (!uploadDisk.sufficient) throw diskSpaceError(uploadDisk);
            throwIfTaskStopped(task);

            const deliveryJid = task.deliveryJid || task.from;
            const documentMessage = {
                document: { url: tempFilePath },
                mimetype: mimeType,
                fileName,
                ...(task.caption ? { caption: task.caption } : {})
            };

            // Do not quote the triggering message when the media is routed to
            // another JID: the quoted message belongs to the source chat.
            if (deliveryJid === task.from) {
                await sock.sendMessage(deliveryJid, documentMessage, { quoted: task.msg });
            } else {
                await sock.sendMessage(deliveryJid, documentMessage);
            }
            if (task.batch) task.batch.succeeded += 1;

            if (!shutdownRequested) {
                await safeSend(sock, task.from, { react: { text: '✅', key: task.msg.key } });
                console.log(`[Download complete] ${fileName} (${formatBytes(fileStats.size)}) -> ${deliveryJid}`);
            }
        } catch (error) {
            const cancelled = shutdownRequested || task.abortController?.signal.aborted ||
                axios.isCancel(error) || error?.name === 'CanceledError' ||
                error?.name === 'AbortError' || error?.code === 'ERR_CANCELED';

            if (cancelled) {
                if (task.batch) task.batch.cancelled = true;
                console.log(`[Download cancelled] ${task.fileName || task.url}`);
                if (!shutdownRequested) {
                    await safeSend(sock, task.from, { react: { text: '🛑', key: task.msg.key } });
                }
            } else {
                if (task.batch) task.batch.failed += 1;
                console.error(`Download/upload error (${task.url}):`, error?.stack || error?.message || error);
                await safeSend(sock, task.from, { react: { text: '❌', key: task.msg.key } });
                await safeSend(sock, task.from, {
                    text: `❌ *Download / Upload Failed*\n\n🔗 *Link:* ${task.url}\n⚠️ *Reason:* ${error?.message || 'Unknown error'}`
                }, { quoted: task.msg });
            }
        } finally {
            // pipeline() closes its streams on completion, error or abort.
            try {
                await fs.promises.rm(tempFilePath, { force: true, maxRetries: 3, retryDelay: 150 });
            } catch (error) {
                console.error(`Temporary file cleanup failed (${tempFilePath}):`, error.message);
            }

            if (downloadQueue[0] === task) downloadQueue.shift();
            else {
                const taskIndex = downloadQueue.indexOf(task);
                if (taskIndex !== -1) downloadQueue.splice(taskIndex, 1);
            }
            if (task.batch) await finishBatchTask(sock, task.batch);
            if (activeTask === task) activeTask = null;
        }
    }
}

export function processQueue(sock) {
    if (shutdownRequested) return Promise.resolve();
    if (queueProcessorPromise) return queueProcessorPromise;

    isProcessingQueue = true;
    queueProcessorPromise = runQueue(sock)
        .catch((error) => {
            console.error('[Queue processor error]', error?.stack || error?.message || error);
        })
        .finally(() => {
            isProcessingQueue = false;
            queueProcessorPromise = null;
            activeTask = null;

            // Jobs added while the previous runner was settling are picked up,
            // unless a full bot restart has begun.
            if (downloadQueue.length > 0 && !shutdownRequested) {
                setImmediate(() => void processQueue(sock));
            }
        });

    return queueProcessorPromise;
}

/**
 * Stop every job owned by this bot process, wait for download/upload cleanup,
 * then clear only its isolated temp directory. The WhatsApp session is untouched.
 */
export async function stopAllDownloadJobs({ sock, timeoutMs = 12_000 } = {}) {
    if (shutdownRequested) return { cancelledJobs: 0, timedOut: false };

    shutdownRequested = true;
    const active = activeTask;
    const cancelledJobs = downloadQueue.length;
    downloadQueue.length = 0; // Drop all pending jobs immediately.

    if (active?.abortController && !active.abortController.signal.aborted) {
        active.abortController.abort(createAbortError('Bot restart requested.'));
    }

    // sendMessage() does not accept an AbortSignal. Closing the current socket
    // is the only reliable way to interrupt an in-progress WhatsApp upload.
    if (active?.status === 'uploading') {
        try { sock?.end?.(createAbortError('Bot restart requested.')); } catch {}
        try { sock?.ws?.close?.(); } catch {}
    }

    const running = queueProcessorPromise;
    let timedOut = false;
    if (running) {
        let timer;
        try {
            await Promise.race([
                running,
                new Promise((resolve) => {
                    timer = setTimeout(() => {
                        timedOut = true;
                        resolve();
                    }, timeoutMs);
                })
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    try {
        await clearOwnTemporaryFiles();
    } catch (error) {
        console.error('[Restart] Temporary job cleanup failed:', error?.stack || error?.message || error);
    }

    try { sock?.end?.(createAbortError('Bot is restarting.')); } catch {}
    try { sock?.ws?.close?.(); } catch {}

    return { cancelledJobs, timedOut };
}

