#!/usr/bin/env node
// Redraws avalon/public from art/mark.svg. Needs sharp: node avalon/icons.mjs <path to sharp>
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sharp = createRequire(import.meta.url)(process.argv[2] || 'sharp');
const here = dirname(fileURLToPath(import.meta.url));
const [petals, star] = [...readFileSync(join(here, 'art/mark.svg'), 'utf8').matchAll(/ d="([^"]+)"/g)].map(m => m[1]);
const mark = (scale, stroke, a = '#F3E3CC', b = '#FF8A2A') =>
  `<g transform="translate(${(1024 - 1000 * scale) / 2} ${(1024 - 737 * scale) / 2}) scale(${scale})">`
  + `<path fill="${a}" stroke="${a}" stroke-width="${stroke}" fill-rule="evenodd" d="${petals}"/>`
  + `<path fill="${b}" stroke="${b}" stroke-width="${stroke}" d="${star}"/></g>`;
const svg = (body, rx = null) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">`
  + (rx === null ? '' : `<rect width="1024" height="1024" rx="${rx}" fill="#2A1810"/>`) + body + '</svg>';
const png = (source, size, name) =>
  sharp(Buffer.from(source), { density: 300 }).resize(size, size).png().toFile(join(here, 'public', name));

// 512 is the maskable and iOS icon: full bleed, mark inside the safe zone.
await png(svg(mark(0.68, 0), 0), 512, 'icon-512.png');
for (const size of [384, 192, 152, 144, 128, 96, 72]) {
  await png(svg(mark(0.76, size < 100 ? 8 : 0), 224), size, `icon-${size}.png`);
}
const badge = svg(mark(0.94, 14, '#fff', '#fff'));
await png(badge, 96, 'badge-96.png');
writeFileSync(join(here, 'public/badge.svg'), badge);
writeFileSync(join(here, 'public/favicon.svg'), svg(mark(0.864, 16), 224));
