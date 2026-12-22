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

function episodeNumbersLabel(numbers = []) {
    const clean = [...new Set(numbers.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    const shown = clean.slice(0, 20).map((number) => `E${String(number).padStart(2, '0')}`);
    if (clean.length > shown.length) shown.push(`+${clean.length - shown.length} more`);
    return shown.join(', ');
}

async function finishBatchTask(sock, batch) {
    if (!batch || batch.cancelled || batch.reported || shutdownRequested) return;
    batch.remaining = Math.max(0, Number(batch.remaining || 0) - 1);
    if (batch.remaining !== 0) return;

    batch.reported = true;
    const total = Number(batch.totalEpisodes || batch.queuedCount || 0);
    const allSent = batch.succeeded === total && batch.failed === 0 &&
        (batch.unavailableEpisodes || []).length === 0 && (batch.pageFailedEpisodes || []).length === 0;
    const heading = allSent
        ? `✅ *Complete Season ${batch.season} delivered*`
        : `⚠️ *Season ${batch.season} delivery finished*`;
    const lines = [
        heading,
        '',
        `📺 *${batch.title}*`,
        `🎞 Quality: ${batch.quality}`,
        `✅ Uploaded: ${batch.succeeded}/${total}`
    ];

    if (batch.deliveryJid && batch.deliveryJid !== batch.from) {
        lines.push('📤 Media destination: another WhatsApp chat');
    }
    if ((batch.unavailableEpisodes || []).length) {
        lines.push(`⚪ Quality not listed: ${episodeNumbersLabel(batch.unavailableEpisodes)}`);
    }
    if ((batch.pageFailedEpisodes || []).length) {
        lines.push(`⚠️ Episode pages could not be read: ${episodeNumbersLabel(batch.pageFailedEpisodes)}`);
    }
    if ((batch.resolveFailedEpisodeNumbers || []).length) {
        lines.push(`⚠️ Download links could not be resolved after retries: ${episodeNumbersLabel(batch.resolveFailedEpisodeNumbers)}`);
    }
    if ((batch.deliveryFailedEpisodeNumbers || []).length) {
        lines.push(`❌ Download/upload failed: ${episodeNumbersLabel(batch.deliveryFailedEpisodeNumbers)}`);
    }
    if (batch.failed > 0 && !(batch.deliveryFailedEpisodeNumbers || []).length && !(batch.resolveFailedEpisodeNumbers || []).length) {
        lines.push(`❌ Failed files: ${batch.failed}`);
    }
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

const retrySleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isCancellation(error, task) {
    return shutdownRequested || task.abortController?.signal.aborted ||
        axios.isCancel(error) || error?.name === 'CanceledError' ||
        error?.name === 'AbortError' || error?.code === 'ERR_CANCELED';
}

function isRetryableDownloadError(error) {
    if (!error) return false;
    if (error.code === 'DISK_SPACE' || error.code === 'FILE_INVALID') return false;
    const status = Number(error.response?.status || error.status || 0);
    if ([401, 403, 404, 410].includes(status)) return true; // Signed URLs may expire; re-resolve CineSubz URL.
    if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
    if (!status) return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND', 'EPIPE'].includes(error.code) ||
        /socket hang up|network error|timed out|empty file|aborted/i.test(String(error.message || ''));
    return false;
}

function withEpisodePrefix(fileName, seasonNumber, episodeNumber) {
    if (!Number.isInteger(Number(seasonNumber)) || !Number.isInteger(Number(episodeNumber))) return cleanFileName(fileName);
    const season = String(Number(seasonNumber)).padStart(2, '0');
    const episode = String(Number(episodeNumber)).padStart(2, '0');
    const prefix = `S${season}E${episode} - `;
    const safe = cleanFileName(fileName || 'episode.mp4');
    if (safe.startsWith(prefix)) return safe;
    const extMatch = safe.match(/(\.[a-z0-9]{2,8})$/i);
    const ext = extMatch?.[1] || '';
    const base = ext ? safe.slice(0, -ext.length) : safe;
    return cleanFileName(`${prefix}${base}`).slice(0, 175 - ext.length) + ext;
}

async function downloadToDisk(task, tempFilePath) {
    const maxAttempts = Math.max(1, Math.min(3, Number.parseInt(process.env.DOWNLOAD_ATTEMPTS || '3', 10) || 3));
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        throwIfTaskStopped(task);
        task.downloadedBytes = 0;
        task.startTime = Date.now();
        task.speed = 0;
        let response = null;

        try {
            let downloadUrl = task.url;
            if (typeof task.resolveUrl === 'function') {
                try {
                    downloadUrl = await task.resolveUrl();
                } catch (error) {
                    error.cineSubzResolveFailure = true;
                    throw error;
                }
            }
            throwIfTaskStopped(task);

            response = await axios.get(downloadUrl, {
                responseType: 'stream',
                signal: task.abortController.signal,
                timeout: Number.parseInt(process.env.DOWNLOAD_TIMEOUT_MS || '300000', 10) || 300000,
                maxRedirects: 8,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                }
            });
            throwIfTaskStopped(task);

            const responseLength = Number(response.headers['content-length'] || 0);
            const declaredLength = Number(task.sizeInBytes || 0);
            const totalBytes = Number.isFinite(responseLength) && responseLength > 0 ? responseLength : declaredLength;
            task.totalBytes = totalBytes;

            const initialDisk = await checkDownloadDiskCapacity(totalBytes);
            if (!initialDisk.sufficient) {
                response.data?.destroy?.();
                const error = diskSpaceError(initialDisk);
                error.code = 'DISK_SPACE';
                throw error;
            }
            throwIfTaskStopped(task);

            await fs.promises.rm(tempFilePath, { force: true }).catch(() => {});
            const writer = fs.createWriteStream(tempFilePath, { flags: 'wx' });
            const progress = createProgressTransform(task, totalBytes);
            await pipeline(response.data, progress, writer, { signal: task.abortController.signal });
            throwIfTaskStopped(task);

            const fileStats = await fs.promises.stat(tempFilePath);
            if (!fileStats.size) {
                const error = new Error('The server returned an empty file.');
                error.code = 'FILE_INVALID';
                throw error;
            }
            task.downloadedBytes = fileStats.size;
            task.resolvedDownloadUrl = downloadUrl;
            return { response, fileStats };
        } catch (error) {
            lastError = error;
            try { response?.data?.destroy?.(); } catch {}
            await fs.promises.rm(tempFilePath, { force: true, maxRetries: 2, retryDelay: 150 }).catch(() => {});

            if (isCancellation(error, task) || error.code === 'DISK_SPACE' || error.cineSubzResolveFailure) {
                throw error;
            }
            if (attempt >= maxAttempts || !isRetryableDownloadError(error)) throw error;

            const delayMs = Math.min(10_000, 1_500 * attempt);
            console.warn(`[Download retry] ${task.fileName || task.url}: attempt ${attempt}/${maxAttempts} failed (${error.message || error}); retrying in ${delayMs}ms.`);
            await retrySleep(delayMs);
        }
    }

    throw lastError || new Error('Download failed for an unknown reason.');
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
            // Season batches deliberately do not emit per-file reactions or
            // messages. The recipient gets the bare document; the requesting
            // chat receives one completion summary after the whole batch.
            if (!task.batch) await safeSend(sock, task.from, { react: { text: '⏳', key: task.msg.key } });
            throwIfTaskStopped(task);

            const { response, fileStats } = await downloadToDisk(task, tempFilePath);
            throwIfTaskStopped(task);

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

            const hasKnownExt = /\.[a-z0-9]{2,8}$/i.test(fileName);
            if (!hasKnownExt || fileName.toLowerCase().endsWith('.bin') || fileName.toLowerCase().endsWith('.download')) {
                const baseName = fileName.replace(/\.(?:bin|download)$/i, '');
                fileName = ext ? `${baseName}.${ext}` : baseName;
            }
            if (task.batch) fileName = withEpisodePrefix(fileName, task.seasonNumber, task.episodeNumber);
            task.fileName = fileName;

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
                fileName
            };

            // Season/JID deliveries contain media only: no caption and no
            // quoted command message. A regular single-file download keeps
            // its familiar reply context.
            if (task.batch || deliveryJid !== task.from) {
                await sock.sendMessage(deliveryJid, documentMessage);
            } else {
                await sock.sendMessage(deliveryJid, documentMessage, { quoted: task.msg });
            }
            if (task.batch) task.batch.succeeded += 1;

            if (!shutdownRequested) {
                if (!task.batch) await safeSend(sock, task.from, { react: { text: '✅', key: task.msg.key } });
                console.log(`[Download complete] ${fileName} (${formatBytes(fileStats.size)}) -> ${deliveryJid}`);
            }
        } catch (error) {
            const cancelled = isCancellation(error, task);

            if (cancelled) {
                if (task.batch) task.batch.cancelled = true;
                console.log(`[Download cancelled] ${task.fileName || task.url}`);
                if (!shutdownRequested && !task.batch) {
                    await safeSend(sock, task.from, { react: { text: '🛑', key: task.msg.key } });
                }
            } else {
                if (task.batch) {
                    task.batch.failed += 1;
                    const episode = Number(task.episodeNumber);
                    if (Number.isInteger(episode)) {
                        const bucket = error.cineSubzResolveFailure
                            ? task.batch.resolveFailedEpisodeNumbers
                            : task.batch.deliveryFailedEpisodeNumbers;
                        if (bucket && !bucket.includes(episode)) bucket.push(episode);
                    }
                    console.error(
                        `[CineSubz episode failed] S${String(task.seasonNumber).padStart(2, '0')}E${String(task.episodeNumber).padStart(2, '0')} (${task.batch.title}):`,
                        error?.stack || error?.message || error
                    );
                    // Never send per-episode error notices to the destination
                    // JID. Only the final aggregate status goes to the requester.
                } else {
                    console.error(`Download/upload error (${task.url}):`, error?.stack || error?.message || error);
                    await safeSend(sock, task.from, { react: { text: '❌', key: task.msg.key } });
                    await safeSend(sock, task.from, {
                        text: `❌ *Download / Upload Failed*\n\n🔗 *Link:* ${task.url}\n⚠️ *Reason:* ${error?.message || 'Unknown error'}`
                    }, { quoted: task.msg });
                }
            }
        } finally {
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

