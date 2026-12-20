type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

export const AA_TEXT = 4.5;
export const AA_CONTROL = 3;

/** Accept the hex and legacy rgba() notations used by our CSS light tokens. */
export function parseColor(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex) {
    const rgb = Number.parseInt(hex[1], 16);
    return [rgb >> 16, (rgb >> 8) & 255, rgb & 255, 1];
  }
  const rgba = /^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d*\.?\d+)\s*\)$/.exec(
    value.trim(),
  );
  if (rgba) {
    const [r, g, b, a] = rgba.slice(1).map(Number);
    if (r <= 255 && g <= 255 && b <= 255 && a <= 1) return [r, g, b, a];
  }
  throw new TypeError(`Unsupported contrast color: ${value}`);
}

export function composite(top: Rgba, under: Rgb): Rgb {
  const [r, g, b, a] = top;
  return [
    r * a + under[0] * (1 - a),
    g * a + under[1] * (1 - a),
    b * a + under[2] * (1 - a),
  ];
}

function linear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function contrastRatio(left: Rgb, right: Rgb): number {
  const a = relativeLuminance(left);
  const b = relativeLuminance(right);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export interface ContrastPair {
  foreground: string;
  /** Background tokens, ordered from underlying surface to front. */
  background: readonly string[];
  minimum: number;
}

export function verifyContrast(
  tokens: Record<string, string>,
  pairs: readonly ContrastPair[],
) {
  function color(key: string): Rgba {
    if (!Object.hasOwn(tokens, key)) {
      throw new Error(`Missing contrast token: ${key}`);
    }
    return parseColor(tokens[key]);
  }

  return pairs.map(function check(pair) {
    const [base, ...layers] = pair.background.map(color);
    if (!base || base[3] !== 1) {
      throw new Error('Contrast needs an opaque background base');
    }
    const bg = layers.reduce(
      (under, top) => composite(top, under),
      [base[0], base[1], base[2]] as Rgb,
    );
    return {
      ...pair,
      ratio: contrastRatio(composite(color(pair.foreground), bg), bg),
    };
  }).filter((pair) => pair.ratio < pair.minimum);
}
