import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Guards the production shell's module stylesheets against drift from the
// DESIGN.md ramps: type 12/13/14/16/22/24/28/32/44px, radius 4/6/8/10/12/14/16px, colours by token.
// production.css owns the token definitions, so it is the one file exempt from
// the literal-colour rule.
const directory = new URL('../src/production/', import.meta.url).pathname;
const files = readdirSync(directory).filter(name => name.endsWith('.css') && name !== 'production.css');

const sizes = [12, 13, 14, 16, 22, 24, 28, 32, 44];
const fontRamp = new Set(sizes.flatMap(px => [`${px}px`, `${px / 16}rem`, `${String(px / 16).replace(/^0/, '')}rem`]));
const radiusAllowed = new Set(['0', '2px', '3px', '4px', '6px', '8px', '10px', '12px', '14px', '16px', '.125rem', '.1875rem', '.25rem', '.375rem', '.5rem', '50%', '100%', '999px', '9999px']);

function declarations(source, property) {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
  const found = [];
  const pattern = new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*([^;}]+)`, 'g');
  for (const match of stripped.matchAll(pattern)) {
    const line = stripped.slice(0, match.index + match[0].length - match[1].length).split('\n').length;
    found.push({ value: match[1].trim(), line });
  }
  return found;
}

function scan(check) {
  const failures = [];
  for (const name of files) {
    const source = readFileSync(join(directory, name), 'utf8');
    for (const finding of check(source)) failures.push(`${name}:${finding.line} ${finding.message}`);
  }
  return failures;
}

test('module stylesheets keep font sizes on the DESIGN.md type ramp', () => {
  const failures = scan(source => declarations(source, 'font-size')
    .filter(({ value }) => {
      const clamp = value.match(/^clamp\(\s*([^,]+),[^,]+,\s*([^)]+)\)$/);
      if (clamp) return ![clamp[1], clamp[2]].every(end => /^var\(/.test(end.trim()) || fontRamp.has(end.trim()));
      return !/^(var\(|inherit|calc\(|min\(|max\()/.test(value) && !fontRamp.has(value.replace(/\s*!important$/, ''));
    })
    .map(({ value, line }) => ({ line, message: `font-size ${value}` })));
  assert.deepEqual(failures, []);
});

test('module stylesheets keep radii on the DESIGN.md radius scale', () => {
  const failures = scan(source => declarations(source, 'border-radius')
    .filter(({ value }) => !/^(var\(|inherit)/.test(value) && value.split(/\s+/).some(part => !radiusAllowed.has(part.replace(/\s*!important$/, ''))))
    .map(({ value, line }) => ({ line, message: `border-radius ${value}` })));
  assert.deepEqual(failures, []);
});

test('module stylesheets take colour from tokens, never literals', () => {
  const failures = scan(source => {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
    const found = [];
    stripped.split('\n').forEach((text, index) => {
      for (const match of text.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g)) found.push({ line: index + 1, message: `literal colour ${match[0]}` });
    });
    return found;
  });
  assert.deepEqual(failures, []);
});

test('module stylesheets avoid thick accent side stripes', () => {
  const failures = scan(source => {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '));
    const found = [];
    stripped.split('\n').forEach((text, index) => {
      if (/::?(?:before|after)/.test(text)) return; // decorative glyphs such as chevrons
      for (const match of text.matchAll(/border-(?:left|right)\s*:\s*([2-9]|\d{2,})(?:px|rem)\b[^;}]*/g)) found.push({ line: index + 1, message: `side stripe ${match[0]}` });
    });
    return found;
  });
  assert.deepEqual(failures, []);
});

test('every custom property used by production stylesheets is defined by them', () => {
  const all = readdirSync(directory).filter(name => name.endsWith('.css'));
  const sources = all.map(name => readFileSync(join(directory, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''));
  const defined = new Set();
  for (const source of sources) for (const match of source.matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(match[1]);
  const undefinedUses = new Map();
  all.forEach((name, index) => {
    for (const match of sources[index].matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
      if (!defined.has(match[1])) undefinedUses.set(match[1], [...(undefinedUses.get(match[1]) || []), name]);
    }
  });
  assert.deepEqual([...undefinedUses].map(([token, names]) => `${token} used in ${[...new Set(names)].join(', ')}`), []);
});

// The shared workspace button hover paints teal and counts :enabled, so a tab's own hover rule must count it too.
test('a hovered marketing section tab keeps a clear background',()=>{
 const css=readFileSync(new URL('../src/production/WorkspaceSystem.css',import.meta.url),'utf8');
 assert.match(css,/\.production-main nav\.mk-nav button:enabled:hover\{color:var\(--ink\);background:transparent\}/);
});
