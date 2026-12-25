import fs from 'fs';
import path from 'path';
import os from 'os';
import axios from 'axios';
import mime from 'mime-types';
import { fileTypeFromFile } from 'file-type';
import { Transform } from 'stream';
import { randomBytes } from 'crypto';
import { pipeline } from 'stream/promises';
import { cleanFileName, formatBytes, getDiskSpaceInfo, parseContentDisposition } from './utils.js';
import { makeWhatsAppUploadFileName } from './fileName.js';
import {
    TEMP_DIR,
    BAILEYS_TEMP_DIR,
    clearDirectoryContents,
    resetInstanceTempDirectory,
    cleanupStaleInstanceDirectories
} from './temp.js';

export { TEMP_DIR, BAILEYS_TEMP_DIR };

/** Clear only Baileys' isolated upload scratch directory. Chrome has its own folder. */
async function clearBaileysUploadTempFiles(reason = 'cleanup') {
    try {
        await clearDirectoryContents(BAILEYS_TEMP_DIR);
    } catch (error) {
        console.warn(`[Cleanup] Could not clear Baileys temporary files (${reason}): ${error?.message || error}`);
    }
}

export const downloadQueue = [];
export let isProcessingQueue = false;
let queueProcessorPromise = null;
let activeTask = null;
let shutdownRequested = false;
let stopJobsPromise = null;
// At most one next-episode download is prefetched while the current episode uploads.
let seasonPrefetchState = null;

export function isShuttingDown() {
    return shutdownRequested;
}

/**
 * The queue array retains the active task at index 0 for legacy queue controls.
 * Keep an explicit active-task reference as well: during cancellation, reconnect
 * or a pending upload the active task may temporarily no longer be in that array.
 */
export function getActiveTask() {
    return activeTask || null;
}

export function getQueueSnapshot() {
    const active = activeTask || null;
    const pending = downloadQueue.filter((task) => task && task !== active && task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled');
    return {
        active,
        pending,
        prefetch: seasonPrefetchState?.task || null,
        total: (active && !['completed', 'failed', 'cancelled'].includes(active.status) ? 1 : 0) + pending.length,
        isProcessing: Boolean(queueProcessorPromise || isProcessingQueue)
    };
}

export function getPrefetchTask() {
    return seasonPrefetchState?.task || null;
}

/** Remove this PM2 instance's downloads and Baileys upload temp files only. */
export async function clearOwnTemporaryFiles() {
    await resetInstanceTempDirectory();
    const removed = await cleanupStaleInstanceDirectories();
    if (removed.length) {
        console.log(`[Cleanup] Removed ${removed.length} abandoned bot temp folder(s) from previous stopped processes.`);
    }
}

/**
 * Each job owns a separate workspace. This is required for safe season
 * prefetching: finishing one upload must never delete the next episode's file.
 */
async function createTaskWorkspace(task, prefix = 'job') {
    const workspace = await fs.promises.mkdtemp(
        path.join(TEMP_DIR, `${prefix}-${Date.now()}-${randomBytes(3).toString('hex')}-`)
    );
    task.tempWorkspace = workspace;
    task.tempFilePath = path.join(workspace, 'media.download');
    return task.tempFilePath;
}

async function cleanupTaskWorkspace(task, fallbackPath = null) {
    const workspace = task?.tempWorkspace;
    if (workspace && path.resolve(workspace).startsWith(`${path.resolve(TEMP_DIR)}${path.sep}`)) {
        await fs.promises.rm(workspace, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 200
        }).catch((error) => {
            console.error(`[Cleanup] Could not remove task workspace ${workspace}: ${error.message}`);
        });
    } else if (fallbackPath) {
        await fs.promises.rm(fallbackPath, {
            force: true,
            maxRetries: 5,
            retryDelay: 200
        }).catch((error) => {
            console.error(`[Cleanup] Could not remove downloaded media ${fallbackPath}: ${error.message}`);
        });
    }
    if (task) {
        task.tempWorkspace = null;
        task.tempFilePath = null;
    }
}

/** Remove this task's files only; other queued/prefetched episodes stay safe. */
async function cleanupCompletedTaskFiles(task, tempFilePath) {
    await cleanupTaskWorkspace(task, tempFilePath);
    await clearBaileysUploadTempFiles('job finalizer');
}

export async function cancelSeasonPrefetch(reason = 'Season prefetch cancelled.') {
    const state = seasonPrefetchState;
    if (!state) return false;

    const prefetchTask = state.task;
    if (prefetchTask?.abortController && !prefetchTask.abortController.signal.aborted) {
        prefetchTask.abortController.abort(createAbortError(reason));
    }
    if (state.promise) {
        try { await state.promise; } catch {}
    }
    if (seasonPrefetchState === state) seasonPrefetchState = null;
    await cleanupTaskWorkspace(prefetchTask, state.filePath);
    if (prefetchTask) {
        prefetchTask.prefetchedDownload = null;
        prefetchTask.prefetchInProgress = false;
        prefetchTask.prefetchPromise = null;
        prefetchTask.diskReservationDownloadBytes = 0;
        prefetchTask.diskReservationUploadBytes = 0;
    }
    return true;
}

/** Ask the CineSubz resolver to terminate Chrome and remove its profile. */
async function closeResolverForTask(task, reason) {
    if (typeof task?.resolveUrl !== 'function') return;
    try {
        const { closeCineSubzResolver } = await import('./cinesubzResolver.js');
        await closeCineSubzResolver();
    } catch (error) {
        console.warn(`[Cleanup] Could not close the CineSubz browser (${reason}): ${error.message}`);
    }
}

/** Drop references to completed job objects, then request a V8 collection. */
async function releaseCompletedTaskMemory(task) {
    if (task) {
        task.msg = null;
        task.abortController = null;
        task.resolveUrl = null;
        task.onDownloadRetry = null;
        task.url = null;
        task.resolvedDownloadUrl = null;
        task.deliveryJids = null;
        task.batch = null;
        task.prefetchedDownload = null;
        task.prefetchPromise = null;
        task.prefetchError = null;
        task.tempWorkspace = null;
        task.tempFilePath = null;
    }

    // Give stream/socket callbacks one turn to release their references first.
    await new Promise((resolve) => setImmediate(resolve));
    if (typeof global.gc === 'function') {
        try { global.gc(); } catch (error) {
            console.warn(`[Cleanup] V8 garbage collection request failed: ${error.message}`);
        }
    }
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
    const downloadOnly = options.downloadOnly === true;
    const additionalDownloadBytes = Math.max(0, Number(options.additionalDownloadBytes || 0));
    const additionalUploadBytes = Math.max(0, Number(options.additionalUploadBytes || 0));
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
        // Baileys writes an encrypted upload copy to its isolated temp folder.
        // Existing files already reduce free space; reservations cover only
        // future concurrent writes (for example, the current upload copy).
        const currentJobRequirement = downloadOnly
            ? remainingDownloadBytes
            : (beforeUpload ? fileBytes : remainingDownloadBytes + fileBytes);
        downloadRequiredBytes = currentJobRequirement + additionalDownloadBytes + additionalUploadBytes + reserveBytes;
        uploadRequiredBytes = 0;
    } else {
        downloadRequiredBytes = (beforeUpload ? 0 : remainingDownloadBytes) + additionalDownloadBytes + reserveBytes;
        uploadRequiredBytes = (downloadOnly ? 0 : fileBytes) + additionalUploadBytes + reserveBytes;
    }

    const sufficient = downloadDisk.freeBytes >= downloadRequiredBytes &&
        uploadDisk.freeBytes >= uploadRequiredBytes;
    return {
        downloadDisk,
        uploadDisk,
        sameFilesystem,
        fileBytes,
        downloadedBytes,
        additionalDownloadBytes,
        additionalUploadBytes,
        downloadOnly,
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
    const maxAttempts = Math.max(1, Math.min(3, Number.parseInt(process.env.WHATSAPP_STATUS_SEND_ATTEMPTS || '2', 10) || 2));
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return await sock.sendMessage(jid, content, options);
        } catch (error) {
            if (attempt >= maxAttempts || !isRetryableWhatsAppSendError(error)) {
                console.error(`[WhatsApp send failed] ${jid}: ${error?.message || error}`);
                return undefined;
            }
            await retrySleep(Math.min(4000, attempt * 1000));
        }
    }
}

function episodeNumbersLabel(numbers = []) {
    const clean = [...new Set(numbers.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
    const shown = clean.slice(0, 20).map((number) => `E${String(number).padStart(2, '0')}`);
    if (clean.length > shown.length) shown.push(`+${clean.length - shown.length} more`);
    return shown.join(', ');
}

function ensureRecipientStats(batch, jid) {
    batch.recipientStats ||= {};
    batch.recipientStats[jid] ||= { delivered: 0, failed: 0, failedEpisodes: [] };
    return batch.recipientStats[jid];
}

function formatBatchSummary(batch, recipientJid = null) {
    const total = Number(batch.totalEpisodes || batch.queuedCount || 0);
    const recipients = Array.isArray(batch.deliveryJids) && batch.deliveryJids.length
        ? batch.deliveryJids
        : batch.deliveryJid ? [batch.deliveryJid] : [batch.from];
    const expectedCopies = total * recipients.length;
    const deliveredCopies = Number(batch.deliveredCopies || 0);
    const recipientStats = recipientJid ? ensureRecipientStats(batch, recipientJid) : null;
    const recipientComplete = recipientStats
        ? recipientStats.delivered >= total && recipientStats.failed === 0 &&
          (batch.unavailableEpisodes || []).length === 0 &&
          (batch.pageFailedEpisodes || []).length === 0 &&
          (batch.resolveFailedEpisodeNumbers || []).length === 0 &&
          (batch.downloadFailedEpisodeNumbers || []).length === 0
        : batch.succeeded === total && batch.failed === 0 &&
          (batch.unavailableEpisodes || []).length === 0 &&
          (batch.pageFailedEpisodes || []).length === 0 &&
          (batch.resolveFailedEpisodeNumbers || []).length === 0 &&
          (batch.downloadFailedEpisodeNumbers || []).length === 0;

    const heading = recipientComplete
        ? `✅ *Complete Season ${batch.season} delivered*`
        : `⚠️ *Season ${batch.season} delivery finished*`;
    const lines = [
        heading,
        '',
        `📺 *${batch.title}*`,
        `🎞 Quality: ${batch.quality}`
    ];

    if (recipientStats) {
        lines.push(`📦 Files received in this chat: ${recipientStats.delivered}/${total}`);
        if (recipientStats.failed > 0) lines.push(`⚠️ Some files could not be delivered (${recipientStats.failed}).`);
        // Keep individual destination reports minimal: no resolver/download error
        // strings, no internal diagnostics, just the final result and file count.
        return lines.join('\n');
    }

    {
        lines.push(
            `✅ Episodes delivered to every destination: ${batch.succeeded}/${total}`,
            `📦 Media copies sent: ${deliveredCopies}/${expectedCopies}`
        );
        if (recipients.length > 1 || recipients[0] !== batch.from) {
            lines.push(`📤 Destinations: ${recipients.length} WhatsApp chat(s)`);
        }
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
    if ((batch.downloadFailedEpisodeNumbers || []).length) {
        lines.push(`⚠️ Video downloads failed after retries: ${episodeNumbersLabel(batch.downloadFailedEpisodeNumbers)}`);
    }
    if ((batch.deliveryFailedEpisodeNumbers || []).length) {
        lines.push(`❌ Not delivered to every destination: ${episodeNumbersLabel(batch.deliveryFailedEpisodeNumbers)}`);
    }
    if (!recipientJid) {
        const recipientFailures = Object.entries(batch.recipientFailureCounts || {}).filter(([, count]) => count > 0);
        if (recipientFailures.length) {
            lines.push(`⚠️ Destination send failures: ${recipientFailures.reduce((sum, [, count]) => sum + count, 0)} file(s) across ${recipientFailures.length} chat(s).`);
        }
    }
    // Destination JIDs/groups receive only a calm final result and counts.
    // Detailed resolver/download diagnostics are kept in the requesting chat.
    if (!recipientJid) {
        const failureDetails = Object.entries(batch.failureReasons || {}).slice(0, 5);
        if (failureDetails.length) {
            lines.push('', '*Failure details:*');
            for (const [episode, reason] of failureDetails) lines.push(`• E${String(episode).padStart(2, '0')}: ${reason}`);
        }
    }
    return lines.join('\n');
}

async function finishBatchTask(sock, batch) {
    if (!batch || batch.cancelled || batch.reported || shutdownRequested) return;
    batch.remaining = Math.max(0, Number(batch.remaining || 0) - 1);
    if (batch.remaining !== 0) return;

    batch.reported = true;
    const destinations = Array.isArray(batch.deliveryJids) && batch.deliveryJids.length
        ? batch.deliveryJids
        : batch.deliveryJid ? [batch.deliveryJid] : [batch.from];

    // The requester receives all diagnostics and statistics in the original
    // chat. Other group chats receive only the compact requested marker. Direct
    // recipient chats receive media only, as requested by the owner.
    if (batch.from) {
        await safeSend(sock, batch.from, { text: formatBatchSummary(batch, null) }, batch.msg ? { quoted: batch.msg } : undefined);
    }

    const seasonLabel = String(batch.season).padStart(2, '0');
    for (const jid of [...new Set(destinations)]) {
        if (!jid || jid === batch.from || !jid.endsWith('@g.us')) continue;
        const stats = ensureRecipientStats(batch, jid);
        const groupComplete = stats.delivered >= Number(batch.totalEpisodes || batch.queuedCount || 0) &&
            stats.failed === 0 &&
            (batch.unavailableEpisodes || []).length === 0 &&
            (batch.pageFailedEpisodes || []).length === 0 &&
            (batch.resolveFailedEpisodeNumbers || []).length === 0 &&
            (batch.downloadFailedEpisodeNumbers || []).length === 0;
        const marker = groupComplete ? `*Season ${seasonLabel}✅*` : `*Season ${seasonLabel}⚠️*`;
        await safeSend(sock, jid, { text: marker });
    }
}


/**
 * Copy an already-uploaded direct media message to another chat by relaying its
 * raw message payload with a fresh stanza ID. This is NOT WhatsApp's forward
 * operation: we do not add isForwarded/forwardingScore, so no Forwarded label
 * should be attached. The encrypted media URL/key are reused; no second file
 * upload is needed for the normal relay path.
 */
function makeUnforwardedMessagePayload(sourceMessage) {
    const cloned = structuredClone(sourceMessage);
    const stripMarkers = (value) => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
            for (const child of value) stripMarkers(child);
            return;
        }
        delete value.isForwarded;
        delete value.forwardingScore;
        for (const child of Object.values(value)) stripMarkers(child);
    };
    stripMarkers(cloned);
    return cloned;
}

async function relayUploadedMediaWithoutForwardTag(sock, jid, uploadedMessage) {
    if (typeof sock.relayMessage !== 'function' || !uploadedMessage?.message) {
        throw new Error('Direct media relay is unavailable; use the upload fallback.');
    }
    const messageId = `3EB0${randomBytes(8).toString('hex').toUpperCase()}`;
    const payload = makeUnforwardedMessagePayload(uploadedMessage.message);
    await sock.relayMessage(jid, payload, { messageId });
}

async function deliverBatchDocument(sock, task, deliveryJids, documentMessage) {
    let uploadedMessage = null;
    const failedRecipients = [];
    const batch = task.batch;

    for (let index = 0; index < deliveryJids.length; index += 1) {
        const jid = deliveryJids[index];
        throwIfTaskStopped(task);
        setTaskStage(
            task,
            index === 0 || !uploadedMessage ? 'uploading' : 'relaying',
            index === 0 || !uploadedMessage
                ? `Uploading media to destination ${index + 1}/${deliveryJids.length}`
                : `Relaying media to destination ${index + 1}/${deliveryJids.length}`
        );
        task.deliveryIndex = index + 1;
        task.deliveryTotal = deliveryJids.length;
        task.currentDestination = jid;
        task.lastProgressAt = Date.now();
        const stats = ensureRecipientStats(batch, jid);
        try {
            if (index > 0) {
                const sendGapMs = Math.max(0, Math.min(3000, Number.parseInt(process.env.MULTI_JID_SEND_DELAY_MS || '350', 10) || 350));
                if (sendGapMs) await retrySleep(sendGapMs);
                throwIfTaskStopped(task);
            }

            let relayed = false;
            if (!uploadedMessage) {
                // The first successful direct send uploads/encrypts the file once.
                // Keep its returned WAMessage so later targets can reuse that media payload.
                uploadedMessage = await sendDocumentWithRetry(sock, jid, documentMessage, {}, task);
            } else {
                try {
                    await relayUploadedMediaWithoutForwardTag(sock, jid, uploadedMessage);
                    relayed = true;
                } catch (relayError) {
                    console.warn(`[CineSubz media relay fallback] ${task.fileName} -> ${jid}: ${relayError?.message || relayError}`);
                    // If the payload relay is unsupported/rejected, upload the same
                    // downloaded file directly to this one recipient as a safe fallback.
                    setTaskStage(task, 'uploading', `Direct upload fallback to destination ${index + 1}/${deliveryJids.length}`);
                    await sendDocumentWithRetry(sock, jid, documentMessage, {}, task);
                }
            }

            stats.delivered += 1;
            batch.deliveredCopies = Number(batch.deliveredCopies || 0) + 1;
            if (relayed) batch.relayedCopies = Number(batch.relayedCopies || 0) + 1;
            console.log(`[CineSubz delivered] ${task.fileName} -> ${jid}`);
        } catch (sendError) {
            failedRecipients.push(jid);
            stats.failed += 1;
            const episode = Number(task.episodeNumber);
            if (Number.isInteger(episode) && !stats.failedEpisodes.includes(episode)) stats.failedEpisodes.push(episode);
            batch.recipientFailureCounts ||= {};
            batch.recipientFailureCounts[jid] = (batch.recipientFailureCounts[jid] || 0) + 1;
            console.error(`[CineSubz destination send failed] ${task.fileName} -> ${jid}: ${sendError?.message || sendError}`);
        }
    }

    return { failedRecipients };
}

function createProgressTransform(task, totalBytes) {
    let lastDiskCheckBytes = 0;
    return new Transform({
        transform(chunk, encoding, callback) {
            task.downloadedBytes += chunk.length;
            task.lastProgressAt = Date.now();
            const elapsedSeconds = (Date.now() - task.startTime) / 1000;
            if (elapsedSeconds > 0) task.speed = task.downloadedBytes / elapsedSeconds;

            const shouldCheckDisk =
                task.downloadedBytes - lastDiskCheckBytes >= DISK_CHECK_INTERVAL_BYTES;

            if (!shouldCheckDisk) {
                callback(null, chunk);
                return;
            }

            lastDiskCheckBytes = task.downloadedBytes;
            checkDownloadDiskCapacity(totalBytes, {
                downloadedBytes: task.downloadedBytes,
                downloadOnly: task.downloadOnly === true,
                additionalDownloadBytes: task.diskReservationDownloadBytes || 0,
                additionalUploadBytes: task.diskReservationUploadBytes || 0
            })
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

function retrySleep(ms, signal = null) {
    if (signal?.aborted) {
        return Promise.reject(signal.reason || createAbortError('The job was cancelled.'));
    }

    return new Promise((resolve, reject) => {
        const finish = () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        };
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(signal.reason || createAbortError('The job was cancelled.'));
        };
        const timer = setTimeout(finish, Math.max(0, ms));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function setTaskStage(task, status, stage) {
    if (!task) return;
    if (task.status !== status || task.stage !== stage) task.stageStartedAt = Date.now();
    task.status = status;
    task.stage = stage;
    task.lastProgressAt = Date.now();
}

function formatElapsed(milliseconds) {
    const seconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${seconds}s`;
}

function isCancellation(error, task) {
    return shutdownRequested || task.abortController?.signal.aborted ||
        axios.isCancel(error) || error?.name === 'CanceledError' ||
        error?.name === 'AbortError' || error?.code === 'ERR_CANCELED';
}

function isRetryableDownloadError(error) {
    if (!error) return false;
    if (error.code === 'DISK_SPACE' || (error.code === 'FILE_INVALID' && !error.retryable)) return false;
    if (error.code === 'INVALID_MEDIA_RESPONSE' || error.cineSubzResolveFailure) return true;
    const status = Number(error.response?.status || error.status || 0);
    if ([401, 403, 404, 410].includes(status)) return true;
    if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
    if (!status) return ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_NETWORK'].includes(error.code) ||
        /socket hang up|network error|timed out|empty file|aborted|invalid.*(html|video|media)|html.*(instead|response)/i.test(String(error.message || ''));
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

function makeInvalidMediaError(message, details = {}) {
    const error = new Error(message);
    error.code = 'INVALID_MEDIA_RESPONSE';
    Object.assign(error, details);
    return error;
}

function isHtmlOrErrorPayload(sample, contentType = '') {
    const normalizedType = String(contentType || '').toLowerCase().split(';')[0].trim();
    if ([
        'text/html', 'application/xhtml+xml', 'application/json', 'text/json',
        'application/xml', 'text/xml', 'text/plain'
    ].includes(normalizedType)) return true;

    // Do not only check the first four characters: some anti-bot pages prepend
    // comments, whitespace or script snippets before the <html> element.
    const text = sample.toString('utf8').replace(/^\uFEFF/, '').trimStart().slice(0, 64 * 1024);
    const htmlMarkers = /<!doctype\s+html|<html\b|<head\b|<body\b|<title\b|<meta\b|<iframe\b|<form\b|<script\b|<div\b[^>]*(?:cloudflare|captcha|error|download)/i;
    if (htmlMarkers.test(text)) return true;
    if (/(?:access denied|request blocked|cloudflare ray id|just a moment|verify you are human|temporarily unavailable|too many requests)/i.test(text.slice(0, 12_000))) {
        // Avoid matching arbitrary video metadata: only treat this as a page
        // when the sample has no obvious binary bytes or contains HTML markup.
        const prefix = sample.subarray(0, Math.min(sample.length, 4096));
        const nulCount = prefix.reduce((count, byte) => count + (byte === 0 ? 1 : 0), 0);
        if (nulCount < 2 || /<[^>]+>/i.test(text.slice(0, 12_000))) return true;
    }

    const trimmed = text.trimStart();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) &&
        /"(?:error|message|status|success|detail)"\s*:/i.test(trimmed.slice(0, 12_000))) return true;
    return false;
}

async function inspectDownloadedFile(filePath, headers, task) {
    const handle = await fs.promises.open(filePath, 'r');
    let sample;
    try {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        sample = buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }

    const contentType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const detectedType = await fileTypeFromFile(filePath).catch(() => null);
    const detectedVideo = Boolean(detectedType?.mime?.startsWith('video/'));

    // Actual magic bytes take precedence over a broken/misconfigured MIME
    // header. An HTML page cannot pass the recognised video signature check.
    if (isHtmlOrErrorPayload(sample, contentType) && !(task.validateMedia && detectedVideo)) {
        const error = makeInvalidMediaError(`The file host returned a web/error page instead of media (Content-Type: ${contentType || 'unknown'}). A fresh CineSubz link will be tried.`);
        error.retryable = true;
        throw error;
    }

    if (task.validateMedia && !detectedVideo) {
        // Never trust the HTTP Content-Type alone. Some file hosts respond with
        // application/octet-stream or even video/mp4 while sending an HTML
        // challenge/expired-link page. Require a recognised video signature.
        const error = makeInvalidMediaError(
            `Downloaded data is not a recognised video file (Content-Type: ${contentType || 'unknown'}, detected: ${detectedType?.mime || 'unknown'}). It was blocked and will be retried.`
        );
        error.retryable = true;
        throw error;
    }
    return detectedType;
}

function isRetryableWhatsAppSendError(error) {
    const status = Number(error?.status || error?.output?.statusCode || error?.response?.status || 0);
    if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
    if (status >= 400 && status < 500) return false;
    const code = String(error?.code || '').toUpperCase();
    if ([
        'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ECONNREFUSED',
        'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE',
        'ERR_NETWORK', 'ERR_SOCKET_CLOSED'
    ].includes(code)) return true;
    const message = String(error?.message || error || '');
    if (/not authorized|invalid jid|malformed jid|not a whatsapp account|recipient.*not found|blocked by recipient/i.test(message)) return false;
    return /timed out|timeout|socket hang up|connection (?:closed|reset|lost)|stream.*closed|rate.?over.?limit|temporarily unavailable|server error/i.test(message);
}

async function sendDocumentWithRetry(sock, jid, content, options = {}, task = null) {
    const maxAttempts = Math.max(1, Math.min(3, Number.parseInt(process.env.WHATSAPP_MEDIA_SEND_ATTEMPTS || '3', 10) || 3));
    // Baileys 7 exposes this timeout for the encrypted media POST itself. Without
    // it, an upload can sit forever and block every item behind it in the queue.
    // This is a socket-inactivity timeout, not a total transfer-duration limit.
    // Active slow transfers can continue for longer; a stalled upload is retried.
    const mediaUploadTimeoutMs = Math.max(
        60_000,
        Math.min(30 * 60 * 1000, Number.parseInt(process.env.WHATSAPP_MEDIA_UPLOAD_TIMEOUT_MS || '600000', 10) || 600000)
    );
    const sendOptions = { ...options, mediaUploadTimeoutMs };
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let retryDelayMs = 0;
        try {
            const attemptStartedAt = Date.now();
            if (task) {
                task.currentDestination = jid;
                task.sendAttempt = attempt;
                task.uploadAttemptStartedAt = attemptStartedAt;
                task.uploadTimeoutMs = mediaUploadTimeoutMs;
                const fallbackStage = task.stage?.startsWith('Direct upload fallback') ? task.stage : `Uploading media to ${jid}`;
                setTaskStage(task, 'uploading', `${fallbackStage} (attempt ${attempt}/${maxAttempts})`);
            }
            console.log(`[WhatsApp media send start] ${task?.fileName || content?.fileName || 'media'} -> ${jid} (attempt ${attempt}/${maxAttempts})`);
            const sentMessage = await sock.sendMessage(jid, content, sendOptions);
            console.log(`[WhatsApp media send complete] ${task?.fileName || content?.fileName || 'media'} -> ${jid} (${formatElapsed(Date.now() - attemptStartedAt)})`);
            if (task) task.lastProgressAt = Date.now();
            return sentMessage;
        } catch (error) {
            lastError = error;
            console.error(`[WhatsApp media send error] ${task?.fileName || content?.fileName || 'media'} -> ${jid}: ${error?.message || error}`);
            // Do not start another full-size encrypted upload after a cancel or
            // process shutdown. The finalizer will remove this attempt's temp file.
            if (shutdownRequested || task?.abortController?.signal.aborted ||
                attempt >= maxAttempts || !isRetryableWhatsAppSendError(error)) throw error;
            retryDelayMs = Math.min(8000, 1500 * attempt);
            console.warn(`[WhatsApp media retry] ${jid}: attempt ${attempt}/${maxAttempts} failed (${error?.message || error}); retrying in ${retryDelayMs}ms.`);
            if (task) setTaskStage(task, 'retrying', `Retrying WhatsApp upload (${attempt + 1}/${maxAttempts})`);
        } finally {
            // A failed Baileys attempt can leave an encrypted temporary copy.
            // Clear it before a retry starts, not only after the whole job ends.
            await clearBaileysUploadTempFiles(`WhatsApp send attempt ${attempt}`);
        }

        if (retryDelayMs) await retrySleep(retryDelayMs, task?.abortController?.signal);
    }
    throw lastError || new Error('WhatsApp media send failed.');
}

async function downloadToDisk(task, tempFilePath) {
    const configuredAttempts = Math.max(1, Math.min(5, Number.parseInt(process.env.DOWNLOAD_ATTEMPTS || '4', 10) || 4));
    // CineSubz's resolver already retries a failed browser flow internally.
    // Two outer attempts are enough to re-resolve after an invalid/expired URL
    // without keeping a low-memory VPS stuck on one episode for too long.
    const requestedAttempts = Number.parseInt(task.maxDownloadAttempts || String(configuredAttempts), 10) || configuredAttempts;
    const maxAttempts = typeof task.resolveUrl === 'function'
        ? Math.max(2, Math.min(5, configuredAttempts, Math.max(2, requestedAttempts)))
        : configuredAttempts;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        throwIfTaskStopped(task);
        task.downloadedBytes = 0;
        task.startTime = Date.now();
        task.speed = 0;
        task.downloadAttempt = attempt;
        task.lastProgressAt = Date.now();
        let response = null;

        try {
            let downloadUrl = task.url;
            if (typeof task.resolveUrl === 'function') {
                setTaskStage(task, 'resolving', `Resolving download link (${attempt}/${maxAttempts})`);
                try {
                    downloadUrl = await task.resolveUrl();
                } catch (error) {
                    error.cineSubzResolveFailure = true;
                    throw error;
                }
            }
            throwIfTaskStopped(task);
            setTaskStage(task, 'downloading', `Downloading (${attempt}/${maxAttempts})`);
            task.resolvedAt = Date.now();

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

            const responseContentType = String(response.headers['content-type'] || '').toLowerCase();
            if (task.validateMedia && /(?:text\/html|application\/(?:xhtml\+xml|json)|text\/json)/i.test(responseContentType)) {
                response.data?.destroy?.();
                throw makeInvalidMediaError(`The download URL returned ${responseContentType.split(';')[0]} instead of a video. A fresh link will be tried.`);
            }

            const responseLength = Number(response.headers['content-length'] || 0);
            const declaredLength = Number(task.sizeInBytes || 0);
            const totalBytes = Number.isFinite(responseLength) && responseLength > 0 ? responseLength : declaredLength;
            task.totalBytes = totalBytes;

            const initialDisk = await checkDownloadDiskCapacity(totalBytes, {
                downloadOnly: task.downloadOnly === true,
                additionalDownloadBytes: task.diskReservationDownloadBytes || 0,
                additionalUploadBytes: task.diskReservationUploadBytes || 0
            });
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
            // Start the transfer clock after CineSubz URL resolution so the
            // reported download speed/ETA is not diluted by browser wait time.
            task.startTime = Date.now();
            task.downloadedBytes = 0;
            task.speed = 0;
            await pipeline(response.data, progress, writer, { signal: task.abortController.signal });
            throwIfTaskStopped(task);

            setTaskStage(task, 'verifying', 'Verifying downloaded media');
            const fileStats = await fs.promises.stat(tempFilePath);
            if (!fileStats.size) {
                const error = task.validateMedia
                    ? makeInvalidMediaError('The file host returned an empty response instead of a video. A fresh link will be tried.')
                    : new Error('The server returned an empty file.');
                if (!task.validateMedia) error.code = 'FILE_INVALID';
                throw error;
            }
            task.downloadedBytes = fileStats.size;
            task.fileSize = formatBytes(fileStats.size);
            task.sizeInBytes = fileStats.size;
            const detectedType = await inspectDownloadedFile(tempFilePath, response.headers, task);
            throwIfTaskStopped(task);
            task.resolvedDownloadUrl = downloadUrl;
            const responseHeaders = response.headers;
            try { response.data?.destroy?.(); } catch {}
            response = null;
            return { headers: responseHeaders, fileStats, detectedType };
        } catch (error) {
            lastError = error;
            try { response?.data?.destroy?.(); } catch {}
            await fs.promises.rm(tempFilePath, { force: true, maxRetries: 2, retryDelay: 150 }).catch(() => {});

            if (isCancellation(error, task) || error.code === 'DISK_SPACE') {
                throw error;
            }
            if (attempt >= maxAttempts || !isRetryableDownloadError(error)) throw error;

            const delayMs = Math.min(10_000, 1_500 * attempt);
            setTaskStage(task, 'retrying', `Retrying download (${attempt + 1}/${maxAttempts})`);
            console.warn(`[Download retry] ${task.fileName || task.url}: attempt ${attempt}/${maxAttempts} failed (${error.message || error}); retrying in ${delayMs}ms.`);
            try {
                await task.onDownloadRetry?.(error, { attempt, maxAttempts });
            } catch (retryHookError) {
                console.warn(`[Download retry hook] ${retryHookError?.message || retryHookError}`);
            }
            throwIfTaskStopped(task);
            await retrySleep(delayMs, task.abortController?.signal);
            throwIfTaskStopped(task);
        }
    }

    throw lastError || new Error('Download failed for an unknown reason.');
}

function getNextSeasonTask(currentTask) {
    if (process.env.SEASON_PREFETCH === '0' || !currentTask?.batch) return null;
    const currentIndex = downloadQueue.indexOf(currentTask);
    if (currentIndex < 0) return null;
    const nextTask = downloadQueue[currentIndex + 1];
    if (!nextTask || nextTask.batch !== currentTask.batch) return null;
    if (nextTask.status !== 'pending' || nextTask.prefetchedDownload || nextTask.prefetchInProgress) return null;
    return nextTask;
}

async function startNextSeasonPrefetch(currentTask, currentFileBytes) {
    if (seasonPrefetchState || shutdownRequested) return null;
    const nextTask = getNextSeasonTask(currentTask);
    if (!nextTask) return null;

    const filePath = await createTaskWorkspace(nextTask, 'prefetch');
    const controller = new AbortController();
    nextTask.abortController = controller;
    nextTask.prefetchInProgress = true;
    nextTask.downloadOnly = true;
    // The current source file already occupies disk and is included in the
    // OS free-space reading. Reserve only its upcoming Baileys upload copy;
    // the next episode's own download is accounted for as bytes arrive.
    nextTask.diskReservationDownloadBytes = 0;
    nextTask.diskReservationUploadBytes = currentFileBytes;

    const state = { task: nextTask, filePath, promise: null };
    seasonPrefetchState = state;
    console.log(`[Season prefetch] Starting S${String(nextTask.seasonNumber).padStart(2, '0')}E${String(nextTask.episodeNumber).padStart(2, '0')} while the current episode uploads.`);

    state.promise = (async () => {
        try {
            const downloaded = await downloadToDisk(nextTask, filePath);
            throwIfTaskStopped(nextTask);
            await closeResolverForTask(nextTask, 'after prefetched download');
            nextTask.prefetchedDownload = downloaded;
            nextTask.downloadOnly = false;
            nextTask.diskReservationDownloadBytes = 0;
            nextTask.diskReservationUploadBytes = 0;
            setTaskStage(nextTask, 'prefetched', 'Next episode downloaded; waiting for current upload');
            console.log(`[Season prefetch] Ready S${String(nextTask.seasonNumber).padStart(2, '0')}E${String(nextTask.episodeNumber).padStart(2, '0')} (${formatBytes(downloaded.fileStats.size)}).`);
            return downloaded;
        } catch (error) {
            await closeResolverForTask(nextTask, 'prefetch finalizer');
            await cleanupTaskWorkspace(nextTask, filePath);
            nextTask.prefetchedDownload = null;
            nextTask.downloadOnly = false;
            nextTask.diskReservationDownloadBytes = 0;
            nextTask.diskReservationUploadBytes = 0;
            nextTask.prefetchError = error;
            if (!isCancellation(error, nextTask)) {
                console.warn(`[Season prefetch] Could not prefetch the next episode; it will download normally when its turn arrives: ${error?.message || error}`);
            }
            return null;
        } finally {
            nextTask.prefetchInProgress = false;
        }
    })();
    nextTask.prefetchPromise = state.promise;
    return state;
}

async function consumeSeasonPrefetch(task) {
    const state = seasonPrefetchState;
    if (!state || state.task !== task) return null;

    let result = null;
    try { result = await state.promise; } catch {}
    if (seasonPrefetchState === state) seasonPrefetchState = null;

    task.prefetchPromise = null;
    task.prefetchInProgress = false;
    task.downloadOnly = false;
    task.diskReservationDownloadBytes = 0;
    task.diskReservationUploadBytes = 0;

    if (result && task.prefetchedDownload) {
        // The download's original AbortController is no longer needed. Give
        // upload/queue cancellation a fresh controller for the active phase.
        task.abortController = new AbortController();
        return result;
    }

    task.prefetchedDownload = null;
    task.prefetchError = null;
    task.abortController = new AbortController();
    return null;
}

async function runQueue(sock) {
    while (downloadQueue.length > 0 && !shutdownRequested) {
        const task = downloadQueue[0];
        if (!task) break;

        activeTask = task;
        let responseHeaders = null;
        let fileStats = null;
        let detectedType = null;
        let documentMessage = null;
        let tempFilePath = task.tempFilePath || null;

        try {
            // A season episode may already have been downloaded while the
            // previous episode was uploading. Otherwise, download it now.
            let downloaded = await consumeSeasonPrefetch(task);
            if (downloaded) {
                tempFilePath = task.tempFilePath;
                setTaskStage(task, 'starting', 'Using prefetched episode');
            } else {
                setTaskStage(task, 'starting', 'Starting job');
                task.downloadedBytes = 0;
                task.totalBytes = 0;
                task.startTime = Date.now();
                task.speed = 0;
                task.abortController = new AbortController();
                tempFilePath = await createTaskWorkspace(task, 'job');
            }

            // Season batches deliberately do not emit per-file reactions or
            // messages. The recipient gets the bare document; the requesting
            // chat receives one completion summary after the whole batch.
            if (!task.batch) await safeSend(sock, task.from, { react: { text: '⏳', key: task.msg.key } });
            throwIfTaskStopped(task);

            if (!downloaded) downloaded = await downloadToDisk(task, tempFilePath);
            responseHeaders = downloaded.headers;
            fileStats = downloaded.fileStats;
            detectedType = downloaded.detectedType;
            throwIfTaskStopped(task);

            // The signed URL is resolved and media is safely on disk. Close
            // Chrome before starting a next-episode prefetch or WhatsApp upload.
            await closeResolverForTask(task, 'after download');

            setTaskStage(task, 'preparing_upload', 'Preparing and encrypting media for WhatsApp');
            let mimeType = responseHeaders['content-type']?.split(';')[0] || 'application/octet-stream';
            let ext = mime.extension(mimeType) || '';

            throwIfTaskStopped(task);
            if (detectedType) {
                mimeType = detectedType.mime;
                ext = detectedType.ext;
            }

            let fileName = task.fileName || 'downloaded_file';
            const parsedName = parseContentDisposition(responseHeaders['content-disposition']);
            // CineSubz uses temporary/error page filenames on some hosts. Keep
            // our episode-safe name instead of inheriting a misleading .html.
            if (parsedName && !task.preserveFileName && !task.validateMedia) fileName = parsedName;
            fileName = cleanFileName(fileName);

            if (task.validateMedia && detectedType?.ext) {
                const stem = fileName.replace(/\.[a-z0-9]{1,8}$/i, '');
                fileName = cleanFileName(`${stem}.${detectedType.ext}`);
            }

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

            // Begin exactly one next-episode download in a private workspace.
            // It overlaps with this episode's WhatsApp upload, but never starts
            // a second WhatsApp upload or prefetches more than one episode.
            try {
                await startNextSeasonPrefetch(task, fileStats.size);
            } catch (prefetchStartError) {
                // A prefetch setup failure must never turn a valid current
                // download into a failed upload. The next episode will download
                // normally when it reaches the front of the queue.
                console.warn(`[Season prefetch] Could not start safely: ${prefetchStartError?.message || prefetchStartError}`);
            }

            const deliveryJids = task.batch
                ? [...new Set((task.deliveryJids?.length ? task.deliveryJids : task.deliveryJid ? [task.deliveryJid] : [task.from]).filter(Boolean))]
                : [task.deliveryJid || task.from];
            // Keep the original (possibly Sinhala) name in the bot's queue,
            // progress messages and logs. Use an ASCII-safe filename only in
            // WhatsApp document metadata for clients that mishandle Unicode
            // filename fields. The media bytes and detected MIME type are not
            // changed by this compatibility fallback.
            const whatsappFileName = makeWhatsAppUploadFileName(fileName, detectedType?.ext || ext);
            if (whatsappFileName !== fileName) {
                console.log(`[WhatsApp filename compatibility] Sending as "${whatsappFileName}"; original title retained internally.`);
            }

            documentMessage = {
                document: { url: tempFilePath },
                mimetype: mimeType,
                fileName: whatsappFileName
            };

            // Upload/encrypt the file once for the first successful destination.
            // Relay the same raw media payload (without forwarding metadata) to
            // the other destinations. If payload relay fails, fall back to a
            // normal upload for that destination only. No progress/error text is
            // sent to destination chats; they receive a final season summary only.
            if (task.batch) {
                const { failedRecipients } = await deliverBatchDocument(sock, task, deliveryJids, documentMessage);
                if (failedRecipients.length === 0) {
                    task.batch.succeeded += 1;
                } else {
                    task.batch.failed += 1;
                    task.batchOutcomeRecorded = true;
                    const episode = Number(task.episodeNumber);
                    if (Number.isInteger(episode) && !task.batch.deliveryFailedEpisodeNumbers.includes(episode)) {
                        task.batch.deliveryFailedEpisodeNumbers.push(episode);
                    }
                }
            } else {
                const deliveryJid = deliveryJids[0];
                setTaskStage(task, 'uploading', 'Uploading media to WhatsApp');
                if (deliveryJid !== task.from) await sendDocumentWithRetry(sock, deliveryJid, documentMessage, {}, task);
                else await sendDocumentWithRetry(sock, deliveryJid, documentMessage, { quoted: task.msg }, task);
            }

            if (!shutdownRequested) {
                if (!task.batch) await safeSend(sock, task.from, { react: { text: '✅', key: task.msg.key } });
                setTaskStage(task, 'completed', 'Completed');
                console.log(`[Download complete] ${fileName} (${formatBytes(fileStats.size)}) -> ${deliveryJids.length} destination(s)`);
            }
        } catch (error) {
            const cancelled = isCancellation(error, task);

            if (cancelled) {
                setTaskStage(task, 'cancelled', 'Cancelled');
                if (task.batch) task.batch.cancelled = true;
                console.log(`[Download cancelled] ${task.fileName || task.url}`);
                if (!shutdownRequested && !task.batch) {
                    await safeSend(sock, task.from, { react: { text: '🛑', key: task.msg.key } });
                }
            } else {
                setTaskStage(task, 'failed', `Failed: ${String(error?.message || error || 'Unknown error').replace(/\s+/g, ' ').slice(0, 90)}`);
                if (task.batch) {
                    if (!task.batchOutcomeRecorded) task.batch.failed += 1;
                    const episode = Number(task.episodeNumber);
                    if (Number.isInteger(episode)) {
                        const bucket = error.cineSubzResolveFailure
                            ? task.batch.resolveFailedEpisodeNumbers
                            : task.batch.downloadFailedEpisodeNumbers;
                        if (bucket && !bucket.includes(episode)) bucket.push(episode);
                        task.batch.failureReasons ||= {};
                        task.batch.failureReasons[episode] = String(error?.message || error || 'Unknown error').replace(/\s+/g, ' ').slice(0, 180);
                    }
                    console.error(
                        `[CineSubz episode failed] S${String(task.seasonNumber).padStart(2, '0')}E${String(task.episodeNumber).padStart(2, '0')} (${task.batch.title}):`,
                        error?.stack || error?.message || error
                    );
                } else {
                    console.error(`Download/upload error (${task.url}):`, error?.stack || error?.message || error);
                    await safeSend(sock, task.from, { react: { text: '❌', key: task.msg.key } });
                    await safeSend(sock, task.from, {
                        text: `❌ *Download / Upload Failed*\n\n🔗 *Link:* ${task.url}\n⚠️ *Reason:* ${error?.message || 'Unknown error'}`
                    }, { quoted: task.msg });
                }
            }
        } finally {
            // Do not close the shared CineSubz browser while the next episode's
            // prefetch is using it. The prefetch owns and closes that browser.
            if (!seasonPrefetchState) await closeResolverForTask(task, 'job finalizer');
            await cleanupCompletedTaskFiles(task, tempFilePath);

            if (downloadQueue[0] === task) downloadQueue.shift();
            else {
                const taskIndex = downloadQueue.indexOf(task);
                if (taskIndex !== -1) downloadQueue.splice(taskIndex, 1);
            }

            // Queue reordering/cancellation may have displaced the prefetched
            // task. Abort and remove it rather than retaining an orphan file.
            const nextQueuedTask = downloadQueue[0] || null;
            if (seasonPrefetchState && seasonPrefetchState.task !== nextQueuedTask) {
                await cancelSeasonPrefetch('Prefetched episode is no longer next in the queue.');
            }

            if (task.batch) {
                setTaskStage(task, 'finalizing', 'Updating season delivery summary');
                await finishBatchTask(sock, task.batch);
            }
            task.finishedAt = Date.now();
            if (activeTask === task) activeTask = null;

            responseHeaders = null;
            fileStats = null;
            detectedType = null;
            documentMessage = null;
            await releaseCompletedTaskMemory(task);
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
export function stopAllDownloadJobs({ sock, timeoutMs = 20_000 } = {}) {
    if (stopJobsPromise) return stopJobsPromise;

    stopJobsPromise = (async () => {
        if (shutdownRequested) return { cancelledJobs: 0, timedOut: false };

        shutdownRequested = true;
        const active = activeTask;
        const prefetchState = seasonPrefetchState;
        const cancelledJobs = downloadQueue.length;
        downloadQueue.length = 0; // Drop all pending jobs immediately.

        if (prefetchState?.task?.abortController && !prefetchState.task.abortController.signal.aborted) {
            prefetchState.task.abortController.abort(createAbortError('Bot restart requested.'));
        }
        if (active?.abortController && !active.abortController.signal.aborted) {
            active.abortController.abort(createAbortError('Bot restart requested.'));
        }

        // The process entry point and the WhatsApp `.restart` command terminate
        // detached Chrome before calling this function. Startup has a /proc-based
        // orphan sweep as a second line of defence after a hard kill.

        // A Baileys send does not accept AbortSignal. Closing the socket is the
        // reliable way to stop an active upload so its encrypted temp file can
        // be released before this process exits.
        if (active?.status === 'uploading') {
            try { sock?.end?.(createAbortError('Bot restart requested.')); } catch {}
            try { sock?.ws?.close?.(); } catch {}
        }

        const runningWork = [queueProcessorPromise, prefetchState?.promise]
            .filter(Boolean)
            .map((promise) => Promise.resolve(promise).catch(() => {}));
        let timedOut = false;

        if (runningWork.length) {
            let timer;
            try {
                await Promise.race([
                    Promise.allSettled(runningWork),
                    new Promise((resolve) => {
                        timer = setTimeout(() => {
                            timedOut = true;
                            resolve();
                        }, Math.max(250, Number(timeoutMs) || 20_000));
                    })
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        if (timedOut) {
            console.warn('[Restart] Job shutdown timed out; force-clearing this instance temp folder before PM2 replaces the process.');
        }

        // Clear every previous/current download, partial download, encrypted
        // Baileys upload file and Chrome cache belonging to this PM2 instance.
        // The WhatsApp session is outside INSTANCE_TEMP_ROOT and is untouched.
        try {
            seasonPrefetchState = null;
            if (prefetchState?.task) {
                prefetchState.task.prefetchedDownload = null;
                prefetchState.task.prefetchPromise = null;
                prefetchState.task.prefetchInProgress = false;
                prefetchState.task.tempWorkspace = null;
                prefetchState.task.tempFilePath = null;
            }
            await clearOwnTemporaryFiles();
            console.log('[Restart] This bot instance temp storage is empty. WhatsApp session was preserved.');
        } catch (error) {
            console.error('[Restart] Temporary job cleanup failed:', error?.stack || error?.message || error);
        }

        try { sock?.end?.(createAbortError('Bot is restarting.')); } catch {}
        try { sock?.ws?.close?.(); } catch {}

        return { cancelledJobs, timedOut };
    })();

    return stopJobsPromise;
}
