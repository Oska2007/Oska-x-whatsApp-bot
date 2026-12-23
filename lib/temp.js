import fs from 'node:fs';
import path from 'node:path';

export const TEMP_BASE_DIR = path.resolve(process.env.TEMP_DIR || './temp');
const INSTANCE_ID = String(
    process.env.pm_id !== undefined ? `pm2-${process.env.pm_id}` : `pid-${process.pid}`
).replace(/[^a-zA-Z0-9_-]/g, '_');

export const INSTANCE_TEMP_ROOT = path.join(TEMP_BASE_DIR, `instance-${INSTANCE_ID}`);
export const TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'downloads');
export const BAILEYS_TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'baileys-tmp');
export const CINESUBZ_TEMP_DIR = path.join(INSTANCE_TEMP_ROOT, 'chrome-tmp');
export const INSTANCE_OWNER_FILE = path.join(INSTANCE_TEMP_ROOT, '.owner.json');

// Set these before importing Baileys or modules that call os.tmpdir().
// Baileys/Node temp files use the isolated upload folder. Chrome profiles
// are created separately under CINESUBZ_TEMP_DIR so upload cleanup cannot
// delete a browser profile while a next episode is being prefetched.
process.env.TMPDIR = BAILEYS_TEMP_DIR;
process.env.TMP = BAILEYS_TEMP_DIR;
process.env.TEMP = BAILEYS_TEMP_DIR;

fs.mkdirSync(TEMP_DIR, { recursive: true });
fs.mkdirSync(BAILEYS_TEMP_DIR, { recursive: true });
fs.mkdirSync(CINESUBZ_TEMP_DIR, { recursive: true });
writeOwnerMarkerSync();

function writeOwnerMarkerSync() {
    const temporaryMarker = `${INSTANCE_OWNER_FILE}.${process.pid}.tmp`;
    const metadata = {
        pid: process.pid,
        instanceId: INSTANCE_ID,
        startedAt: new Date().toISOString(),
        workingDirectory: process.cwd()
    };
    fs.writeFileSync(temporaryMarker, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryMarker, INSTANCE_OWNER_FILE);
}

function isProcessAlive(pid) {
    const numericPid = Number(pid);
    if (!Number.isSafeInteger(numericPid) || numericPid <= 0) return false;
    try {
        process.kill(numericPid, 0);
        return true;
    } catch (error) {
        // EPERM means the process exists but is owned by another user.
        return error?.code === 'EPERM';
    }
}

/**
 * Kill only detached Chrome/Chromium process groups whose --user-data-dir is
 * inside the supplied bot-owned chrome-tmp directory. Chrome is started with
 * `detached: true`, so PM2 may not kill it when the Node process is hard-killed.
 * The exact profile path check prevents touching another app's browser.
 */
export function killChromeProcessesForInstanceRoot(instanceRoot) {
    if (process.platform !== 'linux') return 0;

    const chromeRoot = path.resolve(instanceRoot, 'chrome-tmp');
    const chromeRootPrefix = `${chromeRoot}${path.sep}`;
    let procEntries;
    try {
        procEntries = fs.readdirSync('/proc');
    } catch {
        return 0;
    }

    const processGroups = new Set();
    for (const entry of procEntries) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;

        let args;
        try {
            args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        } catch {
            continue;
        }
        if (!args.length) continue;

        const executable = path.basename(args[0]).toLowerCase();
        const looksLikeChrome = /chrome|chromium|msedge/.test(executable) ||
            args.some((arg) => /^(?:chrome|chromium|msedge)(?:$|[-_])/i.test(arg));
        if (!looksLikeChrome) continue;

        const userDataArg = args.find((arg) => arg.startsWith('--user-data-dir='));
        if (!userDataArg) continue;

        let profileDir;
        try {
            profileDir = path.resolve(userDataArg.slice('--user-data-dir='.length));
        } catch {
            continue;
        }
        if (!profileDir.startsWith(chromeRootPrefix)) continue;

        // /proc/<pid>/stat: after the final ')' are state, ppid, pgrp, ...
        try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            const tail = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
            const processGroup = Number(tail[2]);
            if (Number.isSafeInteger(processGroup) && processGroup > 1) {
                processGroups.add(processGroup);
            }
        } catch {
            // Fall back to the individual PID if the process disappears mid-scan.
            processGroups.add(pid);
        }
    }

    let killed = 0;
    for (const groupId of processGroups) {
        try {
            process.kill(-groupId, 'SIGKILL');
            killed += 1;
        } catch (groupError) {
            if (groupError?.code === 'ESRCH') continue;
            try {
                process.kill(groupId, 'SIGKILL');
                killed += 1;
            } catch {
                // A process may exit naturally between scanning and signalling.
            }
        }
    }
    return killed;
}

/** Remove every file/subdirectory inside a private temp folder, keeping its root. */
export async function clearDirectoryContents(directory) {
    await fs.promises.mkdir(directory, { recursive: true });
    const entries = await fs.promises.readdir(directory);

    for (const entry of entries) {
        const entryPath = path.join(directory, entry);
        await fs.promises.rm(entryPath, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 200
        });
    }
}

/** Clear and recreate only this PM2/process instance's temporary directories. */
export async function resetInstanceTempDirectory() {
    const killedChromeGroups = killChromeProcessesForInstanceRoot(INSTANCE_TEMP_ROOT);
    if (killedChromeGroups) {
        console.log(`[Cleanup] Stopped ${killedChromeGroups} orphan Chrome process group(s) from this bot instance.`);
    }
    await fs.promises.rm(INSTANCE_TEMP_ROOT, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200
    });
    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    await fs.promises.mkdir(BAILEYS_TEMP_DIR, { recursive: true });
    await fs.promises.mkdir(CINESUBZ_TEMP_DIR, { recursive: true });
    writeOwnerMarkerSync();
}

/**
 * Remove abandoned temp folders belonging to dead bot processes only.
 * Live PM2 instances are never touched. For older folders without an owner
 * marker, only the legacy `instance-pid-<pid>` form can be checked safely.
 * Unknown ownerless folders are deliberately preserved rather than risking
 * deletion of another still-running PM2 instance's active files.
 */
export async function cleanupStaleInstanceDirectories({
    baseDir = TEMP_BASE_DIR,
    activeRoot = INSTANCE_TEMP_ROOT
} = {}) {
    await fs.promises.mkdir(baseDir, { recursive: true });
    const entries = await fs.promises.readdir(baseDir, { withFileTypes: true });
    const removed = [];

    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('instance-')) continue;
        const candidate = path.join(baseDir, entry.name);
        if (path.resolve(candidate) === path.resolve(activeRoot)) continue;

        let owner = null;
        try {
            owner = JSON.parse(await fs.promises.readFile(path.join(candidate, '.owner.json'), 'utf8'));
        } catch {
            // Older releases had no owner marker. The previous non-PM2 folder
            // naming convention included the Node PID, which can be checked.
        }

        const legacyPidMatch = entry.name.match(/^instance-pid-(\d+)$/);
        const ownerPid = Number(owner?.pid || legacyPidMatch?.[1] || 0);
        if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) continue;
        if (isProcessAlive(ownerPid)) continue;

        try {
            const killedChromeGroups = killChromeProcessesForInstanceRoot(candidate);
            if (killedChromeGroups) {
                console.log(`[Cleanup] Stopped ${killedChromeGroups} orphan Chrome process group(s) from ${entry.name}.`);
            }
            await fs.promises.rm(candidate, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 200
            });
            removed.push(candidate);
        } catch (error) {
            console.warn(`[Cleanup] Could not remove stale temp folder ${candidate}: ${error.message}`);
        }
    }

    return removed;
}
