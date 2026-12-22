import fs from 'node:fs';
import path from 'node:path';

async function measureDirectory(directory) {
    let bytes = 0;
    let files = 0;
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        try {
            const stats = await fs.promises.lstat(fullPath);
            if (stats.isDirectory()) {
                const nested = await measureDirectory(fullPath);
                bytes += nested.bytes;
                files += nested.files;
            } else {
                bytes += stats.size;
                files += 1;
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }

    return { bytes, files };
}

/**
 * Remove every item directly inside a directory owned by this bot instance.
 * Symlinks are unlinked (not followed); nested files/directories are removed.
 */
export async function clearDirectoryContents(directory) {
    const resolved = path.resolve(directory);
    await fs.promises.mkdir(resolved, { recursive: true });
    const before = await measureDirectory(resolved);
    const entries = await fs.promises.readdir(resolved);
    const errors = [];

    for (const name of entries) {
        const target = path.join(resolved, name);
        try {
            await fs.promises.rm(target, {
                recursive: true,
                force: true,
                maxRetries: 8,
                retryDelay: 250
            });
        } catch (error) {
            errors.push({ path: target, error: error.message || String(error) });
        }
    }

    const remainingEntries = await fs.promises.readdir(resolved);
    const after = await measureDirectory(resolved);

    return {
        filesRemoved: Math.max(0, before.files - after.files),
        bytesFreed: Math.max(0, before.bytes - after.bytes),
        remaining: remainingEntries.length,
        errors
    };
}
