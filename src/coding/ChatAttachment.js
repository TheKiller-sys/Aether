import path from 'path';
import { randomUUID } from 'crypto';
import { tuning } from '../config/tuning.js';
import { writeFileSafeBinary } from './sandbox.js';

const MIME_EXT = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico',
});

function _maxBytes() {
    const attachmentLimit = Number(tuning('media.chat.maxAttachmentBytes', 10485760)) || 10485760;
    const mediaLimit = Number(tuning('media.maxBytes', 26214400)) || 26214400;
    return Math.min(attachmentLimit, mediaLimit);
}

function _matchesMime(buffer, mime) {
    if (mime === 'image/png') {
        return buffer.length >= 8 && buffer.subarray(0, 8).equals(
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        );
    }
    if (mime === 'image/jpeg') {
        return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    if (mime === 'image/webp') {
        return buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF'
            && buffer.toString('ascii', 8, 12) === 'WEBP';
    }
    if (mime === 'image/gif') {
        const signature = buffer.toString('ascii', 0, 6);
        return signature === 'GIF87a' || signature === 'GIF89a';
    }
    if (mime === 'image/avif') {
        return buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp'
            && /avif|avis/.test(buffer.toString('ascii', 8, 32));
    }
    if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
        return buffer.length >= 6 && buffer[0] === 0 && buffer[1] === 0
            && buffer[2] === 1 && buffer[3] === 0;
    }
    return false;
}

function _detectMime(buffer) {
    for (const candidate of Object.keys(MIME_EXT)) {
        if (_matchesMime(buffer, candidate)) return candidate;
    }
    return 'desconocida';
}

export function normalizeChatAttachments(input) {
    if (input == null) return [];
    if (!Array.isArray(input)) {
        throw new Error('attachments debe ser un array');
    }
    const max = Math.max(1, Number(tuning('media.chat.maxAttachments', 6)) || 6);
    if (input.length > max) {
        throw new Error(`máximo ${max} imágenes por mensaje`);
    }
    const maxBytes = _maxBytes();
    const out = [];
    for (const item of input) {
        const rawName = String(item?.name || 'imagen')
            .replace(/[^\w.\-]+/g, '-').slice(0, 80) || 'imagen';
        const mime = String(item?.mime || '').toLowerCase();
        const ext = MIME_EXT[mime];
        if (!ext) throw new Error(`mime de imagen no soportado: ${mime}`);
        const dataBase64 = String(item?.dataBase64 || item?.dataUrl?.split(',')[1] || '');
        if (!dataBase64 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(dataBase64)) {
            throw new Error(`base64 inválido para ${rawName}`);
        }
        const buffer = Buffer.from(dataBase64, 'base64');
        if (buffer.length === 0) throw new Error(`base64 vacío para ${rawName}`);
        if (buffer.length > maxBytes) {
            throw new Error(`${rawName}: ${buffer.length}B > ${maxBytes}B`);
        }
        if (!_matchesMime(buffer, mime)) {
            throw new Error(
                `el contenido de ${rawName} no coincide con ${mime} (firma detectada: ${_detectMime(buffer)})`
            );
        }
        out.push({ name: rawName, mime, ext, buffer, dataBase64 });
    }
    return out;
}

export function saveChatAttachments({ attachments, destDir = null } = {}) {
    const normalized = normalizeChatAttachments(attachments);
    const dir = String(destDir || tuning('media.chat.attachmentDir', 'public/assets/media'))
        .replace(/\\/g, '/');
    const saved = [];
    const errors = [];
    for (const attachment of normalized) {
        try {
            const stem = path.basename(attachment.name, path.extname(attachment.name))
                .replace(/[^\w\-]+/g, '-')
                .slice(0, 40) || 'img';
            const rel = path.posix.join(
                dir,
                `chat-${Date.now()}-${randomUUID()}-${stem}.${attachment.ext}`
            );
            const written = writeFileSafeBinary(rel, attachment.buffer, {
                overwrite: false,
                maxBytes: _maxBytes(),
            });
            saved.push({
                name: attachment.name,
                mime: attachment.mime,
                bytes: written.bytes,
                path: written.rel.replace(/\\/g, '/'),
                dataUrl: `data:${attachment.mime};base64,${attachment.dataBase64}`,
            });
        } catch (err) {
            errors.push({ name: attachment.name, error: err.message });
        }
    }
    return { saved, errors };
}

export const chatAttachment = { normalizeChatAttachments, saveChatAttachments };
