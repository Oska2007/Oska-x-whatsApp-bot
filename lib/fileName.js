/**
 * WhatsApp's document filename is metadata, separate from the media bytes.
 * Some clients/versions have trouble handling non-ASCII filename metadata.
 * Keep the original Unicode name inside the bot for logs/status, but use a
 * conservative ASCII-only name in the outgoing WhatsApp document message.
 */
export function makeWhatsAppUploadFileName(fileName, fallbackExtension = '') {
    const original = String(fileName || 'downloaded_file')
        .replace(/[\\/]/g, '_')
        .replace(/[\x00-\x1F\x7F]/g, '_')
        .trim() || 'downloaded_file';

    const extensionMatch = original.match(/\.([a-z0-9]{1,8})$/i);
    const extension = String(extensionMatch?.[1] || fallbackExtension || '')
        .replace(/[^a-z0-9]/gi, '')
        .toLowerCase()
        .slice(0, 8);
    const stem = extensionMatch
        ? original.slice(0, -extensionMatch[0].length)
        : original;

    // NFKD helps with accented Latin characters. Sinhala and other scripts do
    // not transliterate through Unicode normalization, so remove non-ASCII
    // code points rather than percent-encoding them in the WhatsApp metadata.
    let asciiStem = stem.normalize('NFKD')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/[^A-Za-z0-9 ._()\[\]-]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[ ._-]+|[ ._-]+$/g, '')
        .replace(/[. ]{2,}/g, ' ')
        .slice(0, 120)
        .trim();

    if (!asciiStem) asciiStem = 'CineSubz-Video';
    else if (!/[A-Za-z]/.test(asciiStem)) asciiStem = `CineSubz-${asciiStem}`;

    return extension ? `${asciiStem}.${extension}` : asciiStem;
}
