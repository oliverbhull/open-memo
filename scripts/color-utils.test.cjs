const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const compiled = buildSync({ entryPoints: ['electron/renderer/src/utils/colorUtils.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
const loaded = { exports: {} };
vm.runInNewContext(compiled, { module: loaded, exports: loaded.exports });
const { DEFAULT_ACCENT_COLOR, hexToHsl, hslToHex, accentColorAtHue, normalizeAccentColor, accentForeground, accentTextColor, ACCENT_HUE_GRADIENT } = loaded.exports;

test('the full hue circle ends at red instead of falling through to gray', () => {
  for (const [saturation, lightness] of [[100, 50], [48, 54], [25, 30]]) {
    assert.equal(hslToHex(360, saturation, lightness), hslToHex(0, saturation, lightness));
  }
  assert.equal(hslToHex(360, 100, 50), '#ff0000');
  assert.equal(hslToHex(720, 100, 50), '#ff0000');
  assert.equal(hslToHex(-120, 100, 50), '#0000ff');
});

test('the hue slider and its track share a muted palette without neon primaries', () => {
  for (const hue of [0, 60, 120, 180, 240, 300, 360]) {
    const color = accentColorAtHue(hue);
    const [actualHue, saturation, lightness] = hexToHsl(color);
    assert.equal(actualHue, hue % 360);
    assert.ok(saturation >= 64 && saturation <= 66);
    assert.equal(lightness, 64);
    assert.ok(ACCENT_HUE_GRADIENT.includes(color));
  }
  assert.equal(accentColorAtHue(360), accentColorAtHue(0));
});

test('muted custom and saved colors retain their shade across repeated normalization', () => {
  for (const color of ['#c26d50', '#515151', '#000000', '#ffffff', '#5277c2']) {
    assert.equal(normalizeAccentColor(color), color);
    assert.equal(normalizeAccentColor(normalizeAccentColor(color)), color);
  }
  assert.equal(normalizeAccentColor('#ABC'), '#aabbcc');
  assert.equal(normalizeAccentColor('#ABCDEF'), '#abcdef');
});

test('fully saturated custom or previously saved colors are softened without shifting hue', () => {
  for (const [color, hue] of [['#F00', 0], ['#ffff00', 60], ['#00ff00', 120], ['#00ffff', 180], ['#0000ff', 240], ['#ff00ff', 300]]) {
    const softened = normalizeAccentColor(color);
    assert.equal(softened, accentColorAtHue(hue));
    assert.equal(normalizeAccentColor(softened), softened);
  }
});

test('invalid saved values fall back to the default accent', () => {
  for (const color of ['', 'red', '#ff', '#12345g', '#12345678']) {
    assert.equal(normalizeAccentColor(color), DEFAULT_ACCENT_COLOR);
  }
});

test('filled accents choose contrasting content for both light and dark shades', () => {
  assert.equal(accentForeground('#ff0000'), '#080808');
  assert.equal(accentForeground('#222244'), '#ffffff');
  assert.equal(accentForeground('#000000'), '#ffffff');
  assert.equal(accentForeground('#ffffff'), '#080808');
});

function luminance(hex) {
    const rgb = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
      .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}

test('text and icons on accent-filled controls have readable contrast across the spectrum', () => {
  for (let hue = 0; hue <= 360; hue += 5) {
    const color = accentColorAtHue(hue);
    const foreground = luminance(accentForeground(color));
    const background = luminance(color);
    const contrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    assert.ok(contrast >= 4.5, `${hue}° (${color}) has contrast ${contrast}`);
  }
});

test('accent text stays readable on dark surfaces without changing the chosen fill color', () => {
  const background = luminance('#222222');
  for (let hue = 0; hue <= 360; hue += 5) {
    const color = accentColorAtHue(hue);
    const readable = accentTextColor(color);
    const contrast = (luminance(readable) + 0.05) / (background + 0.05);
    assert.ok(contrast >= 4.5, `${hue}° (${readable}) has contrast ${contrast}`);
    assert.equal(normalizeAccentColor(color), color);
  }
  assert.equal(accentTextColor(accentColorAtHue(180)), accentColorAtHue(180));
});
