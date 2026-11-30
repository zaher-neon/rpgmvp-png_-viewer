// RPG Maker MV / MZ asset encryption.
//
// Encrypted file layout:
//   bytes 0..15   fake header  "RPGMV\0\0\0\0\x03\x01\0\0\0\0\0"
//   bytes 16..31  first 16 bytes of the real file, XORed with the 16-byte key
//   bytes 32..    rest of the real file, untouched
//
// A PNG always starts with the same 16 bytes, so images can be restored
// without the key, and the key itself can be recovered from any image.

export const PNG_HEADER = Uint8Array.of(
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
);
const SIGNATURE = [0x52, 0x50, 0x47, 0x4d, 0x56]; // "RPGMV"
export const HEAD_LEN = 40; // header + encrypted block + PNG width/height

const TYPES = {
  rpgmvp: { kind: 'image', ext: 'png', mime: 'image/png' },
  png_: { kind: 'image', ext: 'png', mime: 'image/png' },
  rpgmvo: { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' },
  ogg_: { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' },
  rpgmvm: { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' },
  m4a_: { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' },
};

// Unencrypted media found in game folders, shown as-is.
const PLAIN = {
  png: { kind: 'image', mime: 'image/png' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  webp: { kind: 'image', mime: 'image/webp' },
  gif: { kind: 'image', mime: 'image/gif' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
};

export function typeOf(name) {
  const m = /\.(rpgmvp|png_|rpgmvo|ogg_|rpgmvm|m4a_)$/i.exec(name);
  if (m) return { ...TYPES[m[1].toLowerCase()], encExt: m[1].toLowerCase(), plain: false };
  const p = /\.([a-z0-9]+)$/i.exec(name);
  const ext = p && p[1].toLowerCase();
  return ext && PLAIN[ext] ? { ...PLAIN[ext], ext, plain: true } : null;
}

export function outputName(name, type) {
  return type.plain ? name : name.replace(/\.[^./]+$/, '.' + type.ext);
}

export async function readHead(file) {
  return new Uint8Array(await file.slice(0, HEAD_LEN).arrayBuffer());
}

export function hasSignature(head) {
  return SIGNATURE.every((b, i) => head[i] === b);
}

export function keyFromImageHead(head) {
  const key = new Uint8Array(16);
  for (let i = 0; i < 16; i++) key[i] = head[16 + i] ^ PNG_HEADER[i];
  return key;
}

export function parseKeyHex(text) {
  const hex = String(text).replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 32) return null;
  const key = new Uint8Array(16);
  for (let i = 0; i < 16; i++) key[i] = parseInt(hex.substr(i * 2, 2), 16);
  return key;
}

export function keyToHex(key) {
  return Array.from(key, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function keyFromSystemJson(text) {
  try {
    const data = JSON.parse(text.replace(/^﻿/, ''));
    return data && data.encryptionKey ? parseKeyHex(data.encryptionKey) : null;
  } catch {
    return null;
  }
}

/** PNG width/height live at decrypted offset 16..24, i.e. encrypted offset 32..40 (not encrypted). */
export function pngSize(head) {
  if (head.length < HEAD_LEN) return null;
  const v = new DataView(head.buffer, head.byteOffset);
  return { width: v.getUint32(32), height: v.getUint32(36) };
}

/** First 16 bytes of the real file. Images never need the key. */
export function restoredBlock(head, type, key) {
  if (type.kind === 'image') return PNG_HEADER.slice();
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = head[16 + i] ^ key[i];
  return out;
}

/** True when the restored audio block looks like a real OGG / M4A file. */
export function audioLooksValid(block, type) {
  const ascii = (a, b) => String.fromCharCode(...block.slice(a, b));
  return type.ext === 'ogg' ? ascii(0, 4) === 'OggS' : ascii(4, 8) === 'ftyp';
}

/** Lazily-built Blob: 16 restored bytes + the untouched rest of the file (no full read needed). */
export function decryptedBlob(file, block, type) {
  return new Blob([block, file.slice(32)], { type: type.mime });
}
