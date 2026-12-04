import type {
  KeywordRepliesConfig,
  KeywordReplyRule,
  WelcomeMessageItem,
} from '../types/chat';

const BENGALI_CHAR_RE = /[\u0980-\u09FF]/;

export function normalizeKeywordText(input: string): string {
  const base =
    typeof input.normalize === 'function' ? input.normalize('NFKC') : input;
  return base
    .toLowerCase()
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(
      /[\s.,।॥;:!?'"“”‘’`~@#$%^&*()[\]{}<>+=\\/|_–—-]+/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseKeywordsInput(raw: string): string[] {
  const parts = raw.split(/[,\n\r;|]+/);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const part of parts) {
    const trimmed = part
      .trim()
      .replace(/^[.,।॥!?;:'"“”‘’`]+|[.,।॥!?;:'"“”‘’`]+$/g, '')
      .trim()
      .slice(0, 120);
    if (!trimmed) continue;
    const norm = normalizeKeywordText(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    result.push(trimmed);
    if (result.length >= 50) break;
  }

  return result;
}

export function getActiveRuleMessages(
  rule: KeywordReplyRule,
): WelcomeMessageItem[] {
  return (rule.messages ?? []).filter((item) =>
    item.type === 'audio'
      ? Boolean(item.audio?.storageId)
      : item.text.trim().length > 0,
  );
}

export interface KeywordMatchResult {
  rule: KeywordReplyRule;
  matchedKeyword: string;
  activeMessages: WelcomeMessageItem[];
}

export function matchKeywordReplyRule(
  messageText: string,
  config: KeywordRepliesConfig,
): KeywordMatchResult | null {
  if (!config?.enabled || !Array.isArray(config.rules) || config.rules.length === 0) {
    return null;
  }

  const normalizedMsg = normalizeKeywordText(messageText);
  if (!normalizedMsg) {
    return null;
  }
  const paddedMsg = ` ${normalizedMsg} `;

  let bestMatch: (KeywordMatchResult & {score: number; order: number}) | null =
    null;

  for (let order = 0; order < config.rules.length; order++) {
    const rule = config.rules[order];
    if (!rule || !rule.enabled || !Array.isArray(rule.keywords)) continue;
    const activeMessages = getActiveRuleMessages(rule);
    if (activeMessages.length === 0) continue;

    for (const rawKw of rule.keywords) {
      const normKw = normalizeKeywordText(rawKw);
      if (!normKw) continue;

      let matchScore = 0;
      if (paddedMsg.includes(` ${normKw} `)) {
        // Exact token/phrase boundary match gets highest priority
        matchScore = normKw.length * 10 + 5;
      } else if (
        BENGALI_CHAR_RE.test(normKw) &&
        normKw.length >= 5 &&
        paddedMsg.includes(` ${normKw}`)
      ) {
        // Left-bounded Bengali inflection fallback (e.g. "কাজ করব" matching "কাজ করবো")
        matchScore = normKw.length * 10;
      }

      if (matchScore > 0) {
        if (
          !bestMatch ||
          matchScore > bestMatch.score ||
          (matchScore === bestMatch.score && order < bestMatch.order)
        ) {
          bestMatch = {
            rule,
            matchedKeyword: rawKw,
            activeMessages,
            score: matchScore,
            order,
          };
        }
      }
    }
  }

  if (!bestMatch) return null;
  return {
    rule: bestMatch.rule,
    matchedKeyword: bestMatch.matchedKeyword,
    activeMessages: bestMatch.activeMessages,
  };
}
