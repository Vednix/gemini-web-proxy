import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ensurePrivateDir, writeSecretFile } from './env.mjs';

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
};

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const SAFE_ID_RE = /^[A-Za-z0-9_.-]+$/;

export class MediaStore {
  constructor(mediaDir) {
    this.mediaDir = mediaDir;
  }

  saveBuffer(buffer, mimeType = 'image/png', prefix = 'media') {
    ensurePrivateDir(this.mediaDir);
    const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[cleanMime] || 'bin';
    const id = `${prefix}_${crypto.randomBytes(8).toString('hex')}.${ext}`;
    const filePath = path.join(this.mediaDir, id);
    writeSecretFile(filePath, buffer);
    return {
      id,
      mimeType: cleanMime,
      size: buffer.length,
      filePath,
    };
  }

  readMedia(id) {
    if (!id || !SAFE_ID_RE.test(id) || id.includes('..')) {
      return null;
    }
    const filePath = path.join(this.mediaDir, id);
    if (!existsSync(filePath)) return null;
    const ext = path.extname(id).toLowerCase();
    const buffer = readFileSync(filePath);
    return {
      id,
      mimeType: EXT_TO_MIME[ext] || 'application/octet-stream',
      buffer,
    };
  }
}
