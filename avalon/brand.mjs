#!/usr/bin/env node
// Writes an Avalon Flow copy of this MailFlow checkout. MailFlow's own files stay as upstream has
// them, so its releases merge without conflicts.
//
//   node avalon/brand.mjs <empty or previous output dir>
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const NAME = 'Avalon Flow';
const SOURCE = 'https://github.com/Questili/avalon-mail';
const MARKER = '.avalon-brand-output';

const out = process.argv[2] && resolve(process.argv[2]);
if (!out) throw new Error('Usage: node avalon/brand.mjs <output dir>');
if (out === root || root.startsWith(out + sep) || out.startsWith(root + sep)) {
  throw new Error('The output directory must be outside the checkout.');
}
if (existsSync(out) && readdirSync(out).length > 0) {
  if (!existsSync(join(out, MARKER))) throw new Error(`${out} is not empty and is not an earlier output.`);
  rmSync(out, { recursive: true });
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, MARKER), '');

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root, maxBuffer: 1 << 28,
}).toString().split('\0').filter(f => f && existsSync(join(root, f)));
for (const f of files) {
  mkdirSync(dirname(join(out, f)), { recursive: true });
  cpSync(join(root, f), join(out, f));
}

const edit = (file, fn) => {
  const path = join(out, file);
  const before = readFileSync(path, 'utf8');
  const after = fn(before);
  if (after === before) throw new Error(`${file}: nothing to rebrand. MailFlow changed it; review the rule.`);
  writeFileSync(path, after);
};
/** Replaces `from` and fails unless it occurs exactly `count` times. */
const swap = (from, to, count = 1) => text => {
  const parts = text.split(from);
  if (parts.length - 1 !== count) {
    throw new Error(`expected ${count} of ${JSON.stringify(from)}, found ${parts.length - 1}`);
  }
  return parts.join(to);
};
const all = (...fns) => text => fns.reduce((t, fn) => fn(t), text);

// ── Name ─────────────────────────────────────────────────────────────────────
// Request headers the server and its clients agree on, and the paragraphs in which MailFlow's
// author speaks about MailFlow, keep the original name.
const KEEP_LINE = /X-Requested-With|CSRF_VALUE|"sponsorBlurb"|"businessLicense"/;
const NAME_RE = /(?<![\w-])MailFlow(?![\w-])/g;
const NAME_IN_COPY_RE = /MailFlow/g;
const rename = (text, nameRe) => {
  let inNotice = false;
  return text.split('\n').map(line => {
    if (/"businessNotice": \{/.test(line)) inNotice = true;
    const keep = inNotice || KEEP_LINE.test(line);
    if (inNotice && /^\s*\},?\s*$/.test(line)) inNotice = false;
    return keep ? line : line.replace(nameRe, NAME);
  }).join('\n');
};
const branded = files.filter(f =>
  (/^(frontend|backend)\/src\/.*\.(js|jsx|json|css)$/.test(f) && !/\.test\.jsx?$/.test(f))
  || f === 'frontend/public/sw.js' || f === 'frontend/public/manifest.json' || f === 'frontend/index.html');
for (const f of branded) {
  const path = join(out, f);
  const before = readFileSync(path, 'utf8');
  const after = rename(before, f.startsWith('frontend/src/locales/') ? NAME_IN_COPY_RE : NAME_RE);
  if (after !== before) writeFileSync(path, after);
}

// ── Wordmark: "Mail" + "Flow" in two spans ───────────────────────────────────
edit('frontend/src/components/LoginPage.jsx', swap(">Mail</span>", ">{'Avalon\\u00a0'}</span>"));
edit('frontend/src/components/Sidebar.jsx', text => {
  const next = text.replace(/^(\s*)Mail$/m, "$1{'Avalon\\u00a0'}");
  if (/^\s*Mail$/m.test(next)) throw new Error('Sidebar.jsx: more than one "Mail" wordmark');
  return next;
});
for (const f of ['services/secondFactor.js', 'routes/auth.js', 'routes/admin.js']) {
  edit(`backend/src/${f}`, swap('>Mail</span>', '>Avalon&nbsp;</span>'));
}

// ── Colour ───────────────────────────────────────────────────────────────────
const DARK = '#D65A14';
const LIGHT = '#B84A0C';
const accent = text => text
  .replaceAll('#7c6af7', DARK)
  .replaceAll('#3d3569', '#4A2412')
  .replace(/rgba\(124, ?106, ?247/g, 'rgba(214,90,20');
for (const f of branded) {
  const path = join(out, f);
  const before = readFileSync(path, 'utf8');
  const after = accent(before);
  if (after !== before) writeFileSync(path, after);
}
edit('frontend/src/themes.js', all(
  swap("'--accent': '#6366f1'", `'--accent': '${LIGHT}'`),
  swap("'--accent-dim': '#e0e0ff'", "'--accent-dim': '#FBE3D4'"),
  swap("'--accent-glow': 'rgba(99,102,241,0.12)'", "'--accent-glow': 'rgba(184,74,12,0.12)'"),
  swap("'#6366f1'", `'${LIGHT}'`, 2),
));

// ── Logo ─────────────────────────────────────────────────────────────────────
const [petals, star] = [...readFileSync(join(here, 'art/mark.svg'), 'utf8').matchAll(/ d="([^"]+)"/g)].map(m => m[1]);
writeFileSync(join(out, 'frontend/src/components/avalonMark.js'),
  `export const PETALS = ${JSON.stringify(petals)};\nexport const STAR = ${JSON.stringify(star)};\n`);
cpSync(join(here, 'LogoMark.jsx'), join(out, 'frontend/src/components/LogoMark.jsx'));
edit('frontend/src/themes.js', text => {
  const start = text.indexOf('  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"');
  const end = text.indexOf('</svg>`;', start);
  const head = text.indexOf('function buildFaviconSvg(accent, count = 0) {');
  const badge = text.indexOf("  let badge = '';", head);
  if (head < 0 || badge < 0 || start < badge || end < 0) throw new Error('themes.js: buildFaviconSvg changed');
  return "import { PETALS, STAR } from './components/avalonMark.js';\n"
    + text.slice(0, head)
    + 'function buildFaviconSvg(_accent, count = 0) {\n'
    + text.slice(badge, start)
    + '  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">\n'
    + '  <rect width="32" height="32" rx="7" fill="#2A1810"/>\n'
    + '  <g transform="translate(2.5 6.05) scale(0.027)">\n'
    + '    <path fill="#F3E3CC" stroke="#F3E3CC" stroke-width="16" fill-rule="evenodd" d="${PETALS}"/>\n'
    + '    <path fill="#FF8A2A" stroke="#FF8A2A" stroke-width="16" d="${STAR}"/>\n'
    + '  </g>\n  ${badge}\n'
    + text.slice(end);
});
for (const f of readdirSync(join(here, 'public'))) {
  if (!files.includes(`frontend/public/${f}`)) throw new Error(`frontend/public/${f} is gone upstream`);
  cpSync(join(here, 'public', f), join(out, 'frontend/public', f));
}
edit('frontend/public/manifest.json', swap('"background_color": "#0f0f11"', '"background_color": "#2A1810"'));

// ── Source and credit (AGPL-3.0 section 13) ──────────────────────────────────
edit('frontend/src/components/AdminPanel.jsx', all(
  swap("[t('admin.about.website'),    'https://mailflow.sh'],", "['Based on MailFlow', 'https://mailflow.sh'],"),
  swap("[t('admin.about.sourceCode'), 'https://github.com/maathimself/mailflow'],", `[t('admin.about.sourceCode'), '${SOURCE}'],`),
));
edit('frontend/src/components/ErrorBoundary.jsx', swap('github.com/maathimself/mailflow', SOURCE.replace('https://', '')));

// ── Nothing left behind ──────────────────────────────────────────────────────
const left = [];
for (const f of branded) {
  readFileSync(join(out, f), 'utf8').split('\n').forEach((line, i) => {
    if (/#7c6af7|github\.com\/maathimself\/mailflow(?!\/issues)/i.test(line)) left.push(`${f}:${i + 1}: ${line.trim().slice(0, 140)}`);
  });
}
if (left.length) throw new Error(`Still MailFlow's:\n${left.join('\n')}`);
console.log(`${NAME} written to ${out}`);
