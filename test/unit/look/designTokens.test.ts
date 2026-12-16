import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The look of the app is built from the tokens at the top of src/renderer/src/styles.css. These tests read that
 * file as text, so they hold for whatever the tokens are changed to: every pair of colours that carries text
 * reaches WCAG 2.1 AA (4.5:1), every edge of a control and the focus ring reach 3:1, in the light scheme and in
 * the dark one, and no page's stylesheet uses a token that does not exist or a colour of its own.
 */

const RENDERER = join(__dirname, '../../../src/renderer/src');
const STYLES = readFileSync(join(RENDERER, 'styles.css'), 'utf8');

/** The declarations of the first `:root { … }` block found at or after `from`. */
function rootBlock(css: string, from: number): Map<string, string> {
  const start = css.indexOf(':root', from);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  const tokens = new Map<string, string>();
  for (const match of css.slice(open + 1, close).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) tokens.set(match[1]!, match[2]!.trim());
  return tokens;
}

const LIGHT = rootBlock(STYLES, 0);
const DARK_ONLY = rootBlock(STYLES, STYLES.indexOf('@media (prefers-color-scheme: dark)'));
/** The dark scheme as the page sees it: the light tokens, with the dark block laid over them. */
const DARK = new Map([...LIGHT, ...DARK_ONLY]);

function channels(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (match === null) throw new Error(`not a six-digit colour: ${hex}`);
  const n = Number.parseInt(match[1]!, 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

/** Relative luminance and contrast ratio, as WCAG 2.1 defines them. */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((value) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

function colour(tokens: Map<string, string>, name: string): string {
  const value = tokens.get(name);
  if (value === undefined) throw new Error(`styles.css has no token ${name}`);
  return value;
}

/** Text of this colour is read on these grounds. */
const TEXT_PAIRS: [string, string[]][] = [
  // Body text and quiet text, on every surface a page puts them on.
  ['--text', ['--bg', '--bg-rail', '--surface', '--surface-2', '--surface-3', '--accent-soft', '--user-bubble', '--warn-bg', '--danger-bg', '--ok-bg']],
  ['--muted', ['--bg', '--bg-rail', '--surface', '--surface-2', '--surface-3', '--accent-soft', '--user-bubble']],
  ['--placeholder', ['--surface', '--surface-2']],
  // Links, the current place's picture, and words in the app's blue.
  ['--accent', ['--bg', '--bg-rail', '--surface', '--surface-2', '--accent-soft']],
  ['--accent-hover', ['--bg', '--surface', '--surface-2', '--accent-soft']],
  ['--accent-active', ['--bg', '--surface', '--surface-2']],
  // The filled button and the count in the menu, at rest, under the pointer and pressed.
  ['--accent-text', ['--accent', '--accent-hover', '--accent-active']],
  // Status words, on the page and on their own tinted ground.
  ['--danger', ['--bg', '--surface', '--surface-2', '--danger-bg']],
  ['--danger-text', ['--surface', '--danger-bg']],
  ['--warn-text', ['--bg', '--surface', '--surface-2', '--warn-bg']],
  ['--ok', ['--bg', '--surface', '--surface-2', '--ok-bg']],
  ['--ok-text', ['--surface', '--ok-bg']],
];

/** Edges and marks that have to be seen, not read: 3:1 against what they sit on. */
const EDGE_PAIRS: [string, string[]][] = [
  // The edge of a field, a secondary button, a tick box.
  ['--control-border', ['--bg', '--bg-rail', '--surface', '--surface-2', '--surface-3', '--accent-soft']],
  // The focus ring, wherever a control can sit.
  ['--focus', ['--bg', '--bg-rail', '--surface', '--surface-2', '--surface-3', '--accent-soft', '--warn-bg', '--danger-bg']],
  // The frame of an approval card, the open tab, the bar at the edge of the current place.
  ['--accent', ['--bg', '--bg-rail', '--surface']],
  // The edge of the "Don't allow" button under the pointer, and of a warning inside an approval card.
  ['--danger', ['--surface', '--danger-bg']],
];

describe.each([
  ['light', LIGHT],
  ['dark', DARK],
] as const)('the %s scheme', (_name, tokens) => {
  it.each(TEXT_PAIRS)('text in %s reaches 4.5:1 on every ground it is read on', (text, grounds) => {
    for (const ground of grounds) {
      const ratio = contrast(colour(tokens, text), colour(tokens, ground));
      expect(ratio, `${text} on ${ground} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(EDGE_PAIRS)('the edge or mark %s reaches 3:1 against what it sits on', (edge, grounds) => {
    for (const ground of grounds) {
      const ratio = contrast(colour(tokens, edge), colour(tokens, ground));
      expect(ratio, `${edge} against ${ground} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('the token set', () => {
  it('the contrast sum itself is right on the two known ends', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#777777')).toBe(1);
    // A grey known to sit just under 4.5:1 on white, and one just over.
    expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5);
    expect(contrast('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it('every colour of the light scheme has a partner in the dark one', () => {
    const isColour = (value: string): boolean => /^#|^rgb\(/.test(value);
    const lightColours = [...LIGHT].filter(([, value]) => isColour(value)).map(([name]) => name);
    expect(lightColours.length).toBeGreaterThan(20);
    expect(lightColours.filter((name) => !DARK_ONLY.has(name))).toEqual([]);
  });

  it('holds a type scale, spacing steps, corners, two heights, a focus ring and one fixed motion', () => {
    for (const name of ['--text-xs', '--text-sm', '--text-md', '--text-lg', '--text-xl', '--text-2xl', '--space-1', '--space-2', '--space-3', '--space-4', '--space-6', '--space-8', '--radius-sm', '--radius', '--radius-lg', '--radius-pill', '--shadow-1', '--shadow-2', '--focus-ring', '--ease']) {
      expect(LIGHT.has(name), name).toBe(true);
    }
    // System fonts only: nothing in the family lists is fetched.
    expect(colour(LIGHT, '--font')).toMatch(/^system-ui,/);
    // And no picture either: the arrow of a drop-down and the sign on a warning are drawn with the stylesheet itself.
    expect(STYLES).not.toMatch(/@font-face|@import|url\(/);
  });

  it('keeps keyboard focus visible and motion optional', () => {
    expect(STYLES).toMatch(/:focus-visible\s*\{\s*outline: var\(--focus-ring\);/);
    // Nothing takes the ring away.
    expect(STYLES).not.toMatch(/outline:\s*(none|0)\b/);
    expect(STYLES).toContain('@media (prefers-reduced-motion: reduce)');
  });
});

describe('every stylesheet of the app', () => {
  const sheets: [string, string][] = [['styles.css', STYLES]];
  for (const feature of readdirSync(join(RENDERER, 'features'))) {
    for (const file of readdirSync(join(RENDERER, 'features', feature))) {
      if (file.endsWith('.css')) sheets.push([`features/${feature}/${file}`, readFileSync(join(RENDERER, 'features', feature, file), 'utf8')]);
    }
  }
  // Set by the page while it runs, or by one page's stylesheet for its own layout; not part of the look.
  const LOCAL = new Set(['--approval-bar-height', '--view-gap']);

  it('uses only tokens that exist', () => {
    expect(sheets.length).toBeGreaterThan(20);
    for (const [name, css] of sheets) {
      const unknown = [...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]!).filter((token) => !LIGHT.has(token) && !LOCAL.has(token));
      expect([...new Set(unknown)], name).toEqual([]);
    }
  });

  it('takes its colours from the tokens, not from numbers of its own', () => {
    // After the two token blocks, styles.css names no colour; a page's stylesheet names none at all. The one
    // exception is the white a previewed web page is shown on, which is the page's ground, not the app's.
    const afterTokens = STYLES.slice(STYLES.indexOf('/* ---- Ground rules ---- */'));
    expect(afterTokens.length).toBeGreaterThan(1000);
    const literal = /#[0-9a-f]{3,8}\b|\brgba?\(/gi;
    expect(afterTokens.match(literal)).toBeNull();
    for (const [name, css] of sheets.slice(1)) {
      const found = (css.match(literal) ?? []).filter((value) => !(name === 'features/canvas/canvas.css' && value === '#fff'));
      expect(found, name).toEqual([]);
    }
  });

  it('never removes the focus ring', () => {
    for (const [name, css] of sheets) expect(css, name).not.toMatch(/outline:\s*(none|0)\s*[;}]/);
  });

  it('fetches nothing: no font, no other stylesheet, no picture', () => {
    for (const [name, css] of sheets) expect(css, name).not.toMatch(/@font-face|@import|url\(/);
  });
});
