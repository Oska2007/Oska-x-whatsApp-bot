import os from 'os';
import fs from 'fs';
import path from 'path';
import axios from 'axios';

// Keep a little free disk space for the OS, logs and other VPS services.
// Downloads are streamed to disk; their size must NOT be limited by free RAM.
export const DEFAULT_DISK_RESERVE_BYTES = 256 * 1024 * 1024;

export function getDiskReserveBytes() {
    const configuredMb = Number.parseInt(process.env.MIN_FREE_DISK_MB || '256', 10);
    const safeMb = Number.isFinite(configuredMb) && configuredMb >= 64 ? configuredMb : 256;
    return safeMb * 1024 * 1024;
}

/** Return real free disk space for the filesystem containing `directory`. */
export async function getDiskSpaceInfo(directory = path.resolve('./temp')) {
    const resolvedDirectory = path.resolve(directory);
    await fs.promises.mkdir(resolvedDirectory, { recursive: true });

    if (typeof fs.promises.statfs !== 'function') {
        throw new Error('This Node.js version does not support filesystem space checks. Use Node.js 20 or newer.');
    }

    const [stats, directoryStats] = await Promise.all([
        fs.promises.statfs(resolvedDirectory),
        fs.promises.stat(resolvedDirectory)
    ]);
    const blockSize = Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * blockSize;
    const totalBytes = Number(stats.blocks) * blockSize;
    const reserveBytes = getDiskReserveBytes();

    return {
        directory: resolvedDirectory,
        deviceId: String(directoryStats.dev),
        freeBytes: Number.isFinite(freeBytes) ? freeBytes : 0,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
        reserveBytes,
        usableBytes: Math.max(0, freeBytes - reserveBytes)
    };
}

/** Swap is reported separately because os.freemem() only describes physical RAM. */
export function getSwapMemoryInfo() {
    try {
        const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
        const totalKb = Number(meminfo.match(/^SwapTotal:\s+(\d+)\s+kB$/m)?.[1] || 0);
        const freeKb = Number(meminfo.match(/^SwapFree:\s+(\d+)\s+kB$/m)?.[1] || 0);
        return {
            totalBytes: totalKb * 1024,
            freeBytes: freeKb * 1024,
            usedBytes: Math.max(0, (totalKb - freeKb) * 1024)
        };
    } catch {
        return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
    }
}

// Parse Content-Disposition safely (supports filename= and RFC 5987 filename*=).
export function parseContentDisposition(disposition) {
    if (!disposition) return null;

    const utf8Match = disposition.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
    if (utf8Match?.[1]) {
        try {
            return decodeURIComponent(utf8Match[1].trim());
        } catch {
            return utf8Match[1].trim();
        }
    }

    const match = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    return match?.[1]?.trim() || null;
}

export function cleanFileName(name) {
    if (!name) return 'downloaded_file';
    try {
        name = decodeURIComponent(name);
    } catch {}

    return String(name)
        .replace(/[\\/]/g, '_')
        .replace(/[\x00-\x1F\x7F]/g, '_')
        .replace(/\[?\s*cinesubz\.(?:com -|com|co|lk|net)\s*\]?/gi, '')
        .replace(/-\s*-/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180) || 'downloaded_file';
}

export function formatBytes(bytes, decimals = 2) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
    const i = Math.min(Math.floor(Math.log(value) / Math.log(k)), sizes.length - 1);
    return `${parseFloat((value / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

// Get metadata without buffering the actual media file into RAM.
export async function getFileMetaData(url) {
    let fileName = String(url).split('/').pop().split('?')[0] || 'downloaded_file';
    let fileSize = 'Unknown Size';
    let sizeInBytes = 0;
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    };

    try {
        const headRes = await axios.head(url, { headers, timeout: 15000, maxRedirects: 8 });
        const length = headRes.headers['content-length'];
        if (length && Number.isFinite(Number(length))) {
            sizeInBytes = Number(length);
            fileSize = formatBytes(sizeInBytes);
        }
        const parsedName = parseContentDisposition(headRes.headers['content-disposition']);
        if (parsedName) fileName = parsedName;
    } catch {
        // Some file hosts reject HEAD. Ask for byte 0 only; if Range is ignored,
        // destroy the response stream immediately instead of downloading it all.
        try {
            const rangeRes = await axios.get(url, {
                headers: { ...headers, Range: 'bytes=0-0' },
                responseType: 'stream',
                timeout: 15000,
                maxRedirects: 8
            });
            try {
                const contentRange = rangeRes.headers['content-range'];
                const total = contentRange?.split('/')[1];
                if (total && Number.isFinite(Number(total))) {
                    sizeInBytes = Number(total);
                    fileSize = formatBytes(sizeInBytes);
                } else {
                    const length = rangeRes.headers['content-length'];
                    // A valid 206 response to bytes=0-0 should normally be one byte.
                    if (rangeRes.status === 200 && length && Number(length) > 1) {
                        sizeInBytes = Number(length);
                        fileSize = formatBytes(sizeInBytes);
                    }
                }
                const parsedName = parseContentDisposition(rangeRes.headers['content-disposition']);
                if (parsedName) fileName = parsedName;
            } finally {
                rangeRes.data?.destroy?.();
            }
        } catch {}
    }

    return { fileName: cleanFileName(fileName), fileSize, sizeInBytes };
}

export function getDetailedOS() {
    const platform = os.platform();
    if (platform === 'win32') return 'Windows';
    if (platform === 'darwin') return 'macOS';

    if (process.env.PREFIX?.includes('com.termux')) return 'Android (Termux)';

    if (platform === 'linux') {
        let osName = 'Linux';
        try {
            if (fs.existsSync('/etc/os-release')) {
                const osRelease = fs.readFileSync('/etc/os-release', 'utf8');
                const match = osRelease.match(/^PRETTY_NAME="(.*)"$/m) || osRelease.match(/^NAME="(.*)"$/m);
                if (match?.[1]) osName = match[1].replace(/["']/g, '');
            }
        } catch {
            osName = 'Linux (Generic)';
        }

        let cloudEnv = '';
        if (process.env.HEROKU_APP_ID || process.env.DYNO) cloudEnv = ' [Heroku]';
        else if (process.env.KOYEB_SERVICE_ID) cloudEnv = ' [Koyeb]';
        else if (process.env.RENDER_SERVICE_ID) cloudEnv = ' [Render]';
        else if (process.env.RAILWAY_SERVICE_ID) cloudEnv = ' [Railway]';
        else if (fs.existsSync('/.dockerenv')) cloudEnv = ' [Docker Container]';

        return `${osName}${cloudEnv}`;
    }

    return platform;
}
