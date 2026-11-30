/**
 * Detects blank (all-black or fully transparent) 8-bit non-interlaced PNGs
 * using built-in node:zlib. Pure: no I/O. Returns true if blank, false if
 * visible non-black content exists, or null for non-PNG / unsupported formats.
 */
import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };
const DARK_THRESHOLD = 8;

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function isBlankImage(data) {
  if (!Buffer.isBuffer(data) || data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }

  let width = 0;
  let height = 0;
  let channels = 0;
  const idatParts = [];

  try {
    for (let at = 8; at + 8 <= data.length; ) {
      const length = data.readUInt32BE(at);
      const type = data.toString('latin1', at + 4, at + 8);
      const body = data.subarray(at + 8, at + 8 + length);
      if (type === 'IHDR') {
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        const depth = body[8];
        channels = CHANNELS[body[9]] ?? 0;
        if (depth !== 8 || !channels || body[12] !== 0) return null;
      } else if (type === 'IDAT') {
        idatParts.push(body);
      } else if (type === 'IEND') {
        break;
      }
      at += 12 + length;
    }

    if (!width || !height || idatParts.length === 0) return null;
    const raw = inflateSync(Buffer.concat(idatParts));
    const stride = width * channels;
    if (raw.length < (stride + 1) * height) return null;

    let previous = new Uint8Array(stride);
    let row = new Uint8Array(stride);
    const colourChannels = channels >= 3 ? 3 : 1;

    for (let y = 0; y < height; y++) {
      const start = y * (stride + 1);
      const filter = raw[start];
      for (let x = 0; x < stride; x++) {
        const value = raw[start + 1 + x];
        const left = x >= channels ? row[x - channels] : 0;
        const up = previous[x];
        const corner = x >= channels ? previous[x - channels] : 0;
        const reconstructed =
          filter === 0
            ? value
            : filter === 1
              ? value + left
              : filter === 2
                ? value + up
                : filter === 3
                  ? value + ((left + up) >> 1)
                  : value + paeth(left, up, corner);
        row[x] = reconstructed & 0xff;
      }

      for (let x = 0; x < stride; x += channels) {
        const transparent = (channels === 2 || channels === 4) && row[x + channels - 1] === 0;
        if (transparent) continue;
        for (let c = 0; c < colourChannels; c++) {
          if (row[x + c] > DARK_THRESHOLD) return false;
        }
      }
      [previous, row] = [row, previous];
    }

    return true;
  } catch {
    return null;
  }
}
