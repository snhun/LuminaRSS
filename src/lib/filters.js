/**
 * Zero-dependency article filtering & rule engine for Lumina RSS Reader.
 * Supports plain case-insensitive keywords and /regex/flags patterns (with ReDoS guard),
 * scoped globally or per-feed, with actions: hide, markRead, star, highlight.
 * Uses WeakMap-backed lowercase field caching so evaluating thousands of articles
 * across multiple rules stays fast with minimal allocations.
 */

const VALID_FILTER_ACTIONS = new Set(['hide', 'markRead', 'star', 'highlight']);
const VALID_FILTER_FIELDS = new Set(['all', 'title', 'author']);
const MAX_FILTER_RULES = 200;
const MAX_PATTERN_LEN = 200;
const MAX_REGEX_INPUT_LEN = 1200;
// Reject nested quantifiers such as (a+)+, (.*)*, ([a-z]+){2,} to prevent ReDoS
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)\s*[+*{]|\([^()]*\{\d+,\d*\}[^()]*\)\s*[+*{]/;

/**
 * Built-in rule pack. These live in code instead of storage so a pack update reaches
 * existing installs without re-seeding, and they cannot be deleted by accident.
 * Every rule matches the title only: an excerpt that merely mentions "广告" or
 * "sponsored" (a post *about* advertising) must not disappear.
 * `settings.builtinFilters` is the master switch; `settings.builtinRuleState`
 * holds per-rule overrides (`{ builtinAd: false }`).
 */
export const BUILTIN_FILTER_RULES = Object.freeze([
  {
    id: 'builtinAd',
    nameKey: 'builtinRuleAd',
    field: 'title',
    action: 'hide',
    defaultEnabled: true,
    // English matches the disclosure *marker* ("Sponsored: …", "[Sponsored]", "paid post"),
    // so a headline like "How sponsored content changed media" survives.
    pattern: '/【广告】|\\[广告\\]|（广告）|\\(广告\\)|赞助内容|软文推广|商业推广|\\[sponsored\\]|\\bsponsored\\s*(?:post|content|article)?\\s*[:：|｜–—-]|\\bpaid post\\b|\\badvertorial\\b/i',
  },
  {
    id: 'builtinPromo',
    nameKey: 'builtinRulePromo',
    field: 'title',
    action: 'hide',
    defaultEnabled: true,
    pattern: '/限时优惠|优惠券|折扣码|领券|满减|秒杀|拼团|抽奖|开奖公告|中奖名单|\\bcoupon code\\b|\\bdiscount code\\b|\\bgiveaway\\b/i',
  },
  {
    id: 'builtinSpamTag',
    nameKey: 'builtinRuleSpamTag',
    field: 'title',
    action: 'hide',
    defaultEnabled: true,
    // Forum / deal-site category tags. The brackets are the whole safety margin: bare
    // 合约, 中转 or 生日 are ordinary words in a technical or personal blog
    // ("智能合约入门", "API 中转服务", "今天是我的生日"), so both brackets are required.
    pattern: '/(?:\\[|【|（|\\()\\s*(?:推广|发码|送码|开送|免费送|回帖抽|炒币|合约|中转|福利|优惠|生日|回馈)\\s*(?:\\]|】|）|\\))/i',
  },
  {
    id: 'builtinDigest',
    nameKey: 'builtinRuleDigest',
    field: 'title',
    action: 'markRead',
    defaultEnabled: false,
    pattern: '/每周回顾|本周回顾|一周回顾|每周简报|weekly roundup|week in review|newsletter\\s*#?\\s*\\d+/i',
  },
  {
    id: 'builtinJobs',
    nameKey: 'builtinRuleJobs',
    field: 'title',
    action: 'hide',
    defaultEnabled: false,
    pattern: '/招聘|诚聘|内推|征稿|\\bwe\'?re hiring\\b|\\bnow hiring\\b/i',
  },
]);

const lowerFieldCache = new WeakMap();
// Hidden verdict per article for one compiled rule set. `compileFilterRules()` returns a
// fresh object per state reload, so the identity check invalidates automatically while
// still letting the sidebar, the article list and incremental count updates share one
// evaluation per article instead of three.
const hiddenCache = new WeakMap();

function getCachedFields(article) {
  let cached = lowerFieldCache.get(article);
  if (!cached) {
    const title = article.title || '';
    const excerpt = article.excerpt || '';
    const author = article.author || '';
    const combined = `${title}\n${excerpt}\n${author}`;
    cached = {
      rawTitle: title,
      rawAuthor: author,
      rawAll: combined,
      title: title.toLowerCase(),
      author: author.toLowerCase(),
      all: combined.toLowerCase(),
    };
    lowerFieldCache.set(article, cached);
  }
  return cached;
}

/**
 * Return cached lowercased searchable text for an article (reused by Reader search).
 */
export function getArticleSearchText(article) {
  return getCachedFields(article).all;
}

/**
 * Sanitize and normalize raw filter rule objects loaded from storage or user input.
 */
export function sanitizeFilterRules(rawRules) {
  if (!Array.isArray(rawRules)) return [];
  const cleaned = [];
  const seenIds = new Set();

  for (const r of rawRules) {
    if (!r || typeof r !== 'object') continue;
    const pattern = String(r.pattern || '').trim().slice(0, MAX_PATTERN_LEN);
    if (!pattern) continue;

    let id = String(r.id || '').trim();
    if (!id || seenIds.has(id)) {
      id = `rule_${Date.now().toString(36)}_${cleaned.length}`;
    }
    seenIds.add(id);

    cleaned.push({
      id,
      pattern,
      field: VALID_FILTER_FIELDS.has(r.field) ? r.field : 'all',
      feedId: typeof r.feedId === 'string' ? r.feedId.trim() : '',
      action: VALID_FILTER_ACTIONS.has(r.action) ? r.action : 'hide',
      enabled: r.enabled !== false,
    });

    if (cleaned.length >= MAX_FILTER_RULES) break;
  }
  return cleaned;
}

/**
 * Keep only known built-in rule ids with boolean values, so a corrupt or stale
 * override map cannot resurrect a rule that no longer ships.
 */
export function sanitizeBuiltinRuleState(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const rule of BUILTIN_FILTER_RULES) {
    const value = raw[rule.id];
    if (typeof value === 'boolean') out[rule.id] = value;
  }
  return out;
}

/**
 * The built-in pack with its `enabled` flag resolved from settings.
 * The master switch wins over every per-rule override.
 */
export function getBuiltinFilterRules(settings) {
  const masterOn = !settings || settings.builtinFilters !== false;
  const overrides = settings && settings.builtinRuleState && typeof settings.builtinRuleState === 'object'
    ? settings.builtinRuleState
    : {};
  return BUILTIN_FILTER_RULES.map((rule) => ({
    id: rule.id,
    pattern: rule.pattern,
    field: rule.field,
    feedId: '',
    action: rule.action,
    nameKey: rule.nameKey,
    builtin: true,
    enabled: masterOn && (typeof overrides[rule.id] === 'boolean' ? overrides[rule.id] : rule.defaultEnabled),
  }));
}

/** Active built-in rules followed by the user's own rules. */
export function resolveFilterRules(userRules, settings) {
  const users = Array.isArray(userRules) ? userRules : [];
  const builtins = getBuiltinFilterRules(settings).filter((rule) => rule.enabled);
  return builtins.length === 0 ? users : [...builtins, ...users];
}

/**
 * Parse a pattern string into a fast matcher descriptor.
 * Supports `/pattern/flags` syntax (with ReDoS & invalid-syntax fallback to literal substring)
 * or plain case-insensitive substring matching.
 */
function compilePattern(pattern) {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return null;

  if (trimmed.length >= 2 && trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const rawFlags = trimmed.slice(lastSlash + 1);
      const safeFlags = rawFlags.replace(/[^iu]/g, '') || 'i';
      if (body && !NESTED_QUANTIFIER_RE.test(body)) {
        try {
          const re = new RegExp(body, safeFlags);
          return { type: 'regex', re };
        } catch (_) {
          // Invalid regex -> fall through to literal substring match
        }
      }
    }
  }

  return { type: 'substring', needle: trimmed.toLowerCase() };
}

/**
 * Pre-compile enabled filter rules into fast matchers grouped by action.
 * Pass `settings` to prepend the built-in pack; omitting it compiles user rules only.
 */
export function compileFilterRules(rules, settings = null) {
  const source = settings ? resolveFilterRules(rules, settings) : rules;
  const compiled = [];
  if (Array.isArray(source)) {
    for (const r of source) {
      if (!r || r.enabled === false) continue;
      const matcher = compilePattern(r.pattern);
      if (!matcher) continue;
      compiled.push({
        id: r.id,
        field: VALID_FILTER_FIELDS.has(r.field) ? r.field : 'all',
        feedId: r.feedId || '',
        action: VALID_FILTER_ACTIONS.has(r.action) ? r.action : 'hide',
        matcher,
      });
    }
  }

  const byAction = {
    hide: [],
    markRead: [],
    star: [],
    highlight: [],
  };
  for (const c of compiled) {
    byAction[c.action].push(c);
  }

  return {
    all: compiled,
    byAction,
    hasHide: byAction.hide.length > 0,
    hasHighlight: byAction.highlight.length > 0,
    hasIngestionRules: byAction.markRead.length > 0 || byAction.star.length > 0,
  };
}

function matchesRule(rule, article) {
  if (rule.feedId && article.feedId !== rule.feedId) return false;
  const fields = getCachedFields(article);
  const { matcher } = rule;

  if (matcher.type === 'substring') {
    const target = rule.field === 'title'
      ? fields.title
      : rule.field === 'author'
        ? fields.author
        : fields.all;
    return target.includes(matcher.needle);
  }

  const rawTarget = rule.field === 'title'
    ? fields.rawTitle
    : rule.field === 'author'
      ? fields.rawAuthor
      : fields.rawAll;
  const bounded = rawTarget.length > MAX_REGEX_INPUT_LEN
    ? rawTarget.slice(0, MAX_REGEX_INPUT_LEN)
    : rawTarget;
  return matcher.re.test(bounded);
}

export function isArticleHidden(article, compiledRules) {
  if (!compiledRules || !compiledRules.hasHide) return false;
  const cached = hiddenCache.get(article);
  if (cached && cached.rules === compiledRules) return cached.hidden;
  let hidden = false;
  for (const rule of compiledRules.byAction.hide) {
    if (matchesRule(rule, article)) {
      hidden = true;
      break;
    }
  }
  hiddenCache.set(article, { rules: compiledRules, hidden });
  return hidden;
}

export function isArticleHighlighted(article, compiledRules) {
  if (!compiledRules || !compiledRules.hasHighlight) return false;
  for (const rule of compiledRules.byAction.highlight) {
    if (matchesRule(rule, article)) return true;
  }
  return false;
}

/**
 * Apply ingestion rules (markRead, star) to an article object in-place.
 * Returns `{ readChanged, starredChanged, hidden }`.
 */
export function applyIngestionRules(article, compiledRules) {
  if (!compiledRules) {
    return { readChanged: false, starredChanged: false, hidden: false };
  }
  let readChanged = false;
  let starredChanged = false;

  if (!article.read && compiledRules.byAction.markRead.length > 0) {
    for (const rule of compiledRules.byAction.markRead) {
      if (matchesRule(rule, article)) {
        article.read = true;
        readChanged = true;
        break;
      }
    }
  }

  if (!article.starred && compiledRules.byAction.star.length > 0) {
    for (const rule of compiledRules.byAction.star) {
      if (matchesRule(rule, article)) {
        article.starred = true;
        starredChanged = true;
        break;
      }
    }
  }

  return {
    readChanged,
    starredChanged,
    hidden: isArticleHidden(article, compiledRules),
  };
}

/**
 * Resolve time-range filter key ('all' | 'today' | '7d' | '30d') to a minimum timestamp in ms.
 */
export function getTimeRangeCutoff(timeRange, now = Date.now()) {
  if (timeRange === 'today') return now - 24 * 60 * 60 * 1000;
  if (timeRange === '7d') return now - 7 * 24 * 60 * 60 * 1000;
  if (timeRange === '30d') return now - 30 * 24 * 60 * 60 * 1000;
  return 0;
}
