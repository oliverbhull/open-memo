/**
 * Color utility functions for converting between hex and HSL color spaces
 */

export const DEFAULT_ACCENT_COLOR = '#dc8e74';

/**
 * Converts a hex color string to HSL values
 * @param hex - Hex color string (e.g., "#FF0000" or "#F00")
 * @returns Tuple of [hue, saturation, lightness] where hue is 0-360, saturation and lightness are 0-100
 */
export function hexToHsl(hex: string): [number, number, number] {
  // Normalize hex (handle 3-digit hex)
  let normalizedHex = hex;
  if (hex.length === 4) {
    normalizedHex = '#' + hex.slice(1).split('').map(c => c + c).join('');
  }
  
  const r = parseInt(normalizedHex.slice(1, 3), 16) / 255;
  const g = parseInt(normalizedHex.slice(3, 5), 16) / 255;
  const b = parseInt(normalizedHex.slice(5, 7), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }
  }

  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

/**
 * Converts HSL values to a hex color string
 * @param h - Hue (0-360)
 * @param s - Saturation (0-100)
 * @param l - Lightness (0-100)
 * @returns Hex color string (e.g., "#FF0000")
 */
export function hslToHex(h: number, s: number, l: number): string {
  // Hue is circular: 360° is the same red as 0°, not an unhandled sector.
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  
  if (h >= 0 && h < 60) {
    r = c; g = x; b = 0;
  } else if (h >= 60 && h < 120) {
    r = x; g = c; b = 0;
  } else if (h >= 120 && h < 180) {
    r = 0; g = c; b = x;
  } else if (h >= 180 && h < 240) {
    r = 0; g = x; b = c;
  } else if (h >= 240 && h < 300) {
    r = x; g = 0; b = c;
  } else if (h >= 300 && h < 360) {
    r = c; g = 0; b = x;
  }
  
  r = Math.round((r + m) * 255);
  g = Math.round((g + m) * 255);
  b = Math.round((b + m) * 255);
  
  return `#${[r, g, b].map(x => {
    const hex = x.toString(16);
    return hex.length === 1 ? '0' + hex : hex;
  }).join('')}`;
}

/** Validate saved colors and soften highly saturated shades into the accent palette. */
export function normalizeAccentColor(color: string): string {
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color)) return DEFAULT_ACCENT_COLOR;
  const normalized = (color.length === 4 ? '#' + color.slice(1).split('').map(channel => channel + channel).join('') : color).toLowerCase();
  const [hue, saturation, lightness] = hexToHsl(normalized);
  return saturation > 85 ? hslToHex(hue, 65, Math.max(64, lightness)) : normalized;
}

/** Keep the hue slider in a softer palette instead of producing neon primary colors. */
export function accentColorAtHue(hue: number): string {
  return hslToHex(hue, 65, 64);
}

export const ACCENT_HUE_GRADIENT = `linear-gradient(to right, ${[0, 60, 120, 180, 240, 300, 360].map(accentColorAtHue).join(', ')})`;

function relativeLuminance(color: string): number {
  const hex = normalizeAccentColor(color);
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map(index => {
    const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

/** Use a lighter tone only for small text on dark surfaces; preserve the actual accent. */
export function accentTextColor(color: string): string {
  const normalized = normalizeAccentColor(color);
  const background = relativeLuminance('#222222');
  const readable = (candidate: string) => (relativeLuminance(candidate) + 0.05) / (background + 0.05) >= 4.5;
  if (readable(normalized)) return normalized;
  const [hue, saturation, lightness] = hexToHsl(normalized);
  for (let light = lightness; light < 100; light++) {
    const candidate = hslToHex(hue, saturation, light);
    if (readable(candidate)) return candidate;
  }
  return '#ffffff';
}

/** Choose readable text and icons for an accent-filled control. */
export function accentForeground(color: string): '#080808' | '#ffffff' {
  const luminance = relativeLuminance(color);
  const darkLuminance = relativeLuminance('#080808');
  const darkContrast = (luminance + 0.05) / (darkLuminance + 0.05);
  const whiteContrast = 1.05 / (luminance + 0.05);
  return darkContrast >= whiteContrast ? '#080808' : '#ffffff';
}
