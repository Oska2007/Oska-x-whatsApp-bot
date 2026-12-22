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
import { INSTANCE_TEMP_ROOT, TEMP_DIR, BAILEYS_TEMP_DIR, CINESUBZ_TEMP_DIR } from './tempPaths.js';
import { clearDirectoryContents } from './tempCleanup.js';

export { TEMP_DIR, BAILEYS_TEMP_DIR };

export const downloadQueue = [];
export let isProcessingQueue = false;
let queueProcessorPromise = null;
let activeTask = null;
let shutdownRequested = false;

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
        total: (active && !['completed', 'failed', 'cancelled'].includes(active.status) ? 1 : 0) + pending.length,
        isProcessing: Boolean(queueProcessorPromise || isProcessingQueue)
    };
}

/**
 * Clear only this PM2 instance's per-job download and Baileys encryption files.
 * Called after every completed/failed upload, before a retry, and at startup.
 * Chrome's persistent profile is deliberately kept in a separate directory.
 */
export async function clearPerJobTemporaryFiles() {
    const results = {};
    for (const [name, directory] of [['downloads', TEMP_DIR], ['baileys', BAILEYS_TEMP_DIR]]) {
        try {
            results[name] = await clearDirectoryContents(directory);
            if (results[name].errors.length || results[name].remaining > 0) {
                console.error(`[Temp cleanup] ${name} directory still has ${results[name].remaining} entr(y/ies).`, results[name].errors);
            }
        } catch (error) {
            results[name] = { filesRemoved: 0, bytesFreed: 0, remaining: -1, errors: [{ error: error.message || String(error) }] };
            console.error(`[Temp cleanup] Could not clean ${name} directory:`, error?.stack || error?.message || error);
        }
    }
    return results;
}

/** Remove all temporary job/browser files belonging to this PM2 instance only. */
export async function clearOwnTemporaryFiles() {
    await fs.promises.rm(INSTANCE_TEMP_ROOT, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    for (const directory of [TEMP_DIR, BAILEYS_TEMP_DIR, CINESUBZ_TEMP_DIR]) {
        await fs.promises.mkdir(directory, { recursive: true });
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
            // Baileys' media send has completed, so its local encrypted upload
            // temp artifacts are no longer needed. Clear them before the next
            // destination/episode to prevent disk usage growing with queue size.
            try {
                await clearDirectoryContents(BAILEYS_TEMP_DIR);
            } catch (cleanupError) {
                // A cleanup warning must never cause a duplicate media send.
                console.error('[Temp cleanup] Could not remove Baileys upload temp files after send:', cleanupError?.message || cleanupError);
            }
            console.log(`[WhatsApp media send complete] ${task?.fileName || content?.fileName || 'media'} -> ${jid} (${formatElapsed(Date.now() - attemptStartedAt)})`);
            if (task) task.lastProgressAt = Date.now();
            return sentMessage;
        } catch (error) {
            lastError = error;
            // A failed attempt may still leave a partial encrypted upload file.
            // Clear this instance's temp folder before retrying or failing over.
            await clearDirectoryContents(BAILEYS_TEMP_DIR).catch((cleanupError) => {
                console.error('[Temp cleanup] Failed upload artifacts could not be cleared:', cleanupError?.message || cleanupError);
            });
            console.error(`[WhatsApp media send error] ${task?.fileName || content?.fileName || 'media'} -> ${jid}: ${error?.message || error}`);
            if (attempt >= maxAttempts || !isRetryableWhatsAppSendError(error)) throw error;
            const delayMs = Math.min(8000, 1500 * attempt);
            console.warn(`[WhatsApp media retry] ${jid}: attempt ${attempt}/${maxAttempts} failed (${error?.message || error}); retrying in ${delayMs}ms.`);
            if (task) setTaskStage(task, 'retrying', `Retrying WhatsApp upload (${attempt + 1}/${maxAttempts})`);
            await retrySleep(delayMs);
        }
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
            return { response, fileStats, detectedType };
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
        setTaskStage(task, 'starting', 'Starting job');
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

            const { response, fileStats, detectedType } = await downloadToDisk(task, tempFilePath);
            throwIfTaskStopped(task);

            setTaskStage(task, 'preparing_upload', 'Preparing and encrypting media for WhatsApp');
            let mimeType = response.headers['content-type']?.split(';')[0] || 'application/octet-stream';
            let ext = mime.extension(mimeType) || '';

            throwIfTaskStopped(task);
            if (detectedType) {
                mimeType = detectedType.mime;
                ext = detectedType.ext;
            }

            let fileName = task.fileName || 'downloaded_file';
            const parsedName = parseContentDisposition(response.headers['content-disposition']);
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

            const deliveryJids = task.batch
                ? [...new Set((task.deliveryJids?.length ? task.deliveryJids : task.deliveryJid ? [task.deliveryJid] : [task.from]).filter(Boolean))]
                : [task.deliveryJid || task.from];
            const documentMessage = {
                document: { url: tempFilePath },
                mimetype: mimeType,
                fileName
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
                await fs.promises.rm(tempFilePath, { force: true, maxRetries: 8, retryDelay: 250 });
            } catch (error) {
                console.error(`Temporary file cleanup failed (${tempFilePath}):`, error.message);
            }

            // Clear leftovers from BOTH the downloaded source and Baileys' own
            // encryption/upload pipeline before the next queued file starts.
            // This means disk usage is bounded to the current file, not the
            // number of files in a season queue.
            const cleanup = await clearPerJobTemporaryFiles();
            const freedBytes = (cleanup.downloads?.bytesFreed || 0) + (cleanup.baileys?.bytesFreed || 0);
            if (freedBytes > 0) {
                console.log(`[Temp cleanup] ${task.fileName || 'job'}: removed ${formatBytes(freedBytes)} of temporary data before next queue item.`);
            }

            if (downloadQueue[0] === task) downloadQueue.shift();
            else {
                const taskIndex = downloadQueue.indexOf(task);
                if (taskIndex !== -1) downloadQueue.splice(taskIndex, 1);
            }
            if (task.batch) {
                setTaskStage(task, 'finalizing', 'Updating season delivery summary');
                await finishBatchTask(sock, task.batch);
            }
            task.finishedAt = Date.now();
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

