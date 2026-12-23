import './lib/temp.js'; // Configure isolated temp paths before Baileys is loaded.
import makeWASocket, {
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import os from 'os';
import config from './config.js';
import { formatBytes, getDiskSpaceInfo } from './lib/utils.js';
import { handleCommand } from './handlers/commandHandler.js';
import {
    handleCineSubzMessage,
    getCinesubzConversationKey,
    clearCineSubzState
} from './handlers/cinesubzHandler.js';
import { promptSetup } from './lib/startup.js';
import {
    TEMP_DIR,
    clearOwnTemporaryFiles,
    isShuttingDown,
    stopAllDownloadJobs
} from './lib/downloader.js';
import { abortCineSubzResolver } from './lib/cinesubzResolver.js';

// ============================================================
// Global Error Handlers
// ============================================================
let requestProcessShutdown = null;
process.on('uncaughtException', (err) => {
    console.error('❌ Uncaught Exception:', err?.stack || err?.message || err);
    if (requestProcessShutdown) void requestProcessShutdown('uncaughtException', 1);
    else process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('❌ Unhandled Rejection:', reason);
});

// ============================================================
// Clean this PM2 instance's own job folders on startup.
// Downloads and Baileys encrypted-upload temp files are isolated by PM2 id,
// so restarting one bot never deletes another bot instance's active files.
// WhatsApp session files are stored separately and are never touched here.
// ============================================================
try {
    await clearOwnTemporaryFiles();
    console.log(`🧹 Cleared this bot instance's temporary job folders: ${TEMP_DIR}`);
} catch (error) {
    console.error('❌ Startup temp cleanup failed; refusing to start with old media files present:', error?.stack || error?.message || error);
    process.exit(1);
}

// ============================================================
// Helpers
// ============================================================
const normalizeNumber = (s) => (s || '').replace(/[^0-9]/g, '');
const jidToDigits = (s) => (s || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');

// Runtime settings (populated by startup prompt + after connect)
let runtime = {
    usePairingCode: false,
    pairingNumber: null,
    allowedUsers: [],
    ownerNumber: null
};

// LID → PN cache
const lidToPnCache = new Map();

// ============================================================
// ✅ FIX #1: Socket lifecycle management (prevent leaks)
// ============================================================
let currentSock = null;
let reconnectTimer = null;
let isConnecting = false;
let dedupCleanupTimer = null;
let processShutdownPromise = null;

/**
 * PM2 sends SIGINT (or SIGTERM when configured) before replacing a process.
 * Stop current/prefetched transfers, terminate detached Chrome, and clear this
 * PM2 instance's complete temp root before exiting. `session/` is never touched.
 */
async function gracefulProcessShutdown(reason, exitCode = 0) {
    if (processShutdownPromise) return processShutdownPromise;

    processShutdownPromise = (async () => {
        console.warn(`[Shutdown] ${reason} received; cancelling Bot 1 jobs and cleaning temporary storage...`);
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (dedupCleanupTimer) {
            clearInterval(dedupCleanupTimer);
            dedupCleanupTimer = null;
        }

        try { clearCineSubzState(); } catch (error) {
            console.warn(`[Shutdown] Could not clear interactive CineSubz state: ${error?.message || error}`);
        }
        try { abortCineSubzResolver(); } catch (error) {
            console.warn(`[Shutdown] Could not stop Chrome immediately: ${error?.message || error}`);
        }

        try {
            const result = await stopAllDownloadJobs({ sock: currentSock, timeoutMs: 20_000 });
            console.log(
                `[Shutdown] Cleanup finished. Cancelled ${result.cancelledJobs} queued/active job(s); ` +
                `timed out: ${result.timedOut ? 'yes' : 'no'}.`
            );
        } catch (error) {
            console.error('[Shutdown] Cleanup failed:', error?.stack || error?.message || error);
        }

        process.exit(exitCode);
    })();

    return processShutdownPromise;
}

requestProcessShutdown = gracefulProcessShutdown;
process.once('SIGINT', () => { void gracefulProcessShutdown('SIGINT', 0); });
process.once('SIGTERM', () => { void gracefulProcessShutdown('SIGTERM', 0); });
process.on('message', (message) => {
    if (message === 'shutdown') void gracefulProcessShutdown('PM2 shutdown message', 0);
});

// ============================================================
// ✅ FIX #3: Message dedup (prevent duplicate replies)
// ============================================================
const processedMsgIds = new Set();
const MSG_ID_TTL = 5 * 60 * 1000; // 5 minutes

// Periodic cleanup for dedup set
dedupCleanupTimer = setInterval(() => {
    if (processedMsgIds.size > 500) {
        processedMsgIds.clear();
    }
}, MSG_ID_TTL);
dedupCleanupTimer.unref?.();

async function resolvePN(sock, lidJid) {
    if (!lidJid || !lidJid.endsWith('@lid')) return null;
    const lidDigits = jidToDigits(lidJid);
    if (lidToPnCache.has(lidDigits)) return lidToPnCache.get(lidDigits);

    try {
        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(lidJid);
        if (pn) {
            const digits = jidToDigits(pn);
            if (digits) {
                lidToPnCache.set(lidDigits, digits);
                return digits;
            }
        }
    } catch (e) {}

    return null;
}

async function connectToWhatsApp() {
    if (isShuttingDown()) return;
    // ✅ Guard: already connecting → skip duplicate invocation
    if (isConnecting) {
        console.log('[!] Already connecting, skipping duplicate call');
        return;
    }
    isConnecting = true;

    try {
        // ✅ FIX #1: Clean up previous socket BEFORE creating a new one
        if (currentSock) {
            try {
                currentSock.ev.removeAllListeners();
                currentSock.ws?.close();
                currentSock.end?.(undefined);
            } catch (e) {}
            currentSock = null;
        }

        // ✅ FIX #1: Clear any pending reconnect timer
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState('./session');
        const { version, isLatest } = await fetchLatestBaileysVersion();
        const logger = pino({ level: 'warn' });
        if (isLatest === false) {
            console.warn('[Baileys] The fetched WhatsApp Web version is not the newest published version.');
        }

        const sock = makeWASocket({
            version,
            // The cache reduces repeated Signal-key disk reads during message
            // encryption/decryption without changing the on-disk session format.
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            // Warn-level logs preserve useful WebSocket/handshake errors while
            // avoiding the very noisy full debug protocol trace.
            logger,
            // Let Baileys use its supported default browser identity.
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            // ✅ FIX #1: syncFullHistory=false prevents RAM explosion on large accounts
            syncFullHistory: false,
            generateHighQualityLinkPreview: false
        });

        // ✅ FIX #1: Track active socket globally
        currentSock = sock;

        sock.ev.on('creds.update', saveCreds);

        // Contacts cache (for LID → PN resolution)
        const cacheContact = (c) => {
            if (!c) return;
            if (c.id && c.lid) lidToPnCache.set(jidToDigits(c.lid), jidToDigits(c.id));
            if (c.id?.endsWith('@lid') && c.phoneNumber) {
                lidToPnCache.set(jidToDigits(c.id), jidToDigits(c.phoneNumber));
            }
        };
        sock.ev.on('contacts.upsert', (contacts) => contacts?.forEach(cacheContact));
        sock.ev.on('contacts.update', (updates) => updates?.forEach(cacheContact));
        sock.ev.on('messaging-history.set', ({ contacts }) => contacts?.forEach(cacheContact));

        // Pairing Code
        // requestPairingCode() can race the underlying WebSocket handshake.
        // Wait 5 seconds after Baileys announces that the socket is connecting.
        const PAIRING_CODE_DELAY_MS = 5000;
        let pairingCodeRequested = false;
        let pairingCodeTimer = null;
        let socketClosed = false;

        const requestPairingCodeOnce = async () => {
            if (
                !runtime.usePairingCode ||
                state.creds.registered ||
                pairingCodeRequested ||
                socketClosed ||
                currentSock !== sock
            ) return;

            const phoneNumber = normalizeNumber(runtime.pairingNumber);
            if (!phoneNumber || phoneNumber.length < 7) {
                console.error('❌ Invalid pairing number. Enter the country code and number, digits only.');
                return;
            }

            pairingCodeRequested = true;
            const previousMe = state.creds.me;
            const previousPairingCode = state.creds.pairingCode;

            try {
                console.log('🔐 Requesting WhatsApp pairing code...');
                const code = await sock.requestPairingCode(phoneNumber);
                console.log('--------------------------------------------------');
                console.log(`🔑 Your WhatsApp Pairing Code: ${code}`);
                console.log('📱 WhatsApp → Settings → Linked Devices → Link with phone number');
                console.log('--------------------------------------------------');
            } catch (error) {
                // requestPairingCode() emits creds.update before sending its
                // request. If sending fails, restore the unregistered creds.
                if (!state.creds.registered) {
                    if (previousMe === undefined) delete state.creds.me;
                    else state.creds.me = previousMe;

                    if (previousPairingCode === undefined) delete state.creds.pairingCode;
                    else state.creds.pairingCode = previousPairingCode;

                    try { await saveCreds(); } catch (saveError) {
                        console.error('⚠️ Could not restore credentials after pairing failure:', saveError.message);
                    }
                }

                const statusCode = error?.output?.statusCode || error?.statusCode || 'unknown';
                console.error(`❌ Failed to request pairing code (status ${statusCode}):`, error?.message || error);
                if (error?.stack) console.error(error.stack);
                console.error('The WhatsApp WebSocket was not open when the pairing request was sent.');

                // Ensure the normal connection.close handler runs and schedules
                // a clean new socket instead of retrying on this closed socket.
                try { sock.end?.(error); } catch (endError) {
                    console.error('⚠️ Could not close failed socket:', endError.message);
                }
            }
        };

        const schedulePairingCodeRequest = () => {
            if (
                !runtime.usePairingCode ||
                state.creds.registered ||
                pairingCodeRequested ||
                pairingCodeTimer ||
                socketClosed
            ) return;

            console.log('⏳ Waiting 5 seconds for WhatsApp WebSocket to become ready...');
            pairingCodeTimer = setTimeout(() => {
                pairingCodeTimer = null;
                void requestPairingCodeOnce();
            }, PAIRING_CODE_DELAY_MS);
        };

        // Connection
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (
                runtime.usePairingCode &&
                !state.creds.registered &&
                (connection === 'connecting' || Boolean(qr))
            ) {
                schedulePairingCodeRequest();
            }

            // QR Code
            if (qr && !runtime.usePairingCode) {
                console.log('\n📌 Scan the QR Code below:\n');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                socketClosed = true;
                if (pairingCodeTimer) {
                    clearTimeout(pairingCodeTimer);
                    pairingCodeTimer = null;
                }

                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                const disconnectMessage = lastDisconnect?.error?.message || 'No error message';
                console.log(`[!] Connection lost (${statusCode}): ${disconnectMessage}. Reconnecting in 5s...`);
                if (lastDisconnect?.error) console.error('Disconnect details:', lastDisconnect.error);

                // Do not reconnect while a WhatsApp-triggered clean restart is underway.
                isConnecting = false;
                if (isShuttingDown()) {
                    console.log('[Restart] WhatsApp socket closed for clean restart; reconnect suppressed.');
                    return;
                }

                if (shouldReconnect) {
                    reconnectTimer = setTimeout(() => {
                        reconnectTimer = null;
                        connectToWhatsApp();
                    }, 5000);
                } else {
                    console.log('[X] Logged out. Delete "session" folder and re-pair.');
                }
            } else if (connection === 'open') {
                // ✅ FIX #1: Connection succeeded — reset flag
                isConnecting = false;

                await sock.sendPresenceUpdate('unavailable');

                // Resolve owner number from connected session
                const ownerJid = sock.user?.id || '';
                runtime.ownerNumber = jidToDigits(ownerJid);

                const disk = await getDiskSpaceInfo('./temp');
                const line = '═'.repeat(55);

                console.log(`\n\x1b[32m${line}\x1b[0m`);
                console.log(`\x1b[1m\x1b[32m  ✅ ${config.botName || 'Bot'} — CONNECTED\x1b[0m`);
                console.log(`\x1b[32m${line}\x1b[0m`);
                console.log(`  🧠  Free RAM       : \x1b[36m${formatBytes(os.freemem())}\x1b[0m`);
                console.log(`  💽  Free Disk      : \x1b[36m${formatBytes(disk.freeBytes)}\x1b[0m`);
                console.log(`  🛡️  Disk Reserve   : \x1b[36m${formatBytes(disk.reserveBytes)}\x1b[0m`);
                console.log(`\x1b[32m${line}\x1b[0m`);
                console.log(`  📌  Prefix         : \x1b[33m${config.prefix}\x1b[0m`);
                console.log(`  🔑  Method         : \x1b[33m${runtime.usePairingCode ? 'Pairing Code' : 'QR Code'}\x1b[0m`);
                console.log(`  👤  Owner Number   : \x1b[33m${runtime.ownerNumber || '(unknown)'}\x1b[0m`);

                if (runtime.allowedUsers.length === 0) {
                    console.log(`  👥  Access         : \x1b[33mOwner only 🔒\x1b[0m`);
                } else {
                    console.log(`  👥  Allowed Users  : \x1b[33m${runtime.allowedUsers.length} + owner\x1b[0m`);
                    runtime.allowedUsers.forEach((u, i) => {
                        console.log(`        ${i + 1}. ${u}`);
                    });
                }
                console.log(`\x1b[32m${line}\x1b[0m\n`);
            }
        });

        // Messages
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (isShuttingDown() || type !== 'notify') return;
            await sock.sendPresenceUpdate('unavailable');

            const msg = messages[0];
            if (!msg || !msg.message) return;

            const from = msg.key.remoteJid;
            if (from === 'status@broadcast') return;

            // ✅ FIX #3: Message dedup — skip already-processed message IDs
            const msgId = msg.key?.id;
            if (msgId) {
                if (processedMsgIds.has(msgId)) {
                    return;
                }
                processedMsgIds.add(msgId);
            }

            try {
                // Sender identities
                const senderJid = msg.key.participant || msg.key.remoteJid;
                const candidates = new Set();

                const sDigits = jidToDigits(senderJid);
                if (sDigits) candidates.add(sDigits);

                const altJid = msg.key.participantAlt || msg.key.senderPn;
                if (altJid) {
                    const altDigits = jidToDigits(altJid);
                    if (altDigits) candidates.add(altDigits);
                }

                if (senderJid?.endsWith('@lid')) {
                    const resolved = await resolvePN(sock, senderJid);
                    if (resolved) candidates.add(resolved);
                }

                const candidateArr = [...candidates];

                // ============================================================
                // AUTHORIZATION — owner always allowed
                // allowedUsers empty → owner only
                // allowedUsers has numbers → owner + those numbers
                // ============================================================
                const isOwner = runtime.ownerNumber && candidateArr.includes(runtime.ownerNumber);

                let isAllowed = msg.key.fromMe || isOwner;

                if (!isAllowed && runtime.allowedUsers.length > 0) {
                    isAllowed = runtime.allowedUsers.some((entry) => {
                        const clean = normalizeNumber(entry);
                        return clean && candidateArr.includes(clean);
                    });
                }
                // ============================================================

                if (!isAllowed) return;

                const textMessage = msg.message.conversation ||
                                    msg.message.extendedTextMessage?.text ||
                                    msg.message.imageMessage?.caption ||
                                    msg.message.videoMessage?.caption || '';

                // CineSubz can be started explicitly with `.cine <URL>`.
                // Bare supported CineSubz URLs and menu-number replies remain
                // backward compatible. Other prefixed commands go to the
                // normal command handler.
                const cineCommandPrefix = `${config.prefix}cine`;
                const isCineCommand = textMessage.toLowerCase() === cineCommandPrefix.toLowerCase() ||
                    textMessage.toLowerCase().startsWith(`${cineCommandPrefix.toLowerCase()} `);
                if (isCineCommand || !textMessage.startsWith(config.prefix)) {
                    const conversationKey = getCinesubzConversationKey(from, msg);
                    await handleCineSubzMessage(sock, msg, from, textMessage, conversationKey, { isOwner: Boolean(isOwner || msg.key.fromMe) });
                    return;
                }

                await handleCommand(sock, msg, from, textMessage, { isOwner: Boolean(isOwner || msg.key.fromMe) });

            } catch (cmdError) {
                console.error(`❌ Command error:`, cmdError);
                try {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                    await sock.sendMessage(from, {
                        text: `⚠️ *Error!*\n\n🚨 ${cmdError.message || cmdError}`
                    }, { quoted: msg });
                } catch (e) {}
            }
        });

    } catch (err) {
        console.error('❌ Fatal error:', err);
        // ✅ FIX #1: Reset flag on fatal error so we can retry
        isConnecting = false;
    }
}

// ============================================================
// Main entry — only a REGISTERED session should skip pairing setup.
// requestPairingCode() writes partial credentials before the phone confirms
// the link, so the mere presence of creds.json does NOT mean login succeeded.
// ============================================================
const SETTINGS_FILE = './session/settings.json';
const CREDS_FILE = './session/creds.json';

function readJsonFile(filePath) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (error) {
        console.error(`⚠️ Could not read ${filePath}:`, error.message);
    }
    return {};
}

function hasRegisteredSession() {
    const creds = readJsonFile(CREDS_FILE);
    return creds.registered === true;
}

(async () => {
    const saved = readJsonFile(SETTINGS_FILE);

    if (hasRegisteredSession()) {
        console.log('✅ Registered WhatsApp session found — loading saved settings');
        runtime = {
            usePairingCode: false,
            pairingNumber: null,
            allowedUsers: Array.isArray(saved.allowedUsers) ? saved.allowedUsers : [],
            ownerNumber: null
        };
    } else {
        // An unregistered creds.json can be left behind by an interrupted
        // pairing attempt. Reuse the saved setup instead of mistaking it for
        // a completed login and silently disabling pairing mode.
        const hasSavedSetup = saved.setupComplete === true;
        const hasEnvironmentSetup =
            process.env.USE_PAIRING_CODE !== undefined ||
            process.env.PAIRING_NUMBER !== undefined ||
            process.env.ALLOWED_USERS !== undefined;

        if (hasEnvironmentSetup) {
            runtime = await promptSetup();
        } else if (hasSavedSetup) {
            runtime = {
                usePairingCode: saved.usePairingCode === true,
                pairingNumber: saved.pairingNumber || null,
                allowedUsers: Array.isArray(saved.allowedUsers) ? saved.allowedUsers : [],
                ownerNumber: null
            };
            console.log('ℹ️ Incomplete WhatsApp pairing session found — retrying saved setup.');
        } else {
            runtime = await promptSetup();
        }

        try {
            fs.mkdirSync('./session', { recursive: true });
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
                setupComplete: true,
                usePairingCode: runtime.usePairingCode === true,
                pairingNumber: runtime.pairingNumber || null,
                allowedUsers: runtime.allowedUsers || []
            }, null, 2));
            console.log(`💾 Saved setup → ${SETTINGS_FILE}`);
        } catch (error) {
            console.error('⚠️ Could not save settings.json:', error.message);
        }
    }

    await connectToWhatsApp();
})();
