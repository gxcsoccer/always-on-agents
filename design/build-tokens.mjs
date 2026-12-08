// Generates the web CSS (brand/spec/moon.css) and the NSH theme (design/nsh-theme.json)
// from design/tokens.json, the one source of design tokens (DESIGN.md §3).
//   node design/build-tokens.mjs           write both files
//   node design/build-tokens.mjs --check   fail if either file is out of date
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const T = JSON.parse(readFileSync(join(root, 'design/tokens.json'), 'utf8'));
const DARK = 'aoa.dark';

const hex = (c) => c.hex.toUpperCase();
const rgba = (c, a) => `rgb(${c.components.map((x) => Math.round(x * 255)).join(' ')} / ${Math.round(a * 100)}%)`;
const px = (d) => `${d.value}${d.unit}`;
const ms = (d) => `${d.value}${d.unit}`;
const shadowOne = (s) => `${px(s.offsetX)} ${px(s.offsetY)} ${px(s.blur)} ${px(s.spread)} ${rgba(s.color, s.color.alpha ?? 1)}`;
const shadow = (v) => (Array.isArray(v) ? v : [v]).map(shadowOne).join(', ');
const font = (list) => list.map((f) => (/\s/.test(f) && !f.includes('-') ? `"${f}"` : f)).join(', ');
const entries = (group) => Object.entries(group).filter(([k]) => !k.startsWith('$'));

const light = [];
const dark = [];
const put = (name, value, darkValue) => {
  light.push(`  --aoa-${name}: ${value};`);
  if (darkValue !== undefined && darkValue !== value) dark.push(`    --aoa-${name}: ${darkValue};`);
};

// colour: the sidebar is translucent so the light field shows through (DESIGN.md §3.1)
for (const [k, t] of entries(T.color)) {
  const d = t.$extensions?.[DARK];
  if (k === 'sidebar') {
    put(k, rgba(t.$value, 0.88), d && rgba(d, 0.88));
    // the same colour, opaque: for surfaces drawn over content, such as the narrow-screen drawer
    put('sidebar-solid', hex(t.$value), d && hex(d));
  }
  else put(k === 'secondary' ? 'secondary' : k, hex(t.$value), d && hex(d));
}
put('focus', 'var(--aoa-accent-dot)');
put('dot', 'var(--aoa-accent-dot)');

// light field
const LF = T['light-field'];
for (const k of ['warm-core', 'warm-edge', 'home-grey', 'home-blue']) put(k, hex(LF[k].$value), LF[k].$extensions?.[DARK] && hex(LF[k].$extensions[DARK]));
for (const k of ['warm-core-peak', 'warm-edge-peak']) put(k, String(LF[k].$value), LF[k].$extensions?.[DARK] !== undefined ? String(LF[k].$extensions[DARK]) : undefined);
put('warm-blur', px(LF.blur.$value));
put('warm-in', ms(LF['fade-in'].$value));
put('warm-out', ms(LF['fade-out'].$value));

// type families
put('ui', font(T.font.ui.$value));
put('mono', font(T.font.mono.$value));

// space, layout, table
for (const [k, t] of entries(T.space)) put(`space-${k}`, px(t.$value));
for (const [k, t] of entries(T.layout)) put(k.startsWith('bp-') ? k : `layout-${k}`, px(t.$value));
for (const [k, t] of entries(T.table)) put(`table-${k}`, px(t.$value));

// shape, elevation, layers
for (const [k, t] of entries(T.radius)) put(`radius-${k}`, px(t.$value));
for (const [k, t] of entries(T.elevation)) put(`shadow-${k}`, shadow(t.$value), t.$extensions?.[DARK] && shadow(t.$extensions[DARK]));
put('shadow-popover', 'var(--aoa-shadow-pop)');
for (const [k, t] of entries(T.z)) put(`z-${k}`, String(t.$value));

// motion
for (const k of ['hover', 'state', 'reorder']) put(`motion-${k}`, ms(T.motion[k].$value));
put('easing', `cubic-bezier(${T.motion.easing.$value.join(',')})`);
put('motion-spinner', ms(T.motion.expressive.spinner.$value));
put('motion-marquee-pause', ms(T.motion.expressive['marquee-pause'].$value));
put('marquee-speed', String(T.motion.expressive['marquee-speed'].$value));

// focus
put('focus-ring', px(T.focus.ring.$value));
put('focus-offset', px(T.focus.offset.$value));

// type roles as font shorthands
for (const [k, t] of entries(T.type)) {
  const v = t.$value;
  const fam = v.fontFamily === '{font.mono}' ? 'var(--aoa-mono)' : 'var(--aoa-ui)';
  const lh = Math.round(v.fontSize.value * v.lineHeight);
  put(`type-${k}`, `${v.fontWeight} ${v.fontSize.value}px/${lh}px ${fam}`);
}

const reduced = ['warm-in', 'warm-out', 'motion-hover', 'motion-state', 'motion-reorder'].map((n) => `--aoa-${n}: 0ms;`).join(' ');
const side = T.color.sidebar;
const themeScopes = ':root, [data-aoa-theme]';
const css = `/* aoa · 月光 v1 — 网页用的令牌。由 design/build-tokens.mjs 从 design/tokens.json 生成，不要手改。 */
${themeScopes} {
  color-scheme: light dark;
${light.join('\n')}
}
[data-aoa-theme="light"] { color-scheme: light; }
[data-aoa-theme="dark"] {
  color-scheme: dark;
${dark.join('\n')}
}
@media (prefers-color-scheme: dark) {
  :root:not([data-aoa-theme]) {
${dark.join('\n')}
  }
}
@media (prefers-reduced-motion: reduce) {
  ${themeScopes} { ${reduced} --aoa-marquee-speed: 0; }
}
@media (prefers-reduced-transparency: reduce) {
  ${themeScopes} { --aoa-sidebar: ${hex(side.$value)}; }
}
@media (prefers-reduced-transparency: reduce) and (prefers-color-scheme: dark) {
  :root:not([data-aoa-theme]) { --aoa-sidebar: ${hex(side.$extensions[DARK])}; }
}
@media (prefers-reduced-transparency: reduce) {
  [data-aoa-theme="dark"] { --aoa-sidebar: ${hex(side.$extensions[DARK])}; }
}
@media (forced-colors: active) {
  ${themeScopes} { --aoa-focus: Highlight; --aoa-dot: Highlight; }
}
`;

// NSH 0.7.2 takes a shadcn-style theme: cssVars.light / cssVars.dark plus theme.radius.
// aoa keeps its own semantic extensions (needs-you accent, ok, warn, diff, light field).
const c = (k, mode) => hex(mode === 'dark' ? T.color[k].$extensions[DARK] : T.color[k].$value);
const shad = (mode) => ({
  background: c('canvas', mode), foreground: c('ink', mode),
  card: c('panel', mode), 'card-foreground': c('ink', mode),
  popover: c('panel', mode), 'popover-foreground': c('ink', mode),
  primary: c('ink', mode), 'primary-foreground': c('on-ink', mode),
  secondary: c('hover', mode), 'secondary-foreground': c('ink', mode),
  muted: c('track', mode), 'muted-foreground': c('secondary', mode),
  accent: c('hover', mode), 'accent-foreground': c('ink', mode),
  destructive: c('diff-del', mode),
  border: c('line', mode), input: c('control', mode), ring: c('accent-dot', mode),
  sidebar: c('sidebar', mode), 'sidebar-accent': c('selected', mode),
  'aoa-needs-you': c('accent', mode), 'aoa-needs-you-dot': c('accent-dot', mode), 'aoa-needs-you-soft': c('accent-soft', mode),
  'aoa-ok': c('ok', mode), 'aoa-ok-soft': c('ok-soft', mode), 'aoa-warn': c('warn', mode), 'aoa-warn-soft': c('warn-soft', mode),
  'aoa-diff-add': c('diff-add', mode), 'aoa-diff-add-bg': c('diff-add-bg', mode), 'aoa-diff-del': c('diff-del', mode), 'aoa-diff-del-bg': c('diff-del-bg', mode),
});
const nsh = {
  $comment: 'Generated by design/build-tokens.mjs from design/tokens.json. shadcn accent is a neutral hover, not Iris: the needs-you colour is aoa-needs-you. NSH cannot take multi-layer CSS shadows; elevation is passed as component parameters.',
  theme: { radius: px(T.radius.popover.$value), font: { ui: T.font.ui.$value, mono: T.font.mono.$value } },
  cssVars: { light: shad('light'), dark: shad('dark') },
  elevation: Object.fromEntries(entries(T.elevation).map(([k, t]) => [k, { light: shadow(t.$value), dark: shadow(t.$extensions?.[DARK] ?? t.$value) }])),
};
const nshText = JSON.stringify(nsh, null, 2) + '\n';

const out = [[join(root, 'brand/spec/moon.css'), css], [join(root, 'design/nsh-theme.json'), nshText]];
if (process.argv.includes('--check')) {
  const stale = out.filter(([f, text]) => { try { return readFileSync(f, 'utf8') !== text; } catch { return true; } });
  if (stale.length) { console.error('Out of date, run `pnpm tokens`:\n' + stale.map(([f]) => '  ' + f).join('\n')); process.exit(1); }
  console.log('tokens: up to date');
} else {
  for (const [f, text] of out) writeFileSync(f, text);
  console.log('tokens: wrote brand/spec/moon.css, design/nsh-theme.json');
}
