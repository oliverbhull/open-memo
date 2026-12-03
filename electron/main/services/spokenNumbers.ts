const smallNumbers = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen',
];
const tens = new Map([
  ['twenty', 20], ['thirty', 30], ['forty', 40], ['fifty', 50],
  ['sixty', 60], ['seventy', 70], ['eighty', 80], ['ninety', 90],
]);
const scales = new Map([
  ['thousand', 1_000], ['million', 1_000_000], ['billion', 1_000_000_000],
]);
const numberWord = [...smallNumbers, ...tens.keys(), 'hundred', ...scales.keys()].join('|');
const gap = '(?:[ \\t]+|-)';
const phrase = new RegExp(
  `(?<![\\p{L}\\p{N}_'-])(?:(?:negative|minus)[ \\t]+)?(?:${numberWord})(?![\\p{L}\\p{N}_])` +
    `(?:${gap}(?:(?:and|point)[ \\t]+)?(?:${numberWord})(?![\\p{L}\\p{N}_]))*` +
    "(?!['’_-])",
  'giu',
);

function parseGroup(words: string[]): number | undefined {
  let hundreds = 0;
  if (words[1] === 'hundred') {
    const digit = smallNumbers.indexOf(words[0] ?? '');
    if (digit < 1 || digit > 9) return undefined;
    hundreds = digit * 100;
    words = words.slice(2);
    if (words[0] === 'and' && words.length > 1) words = words.slice(1);
  }
  if (words.length === 0) return hundreds || undefined;
  const [first = '', second = ''] = words;
  const small = smallNumbers.indexOf(first);
  if (words.length === 1 && small >= 0) return hundreds + small;
  const decade = tens.get(first);
  if (decade === undefined) return undefined;
  if (words.length === 1) return hundreds + decade;
  const ones = smallNumbers.indexOf(second);
  if (words.length === 2 && ones >= 1 && ones <= 9) return hundreds + decade + ones;
  return undefined;
}

function parseInteger(words: string[]): number | undefined {
  let total = 0;
  let previousScale = Infinity;
  let start = 0;
  for (const [index, word] of words.entries()) {
    const scale = scales.get(word);
    if (scale === undefined) continue;
    const group = parseGroup(words.slice(start, index));
    if (!group || scale >= previousScale) return undefined;
    total += group * scale;
    previousScale = scale;
    start = index + 1;
  }
  if (start === words.length) return total;
  const hasConjunction = start > 0 && words[start] === 'and';
  const remainder = parseGroup(words.slice(start + Number(hasConjunction)));
  if (remainder === undefined) return undefined;
  return total + remainder;
}

function parsePhrase(spoken: string): string | undefined {
  const words = spoken.toLowerCase().split(/[ \t-]+/);
  const negative = words[0] === 'negative' || words[0] === 'minus';
  if (negative) words.shift();
  const point = words.indexOf('point');
  const integer = parseInteger(point < 0 ? words : words.slice(0, point));
  if (integer === undefined) return undefined;
  const sign = negative ? '-' : '';
  if (point < 0) return sign + integer;
  const digits = words.slice(point + 1).map(word => smallNumbers.indexOf(word));
  if (digits.some(digit => digit < 0 || digit > 9)) return undefined;
  return `${sign}${integer}.${digits.join('')}`;
}

export function formatSpokenNumbers(
  text: string,
  protectedRanges: ReadonlyArray<{ start: number; end: number }>,
): string {
  return text.replace(phrase, (spoken: string, start: number) => {
    const end = start + spoken.length;
    if (protectedRanges.some(range => range.start < end && range.end > start)) return spoken;

    const before = text.slice(0, start);
    const after = text.slice(end);
    // Leave title-cased names, common uses of “one” as a pronoun, and
    // recognizable clock and mixed digit/word expressions for context-aware formatting.
    if ((/^\p{Lu}/u.test(spoken) && /^[ \t]+\p{Lu}/u.test(after)) ||
        (/^one$/i.test(spoken) && /^[ \t]+(?:of|another|who|can|should|must)\b/i.test(after)) ||
        (/^one$/i.test(spoken) && /\b(?:no|any|the|which|this|that)\s+$/i.test(before)) ||
        /^[ \t]+(?:point\b|o['’]clock\b|a\.?m\b|p\.?m\b|[0-9])/i.test(after) ||
        /(?:\d[ \t]+|\b(?:point|oh)[ \t]+)$/i.test(before)) return spoken;

    return parsePhrase(spoken) ?? spoken;
  });
}
