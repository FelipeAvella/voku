import { CustomWordEntry } from '../shared/types';

export interface PostProcessOptions {
  removeFillerWords: boolean;
  customWords: CustomWordEntry[];
}

/**
 * Pure vocal hesitation fillers (Spanish + English) that never carry lexical meaning
 * when spoken as isolated tokens. Kept intentionally conservative so real words
 * like "este", "bueno", "like" or "well" are never accidentally deleted.
 */
const PURE_FILLER_REGEX =
  /(^|[\s([{"'¿¡])(?:(?:e+h+|e+h*m+|u+h+|u+m+|m+m+|h+m+|a+h+|e+r+m+)\b[,.\u2026]*)(?=$|[\s)\]}"'.,;:!?])/giu;

export function postProcessTranscript(
  rawText: string,
  options: PostProcessOptions,
): string {
  if (!rawText) return '';
  let text = rawText.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  const startedWithUpper = /^\p{Lu}/u.test(text);

  if (options.removeFillerWords) {
    text = removeFillers(text);
  }

  if (options.customWords.length > 0) {
    text = applyCustomWords(text, options.customWords);
  }

  text = normalizeSpacingAndPunctuation(text);

  if (startedWithUpper && text.length > 0) {
    text = capitalizeFirstLetter(text);
  }

  return text;
}

function removeFillers(input: string): string {
  // Run twice to catch consecutive fillers like "eh, mmm, hola"
  let text = input;
  for (let i = 0; i < 2; i++) {
    text = text.replace(PURE_FILLER_REGEX, '$1');
  }
  // Clean leading stray punctuation left behind when a sentence began with "Eh, ..."
  text = text.replace(/^[,;:]+\s*/, '');
  return text;
}

function applyCustomWords(input: string, entries: CustomWordEntry[]): string {
  interface ReplacementRule {
    pattern: RegExp;
    replacement: string;
    priority: number;
  }

  const rules: ReplacementRule[] = [];

  for (const entry of entries) {
    const term = entry.term.trim();
    if (!term) continue;

    const variants = new Set<string>([term]);
    for (const alias of entry.aliases) {
      const cleaned = alias.trim();
      if (cleaned) variants.add(cleaned);
    }

    // Automatically generate spaced/hyphenated variant for CamelCase / PascalCase
    // technical identifiers like "NextAuth" -> "next auth"
    const splitCamel = splitCamelCase(term);
    if (splitCamel && splitCamel.toLowerCase() !== term.toLowerCase()) {
      variants.add(splitCamel);
    }

    for (const variant of variants) {
      const escaped = escapeRegex(variant).replace(/\s+/g, '[\\s-]+');
      const pattern = new RegExp(
        `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`,
        'giu',
      );
      rules.push({
        pattern,
        replacement: term,
        priority: variant.length,
      });
    }
  }

  // Match longest phrases first so specific aliases win over shorter fragments
  rules.sort((a, b) => b.priority - a.priority);

  let text = input;
  for (const rule of rules) {
    text = text.replace(rule.pattern, () => rule.replacement);
  }
  return text;
}

function splitCamelCase(term: string): string | null {
  if (/\s/.test(term)) return null;
  const spaced = term
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced !== term ? spaced : null;
}

function normalizeSpacingAndPunctuation(input: string): string {
  return input
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([¿¡])\s+/g, '$1')
    .replace(/,\s*,+/g, ',')
    .replace(/\.\s*,/g, '.')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function capitalizeFirstLetter(input: string): string {
  const match = input.match(/^([¿¡"'(\[\s]*)(\p{Ll})/u);
  if (!match) return input;
  const [, prefix, firstChar] = match;
  return `${prefix}${firstChar.toUpperCase()}${input.slice(prefix.length + firstChar.length)}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
