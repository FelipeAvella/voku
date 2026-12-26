import { CustomWordEntry } from '../shared/types';

export interface PostProcessOptions {
  removeFillerWords: boolean;
  /** Selected or detected language; '' or 'auto' when unknown */
  language?: string;
  customWords: CustomWordEntry[];
}

/**
 * Pure vocal hesitation fillers that never carry lexical meaning when spoken as
 * isolated tokens. Kept intentionally conservative so real words like "este",
 * "bueno", "like" or "well" are never accidentally deleted:
 * - "mm" and "em" are left alone (millimetres; "in" in Portuguese).
 * - Nothing right after a number is removed ("100 Ah", "3 hm").
 * - A sentence's closing period is kept.
 */
const FILLERS = 'e+h+|e+h+m+|e+m{2,}|u+h+|u+h+m+|u+m{2,}|m{3,}|h+m+|a+h+|e+r+m+';

function buildFillerRegex(fillers: string): RegExp {
  return new RegExp(
    `(^|(?<!\\d)\\s|[(\\[{"'¿¡])(?:${fillers})(?![\\p{L}\\p{N}_])(?:,|\\u2026|\\.{2,})*(?=$|[\\s)\\]}"'.,;:!?])`,
    'giu',
  );
}

const FILLER_REGEX = buildFillerRegex(FILLERS);
/** "um" is a filler in these languages but an everyday word in Portuguese and German */
const FILLER_REGEX_WITH_UM = buildFillerRegex(`${FILLERS}|um`);
const UM_IS_FILLER = /^(es|en)\b/i;

export function postProcessTranscript(
  rawText: string,
  options: PostProcessOptions,
): string {
  if (!rawText) return '';
  let text = rawText.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  const startedWithUpper = /^[¿¡"'(\[\s]*\p{Lu}/u.test(text);

  if (options.removeFillerWords) {
    text = removeFillers(
      text,
      UM_IS_FILLER.test(options.language ?? '') ? FILLER_REGEX_WITH_UM : FILLER_REGEX,
    );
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

function removeFillers(input: string, pattern: RegExp): string {
  // Run twice to catch consecutive fillers like "eh, mmm, hola"
  let text = input;
  for (let i = 0; i < 2; i++) {
    text = text.replace(pattern, '$1');
  }
  // Clean stray punctuation left behind: "Eh, ..." at the start, "mañana, eh." at the end
  text = text.replace(/^\s*[,;:.]+(?=\s|$)\s*/, '').replace(/,\s*([.;:!?])(?=\s|$)/g, '$1');
  return text;
}

function applyCustomWords(input: string, entries: CustomWordEntry[]): string {
  const rules: Array<{ source: string; replacement: string; priority: number }> = [];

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
      rules.push({
        source: escapeRegex(variant).replace(/\s+/g, '[\\s-]+'),
        replacement: term,
        priority: variant.length,
      });
    }
  }

  // Match longest phrases first so specific aliases win over shorter fragments
  rules.sort((a, b) => b.priority - a.priority);
  if (rules.length === 0) return input;

  // A single pass, so one entry never rewrites what another entry just produced
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${rules.map((r) => `(${r.source})`).join('|')})(?![\\p{L}\\p{N}_])`,
    'giu',
  );
  return input.replace(pattern, (match: string, ...groups: unknown[]) => {
    const index = groups.slice(0, rules.length).findIndex((g) => g !== undefined);
    return rules[index]?.replacement ?? match;
  });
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
    .replace(/\s+([,;:!?]|\.(?![\p{L}\p{N}]))/gu, '$1')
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
