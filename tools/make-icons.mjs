// Old fallback icon drawer (no anti-aliasing). The real icons are rendered from icons/logo.svg
// (white dumbbell on hot pink #FF3D8B) at 192, 512 and 180 px.
// Draws the app icon (a white dumbbell on pink) and saves it as PNG files.
// Run once with:  node tools/make-icons.mjs   (no extra software needed)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });

const TEAL = [255, 61, 139]; // pink (name kept so the code below is unchanged)
const WHITE = [255, 255, 255];
// Rectangles in 0..1 coordinates: [x1, y1, x2, y2]
const SHAPES = [
  [0.22, 0.465, 0.78, 0.535], // bar
  [0.30, 0.30, 0.37, 0.70],   // inner plates
  [0.63, 0.30, 0.70, 0.70],
  [0.235, 0.36, 0.30, 0.64],  // outer plates
  [0.70, 0.36, 0.765, 0.64],
  [0.17, 0.455, 0.235, 0.545], // bar ends
  [0.765, 0.455, 0.83, 0.545],
];

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makePng(size) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0; // no filter
    for (let x = 0; x < size; x++) {
      const fx = (x + 0.5) / size;
      const fy = (y + 0.5) / size;
      const inside = SHAPES.some(([x1, y1, x2, y2]) => fx >= x1 && fx <= x2 && fy >= y1 && fy <= y2);
      const [r, g, b] = inside ? WHITE : TEAL;
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  fs.writeFileSync(path.join(outDir, name), makePng(size));
  console.log('wrote icons/' + name);
}
