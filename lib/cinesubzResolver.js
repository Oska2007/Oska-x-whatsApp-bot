import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import WebSocket from 'ws';
import {
    CINESUBZ_USER_AGENT,
    fetchCineSubzPage,
    mapDownloadPageToDriveUrl
} from './cinesubz.js';
import { isShuttingDown } from './downloader.js';
import { CINESUBZ_TEMP_DIR } from './temp.js';

const LAUNCH_TIMEOUT_MS = 30_000;
const PAGE_READY_TIMEOUT_MS = Math.max(45_000, Number.parseInt(process.env.CINESUBZ_PAGE_READY_TIMEOUT_MS || '80000', 10) || 80_000);
const FINAL_URL_TIMEOUT_MS = Math.max(30_000, Number.parseInt(process.env.CINESUBZ_FINAL_URL_TIMEOUT_MS || '75000', 10) || 75_000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const INIT_SCRIPT = [
    // CineSubz checks a few obvious automation markers before it asks its API
    // for the signed file URL. Keep the headless browser indistinguishable
    // from a regular browser for those checks.
    `Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });`,
    `console.debug = function () {};`,
    `window.DisableDevtool = function () { return { on: function () {}, off: function () {} }; };`,
    `window.disableDevtool = window.DisableDevtool;`,
    // The final URL is opened in a new tab by the site. Capture it instead so
    // Chrome never starts downloading the file that the bot is about to fetch.
    `window.__opened = []; window.open = function (...args) { window.__opened.push(args.map(String)); return { closed: false, close() {}, focus() {} }; };`
].join('\n');

const BLOCKED_URL_PATTERNS = [
    '*.mp4*',
    '*.mkv*',
    '*.zip*',
    '*.m3u8*',
    '*disable-devtool*',
    '*llvpn.com*',
    '*rtmark.net*',
    '*luugy.com*',
    '*hai8g.com*'
];

const PAGE_STATE_EXPRESSION = `(() => {
    const buttons = [...document.querySelectorAll('#dl-links .direct-download')].map((button, index) => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return {
            index,
            id: button.id,
            text: (button.innerText || '').trim(),
            width: rect.width,
            height: rect.height,
            visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        };
    });
    return {
        href: location.href,
        title: document.title,
        ready: document.readyState,
        body: (document.body ? document.body.innerText : '').slice(0, 2500),
        buttons
    };
})()`;

export function findChromeExecutable() {
    const configured = process.env.CHROME_PATH || process.env.CHROME_BIN;
    if (configured) {
        if (fs.existsSync(configured)) return configured;
        throw new Error(`CHROME_PATH is set but no browser exists at: ${configured}`);
    }

    const candidates = process.platform === 'win32'
        ? [
            path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
        ]
        : process.platform === 'darwin'
            ? [
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                '/Applications/Chromium.app/Contents/MacOS/Chromium',
                '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
            ]
            : [
                '/usr/bin/google-chrome',
                '/usr/bin/google-chrome-stable',
                '/usr/bin/chromium',
                '/usr/bin/chromium-browser',
                '/snap/bin/chromium',
                '/usr/bin/microsoft-edge',
                '/usr/bin/microsoft-edge-stable'
            ];

    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }

    throw new Error(
        'Chrome/Chromium was not found. Install it or set CHROME_PATH to the browser executable.'
    );
}

function killProcessTree(pid) {
    if (!pid) return;

    try {
        if (process.platform === 'win32') {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true
            });
        } else {
            try {
                process.kill(-pid, 'SIGKILL');
            } catch {
                process.kill(pid, 'SIGKILL');
            }
        }
    } catch {
        // The process may already have exited.
    }
}

/**
 * Minimal Chrome DevTools Protocol client. It owns one headless tab and is
 * intentionally free of Playwright/Puppeteer so only `ws` is needed.
 */
export class CineSubzBrowser {
    constructor() {
        this._chrome = null;
        this._ws = null;
        this._profileDir = null;
        this._chromeLogFd = null;
        this._pending = new Map();
        this._nextId = 1;
        this._requests = new Map();
        this._requestTypes = new Map();
        this._acceptFinalUrl = false;
        this._finalUrl = null;
        this._lastException = null;
        this._lock = Promise.resolve();
        this._closed = false;
        this._debug = process.env.DEBUG_CINESUBZ === '1';
    }

    /**
     * Resolve a drive3.csplayer2.space page to its short-lived signed file URL.
     * Calls are serialised because a single browser tab is reused.
     */
    resolveDriveUrl(driveUrl) {
        const run = this._lock.then(
            () => this._resolveDriveUrl(driveUrl),
            () => this._resolveDriveUrl(driveUrl)
        );
        this._lock = run.catch(() => {});
        return run;
    }

    async _resolveDriveUrl(driveUrl) {
        if (this._closed) throw new Error('The CineSubz resolver has already been closed.');
        await this._ensureStarted();

        this._acceptFinalUrl = false;
        this._finalUrl = null;
        this._lastException = null;
        this._requests.clear();
        this._requestTypes.clear();

        let navigateResult;
        try {
            navigateResult = await this._send('Page.navigate', { url: driveUrl });
        } catch (error) {
            throw new Error(`Could not open the CineSubz download page: ${error.message}`);
        }

        if (navigateResult?.errorText) {
            throw new Error(`Could not open the CineSubz download page: ${navigateResult.errorText}`);
        }

        const readyDeadline = Date.now() + PAGE_READY_TIMEOUT_MS;
        let state = null;

        while (Date.now() < readyDeadline) {
            if (this._closed || isShuttingDown()) throw new Error('CineSubz job cancelled because the bot is restarting.');
            await sleep(350);

            let nextState;
            try {
                nextState = await this._evaluate(PAGE_STATE_EXPRESSION);
            } catch {
                // Execution context can briefly disappear during navigation.
                continue;
            }

            if (!nextState || typeof nextState !== 'object') continue;
            state = nextState;

            if (/Access denied\s*\(\d+\)/i.test(state.body || '')) {
                throw new Error('CineSubz refused the headless browser (Access denied).');
            }

            if (Array.isArray(state.buttons) && state.buttons.some((button) => button.visible)) {
                break;
            }
        }

        if (!state || !Array.isArray(state.buttons) || !state.buttons.some((button) => button.visible)) {
            const snippet = String(state?.body || '').replace(/\s+/g, ' ').slice(0, 240);
            const detail = snippet ? ` Page said: "${snippet}"` : '';
            throw new Error(`The direct download button did not appear in time.${detail}`);
        }

        // Buttons are inserted just before their click handlers finish attaching.
        // Give the page a moment to settle, then refresh the layout snapshot.
        await sleep(900);
        try {
            state = await this._evaluate(PAGE_STATE_EXPRESSION);
        } catch {
            // Keep the previous snapshot if the page is still settling.
        }

        const visibleButtons = state.buttons
            .filter((button) => button.visible)
            .sort((a, b) => (b.width * b.height) - (a.width * a.height));
        const serverOneButtons = visibleButtons.filter((button) => /server\s*1/i.test(button.text));

        // Prefer a full-sized Server 1 button. The page also has a few tiny
        // honeypot-style buttons, so choose the largest visible button.
        const targetButton = serverOneButtons[0] || visibleButtons[0];

        if (!targetButton) {
            throw new Error('No visible direct download button was found.');
        }

        if (this._debug) {
            console.log('[CineSubz:browser] page:', state.href.slice(0, 120));
            console.log('[CineSubz:browser] buttons:', state.buttons.map((button) => ({
                index: button.index,
                text: button.text,
                visible: button.visible,
                width: Math.round(button.width),
                height: Math.round(button.height)
            })));
            console.log('[CineSubz:browser] target:', targetButton);
        }

        await this._evaluate(`(() => {
            const button = document.querySelectorAll('#dl-links .direct-download')[${targetButton.index}];
            if (button) button.scrollIntoView({ block: 'center' });
            return true;
        })()`);
        await sleep(250);

        const point = await this._evaluate(`(() => {
            const button = document.querySelectorAll('#dl-links .direct-download')[${targetButton.index}];
            if (!button) return null;
            const rect = button.getBoundingClientRect();
            return {
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2,
                width: rect.width,
                height: rect.height
            };
        })()`);

        if (!point || point.width <= 0 || point.height <= 0) {
            throw new Error('The direct download button could not be located on screen.');
        }
        if (this._debug) console.log('[CineSubz:browser] click point:', point);

        // Start watching network requests before clicking. The click itself must
        // be a trusted (CDP-generated) mouse event: the page checks isTrusted.
        await this._evaluate('window.__opened = []; true');
        this._finalUrl = null;
        this._acceptFinalUrl = true;

        try {
            await this._send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
            await sleep(80);
            await this._send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: point.x,
                y: point.y,
                button: 'left',
                clickCount: 1
            });
            await sleep(80);
            await this._send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: point.x,
                y: point.y,
                button: 'left',
                clickCount: 1
            });

            const finalDeadline = Date.now() + FINAL_URL_TIMEOUT_MS;
            while (Date.now() < finalDeadline) {
                if (this._closed || isShuttingDown()) throw new Error('CineSubz job cancelled because the bot is restarting.');
                if (this._finalUrl) return this._finalUrl;

                let opened;
                try {
                    opened = await this._evaluate('window.__opened || []');
                } catch {
                    opened = [];
                }

                if (Array.isArray(opened)) {
                    for (const args of opened) {
                        for (const value of args || []) {
                            if (typeof value === 'string' && this._isFinalCandidate(value, 'Document', true)) {
                                return value;
                            }
                        }
                    }
                }

                await sleep(300);
            }

            let pageText = '';
            try {
                pageText = await this._evaluate('(document.body ? document.body.innerText : "").slice(0, 1000)');
            } catch {
                // Ignore and report the timeout below.
            }

            if (/automated|bot browser|Automated/i.test(pageText || '')) {
                throw new Error('CineSubz rejected the download request as automated.');
            }

            const extra = this._lastException ? ` Last page error: ${this._lastException}` : '';
            if (this._debug) {
                console.log('[CineSubz:browser] timeout body:', pageText.replace(/\s+/g, ' ').slice(0, 500));
                console.log('[CineSubz:browser] recent requests:', [...this._requests.values()].slice(-12).map((value) => value.slice(0, 260)));
            }
            throw new Error(`CineSubz did not return the final download URL in time.${extra}`);
        } finally {
            this._acceptFinalUrl = false;
        }
    }

    _isFinalCandidate(rawUrl, requestType, allowOpaqueDocument = false) {
        if (!this._acceptFinalUrl || typeof rawUrl !== 'string') return false;

        let url;
        try {
            url = new URL(rawUrl);
        } catch {
            return false;
        }

        if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;

        const hostname = url.hostname.toLowerCase();
        const excludedHosts = [
            'csplayer2.space',
            'cinesubz.net',
            'cinesubz.lk',
            'hai8g.com',
            'llvpn.com',
            'rtmark.net',
            'luugy.com',
            'cloudflareinsights.com',
            'jsdelivr.net',
            'cdnjs.cloudflare.com',
            'googleapis.com',
            'gstatic.com'
        ];

        if (excludedHosts.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
            return false;
        }

        const knownFileExtension = /\.(?:mp4|mkv|mov|m4v|avi|webm|zip|rar|7z|srt)$/i.test(url.pathname);
        const queryExtension = String(url.searchParams.get('ext') || '').toLowerCase();
        const queryFilename = String(url.searchParams.get('filename') || url.searchParams.get('file') || '').toLowerCase();
        const fileQuery = ['mp4', 'mkv', 'mov', 'm4v', 'avi', 'webm'].includes(queryExtension) ||
            /\.(?:mp4|mkv|mov|m4v|avi|webm)(?:$|[?#])/i.test(queryFilename);
        const storageHost = hostname.endsWith('.r2.cloudflarestorage.com') || hostname.endsWith('.r2.dev');
        if (knownFileExtension || fileQuery || storageHost) return true;

        // Do not accept arbitrary external Document network requests as final
        // URLs. An opaque URL is only accepted when it came from the page's
        // explicit window.open() call; the downloader then verifies its bytes
        // are a real video before it can be sent to WhatsApp.
        return allowOpaqueDocument && ['Document', 'Fetch', 'XHR', 'Media'].includes(requestType);
    }

    _isMediaResponseCandidate(rawUrl, requestType, response = {}) {
        if (!rawUrl || !response || Number(response.status || 0) < 200 || Number(response.status || 0) >= 400) return false;
        const headers = response.headers || {};
        const contentTypeEntry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type');
        const dispositionEntry = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-disposition');
        const contentType = String(contentTypeEntry?.[1] || '').split(';')[0].trim().toLowerCase();
        const disposition = String(dispositionEntry?.[1] || '').toLowerCase();
        const mediaLike = contentType.startsWith('video/') ||
            ['application/octet-stream', 'application/x-download', 'application/download', 'binary/octet-stream'].includes(contentType) ||
            /attachment\s*;/i.test(disposition);
        if (!mediaLike || /(?:text\/html|xhtml|json|text\/plain|xml)/i.test(contentType)) return false;
        // Opaque URLs are only admitted after Chrome has observed a successful
        // file-like response. The downloader independently verifies the actual
        // file signature before it can be sent to a WhatsApp recipient.
        return this._isFinalCandidate(rawUrl, requestType, true);
    }

    async _ensureStarted() {
        if (this._ws && this._ws.readyState === WebSocket.OPEN && this._chrome && this._chrome.exitCode === null) {
            return;
        }

        if (this._ws || this._chrome) this._disposeProcess();

        const executablePath = findChromeExecutable();
        const profileDir = fs.mkdtempSync(path.join(CINESUBZ_TEMP_DIR, 'oska-cinesubz-'));
        // Safety fallback: even if a Chromium build does not support the CDP
        // download-deny command, its profile preference keeps downloads inside
        // this disposable profile rather than the user's shared ~/Downloads.
        const chromeDefaultProfileDir = path.join(profileDir, 'Default');
        const chromeDownloadDir = path.join(profileDir, 'managed-downloads');
        fs.mkdirSync(chromeDefaultProfileDir, { recursive: true });
        fs.mkdirSync(chromeDownloadDir, { recursive: true });
        fs.writeFileSync(
            path.join(chromeDefaultProfileDir, 'Preferences'),
            JSON.stringify({
                download: {
                    default_directory: chromeDownloadDir,
                    prompt_for_download: false,
                    directory_upgrade: true
                }
            }),
            { mode: 0o600 }
        );
        const logPath = path.join(profileDir, 'chrome.log');
        const logFd = fs.openSync(logPath, 'w');
        const args = [
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-sync',
            // Keep transient browser cache bounded on small VPS disks.
            '--disk-cache-size=16777216',
            '--media-cache-size=8388608',
            '--mute-audio',
            '--disable-blink-features=AutomationControlled',
            '--window-size=1280,900',
            '--remote-debugging-port=0',
            `--user-data-dir=${profileDir}`,
            'about:blank'
        ];

        if (process.env.CHROME_NO_SANDBOX === '1') args.unshift('--no-sandbox');

        const chrome = spawn(executablePath, args, {
            stdio: ['ignore', logFd, logFd],
            windowsHide: true,
            detached: process.platform !== 'win32',
            // Chrome must keep all of its own scratch files outside the
            // Baileys upload temp folder, which is cleared after send attempts.
            env: {
                ...process.env,
                TMPDIR: CINESUBZ_TEMP_DIR,
                TMP: CINESUBZ_TEMP_DIR,
                TEMP: CINESUBZ_TEMP_DIR
            }
        });
        let spawnError = null;
        chrome.on('error', (error) => {
            spawnError = error;
        });

        this._chrome = chrome;
        this._profileDir = profileDir;
        this._chromeLogFd = logFd;
        this._pending = new Map();
        this._requests = new Map();
        this._nextId = 1;

        try {
            const portFile = path.join(profileDir, 'DevToolsActivePort');
            const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
            let port;

            while (Date.now() < deadline) {
                if (this._closed || isShuttingDown()) throw new Error('CineSubz browser startup cancelled.');
                if (spawnError) {
                    throw new Error(`Chrome could not be started: ${spawnError.message}`);
                }
                if (chrome.exitCode !== null) {
                    const tail = fs.readFileSync(logPath, 'utf8').slice(-1000).replace(/\s+/g, ' ');
                    throw new Error(`Chrome exited before it was ready (code ${chrome.exitCode}). ${tail}`);
                }

                try {
                    const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
                    if (lines[0]) {
                        port = Number(lines[0]);
                        break;
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
                }

                await sleep(100);
            }

            if (!port) throw new Error('Chrome did not open its debugging port in time.');

            let targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            let target = targets.find((entry) => entry.type === 'page');

            if (!target) {
                target = await (
                    await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })
                ).json();
            }

            if (!target?.webSocketDebuggerUrl) {
                throw new Error('Chrome did not expose a controllable page.');
            }

            const ws = new WebSocket(target.webSocketDebuggerUrl);
            this._ws = ws;

            ws.on('message', (raw) => {
                if (this._ws === ws) this._handleSocketMessage(raw);
            });
            ws.on('close', () => {
                if (this._ws === ws) this._handleSocketClosed();
            });
            ws.on('error', () => {});

            await new Promise((resolve, reject) => {
                ws.once('open', resolve);
                ws.once('error', reject);
            });

            await this._configurePage();
        } catch (error) {
            this._disposeProcess();
            throw new Error(`Could not start the CineSubz headless browser: ${error.message}`);
        }
    }

    async _configurePage() {
        await this._send('Page.enable');
        await this._send('Network.enable');
        await this._send('Runtime.enable');

        // This resolver only needs to observe the final signed URL; it must
        // never download the video itself. Older builds could let Chrome write
        // media into the Linux default ~/Downloads folder, outside our temp root.
        // Deny browser downloads at the CDP layer, with a Page-domain fallback
        // for older Chromium builds.
        try {
            await this._send('Browser.setDownloadBehavior', { behavior: 'deny' });
        } catch (browserError) {
            try {
                await this._send('Page.setDownloadBehavior', { behavior: 'deny' });
            } catch (pageError) {
                console.warn(
                    '[CineSubz:browser] Could not enforce download denial; ' +
                    `Browser CDP: ${browserError.message}; Page CDP: ${pageError.message}`
                );
            }
        }
        // Keep the browser cache on: the same crypto/protobuf libraries are
        // loaded for every episode, and caching them saves several seconds
        // per episode on the site's slow CDN.
        await this._send('Network.setCacheDisabled', { cacheDisabled: false });
        await this._send('Network.setUserAgentOverride', {
            userAgent: CINESUBZ_USER_AGENT,
            acceptLanguage: 'en-US,en;q=0.9',
            platform: 'Win32',
            userAgentMetadata: {
                brands: [{ brand: 'Chromium', version: '131' }, { brand: 'Not_A Brand', version: '24' }],
                fullVersionList: [
                    { brand: 'Chromium', version: '131.0.0.0' },
                    { brand: 'Not_A Brand', version: '24.0.0.0' }
                ],
                fullVersion: '131.0.0.0',
                platform: 'Windows',
                platformVersion: '10.0.0',
                architecture: 'x86',
                model: '',
                mobile: false,
                bitness: '64',
                wow64: false
            }
        });
        await this._send('Network.setExtraHTTPHeaders', {
            headers: { Referer: 'https://cinesubz.net/' }
        });
        await this._send('Network.setBlockedURLs', { urls: BLOCKED_URL_PATTERNS });
        await this._send('Page.addScriptToEvaluateOnNewDocument', { source: INIT_SCRIPT });
    }

    _send(method, params = {}) {
        if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('The headless browser is not connected.'));
        }

        const id = this._nextId++;

        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject });
            this._ws.send(JSON.stringify({ id, method, params }), (error) => {
                if (error) {
                    this._pending.delete(id);
                    reject(error);
                }
            });
        });
    }

    async _evaluate(expression) {
        const result = await this._send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true
        });

        if (result.exceptionDetails) {
            throw new Error(
                result.exceptionDetails.text
                || result.exceptionDetails.exception?.description
                || 'Page evaluation failed.'
            );
        }

        return result.result?.value;
    }

    _handleSocketMessage(raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return;
        }

        if (message.id) {
            const entry = this._pending.get(message.id);
            if (!entry) return;
            this._pending.delete(message.id);
            if (message.error) entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
            else entry.resolve(message.result);
            return;
        }

        const { method, params } = message;

        if (method === 'Network.requestWillBeSent') {
            const { requestId, request, type } = params;
            this._requests.set(requestId, request.url);
            this._requestTypes.set(requestId, type);
            if (this._debug && this._acceptFinalUrl && (type === 'Document' || type === 'Fetch' || type === 'XHR')) {
                console.log(
                    '[CineSubz:browser] request:',
                    type,
                    this._isFinalCandidate(request.url, type) ? 'CANDIDATE' : '-',
                    request.url.slice(0, 260)
                );
            }
            if (this._acceptFinalUrl && this._isFinalCandidate(request.url, type)) {
                this._finalUrl = request.url;
            }
        } else if (method === 'Network.responseReceived') {
            const { requestId, response, type } = params;
            const requestUrl = response?.url || this._requests.get(requestId);
            const requestType = type || this._requestTypes.get(requestId);
            if (this._acceptFinalUrl && this._isMediaResponseCandidate(requestUrl, requestType, response)) {
                this._finalUrl = requestUrl;
                if (this._debug) {
                    console.log('[CineSubz:browser] media response candidate:', response?.status, requestType, requestUrl.slice(0, 260));
                }
            }
        } else if (method === 'Runtime.exceptionThrown') {
            const details = params.exceptionDetails;
            this._lastException = String(details?.exception?.description || details?.text || '').slice(0, 300);
        }
    }

    _handleSocketClosed() {
        for (const { reject } of this._pending.values()) {
            reject(new Error('The headless browser connection was closed.'));
        }
        this._pending.clear();
        this._ws = null;
    }

    _disposeProcess() {
        const ws = this._ws;
        const chrome = this._chrome;
        const fd = this._chromeLogFd;
        const profileDir = this._profileDir;

        this._ws = null;
        this._chrome = null;
        this._chromeLogFd = null;
        this._profileDir = null;

        try { ws?.close(); } catch {}
        try { ws?.terminate?.(); } catch {}

        for (const { reject } of this._pending.values()) {
            reject(new Error('The headless browser was stopped.'));
        }
        this._pending.clear();

        if (chrome && chrome.exitCode === null) killProcessTree(chrome.pid);
        try { if (fd !== null) fs.closeSync(fd); } catch {}

        if (profileDir) {
            try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 2 }); } catch {}
        }
    }

    async close() {
        this._closed = true;
        await this._lock.catch(() => {});
        this._disposeProcess();
    }

    /** Best-effort synchronous cleanup for process 'exit'. */
    killSync() {
        this._closed = true;
        this._disposeProcess();
    }
}

let browserInstance = null;

function getBrowser() {
    if (!browserInstance) browserInstance = new CineSubzBrowser();
    return browserInstance;
}

/**
 * Complete the download flow for one quality button:
 *   zt-links / api download page -> drive3 page -> signed R2 file URL.
 */
export async function resolveCineSubzFinalUrl(downloadPageUrl, options = {}) {
    const attempts = Math.max(1, Math.min(4, Number.parseInt(
        options.retries ?? process.env.CINESUBZ_RESOLVE_ATTEMPTS ?? '3', 10
    ) || 3));
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        if (isShuttingDown()) throw new Error('CineSubz job cancelled because the bot is restarting.');
        try {
            const html = await fetchCineSubzPage(downloadPageUrl, { retries: 2 });
            if (isShuttingDown()) throw new Error('CineSubz job cancelled because the bot is restarting.');
            const driveUrl = mapDownloadPageToDriveUrl(html, downloadPageUrl);
            if (isShuttingDown()) throw new Error('CineSubz job cancelled because the bot is restarting.');
            const result = await getBrowser().resolveDriveUrl(driveUrl);
            if (!/^https?:\/\//i.test(result)) throw new Error('The browser returned an invalid final download URL.');
            return result;
        } catch (error) {
            lastError = error;
            if (isShuttingDown() || /cancelled because the bot is restarting/i.test(error?.message || '')) {
                throw error;
            }

            // A timed-out/failed browser tab can retain a broken navigation
            // state. Dispose of it before retrying so the next attempt gets a
            // clean Chrome process, fresh profile and clean network listeners.
            abortCineSubzResolver();
            if (attempt < attempts) {
                const delayMs = Math.min(8_000, 1_000 * (2 ** (attempt - 1)));
                console.warn(`[CineSubz] final URL resolution attempt ${attempt}/${attempts} failed: ${error?.message || error}. Retrying in ${delayMs}ms.`);
                await sleep(delayMs);
            }
        }
    }

    throw new Error(`Could not resolve the final CineSubz download URL after ${attempts} attempts: ${lastError?.message || lastError || 'unknown error'}`);
}

/** Immediately terminate Chrome and reject in-flight CDP requests on restart. */
export function abortCineSubzResolver() {
    if (browserInstance) {
        browserInstance.killSync();
        browserInstance = null;
    }
}

export async function closeCineSubzResolver() {
    if (browserInstance) {
        await browserInstance.close();
        browserInstance = null;
    }
}

process.once('exit', () => {
    try { browserInstance?.killSync(); } catch {}
});
