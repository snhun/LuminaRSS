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
// Patterns that backtrack exponentially on a failing match. `(a+)+`, `(.*)*` and
// `([a-z]+){2,}` are the classic nested-quantifier shapes; `(a|aa)+` is the alternation
// variant, which the nested-quantifier rule alone does not catch (measured: 80 ms at 32
// characters, growing four-fold every two characters — a stored rule like that would freeze
// the reader and the worker outright). Such a pattern falls back to a literal substring
// search instead of running, which is the same treatment an invalid regex already gets.
const UNSAFE_QUANTIFIER_RES = [
  /\([^()]*[+*][^()]*\)\s*[+*{]/,
  /\([^()]*\{\d+,\d*\}[^()]*\)\s*[+*{]/,
  /\([^()]*\|[^()]*\)\s*[+*{]/,
];
// Only the flags the matcher can honour; anything else means "this was not a /regex/".
const VALID_REGEX_FLAGS = /^[dgimsuvy]*$/;

function hasUnsafeQuantifiers(body) {
  return UNSAFE_QUANTIFIER_RES.some((re) => re.test(body));
}

// --- built-in pack vocabulary ----------------------------------------------
// Patterns are composed from these lists so the intent stays readable and the tests
// can enumerate every word instead of trusting the regex by eye.
const TAG_OPEN = '\\[|【|（|\\(';
const TAG_CLOSE = '\\]|】|）|\\)';
// Padding inside a tag never crosses another bracket: "[优惠][公告]" is two tags.
const TAG_INSIDE = '[^\\[\\]【】（）()]';
// Ordinary words that are only spam as an exact tag: [合约] is an ad, [智能合约] is a
// topic; [生日] is a promo, [生日祝福] is a personal post.
const TAG_EXACT = ['推广', '合约', '中转', '福利', '生日', '回馈', '软文'];
// Marketing words that stay spam once qualified: [限时优惠], [今日秒杀], [注册送USDT].
const TAG_MARKETING = [
  '优惠', '促销', '秒杀', '拼团', '团购', '抽奖', '中奖', '折扣', '返利',
  '包邮', '空投', '私募', '带单', '邀请码', '注册送', '发码', '送码', '开送',
  '免费送', '回帖抽', '炒币', '招商', '加盟', '代购', '微商',
];
const tagPattern = () =>
  `/(?:${TAG_OPEN})\\s*(?:(?:${TAG_EXACT.join('|')})\\s*(?:${TAG_CLOSE})`
  + `|${TAG_INSIDE}{0,4}(?:${TAG_MARKETING.join('|')})${TAG_INSIDE}{0,4}(?:${TAG_CLOSE}))/i`;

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
    pattern: '/【广告】|\\[广告\\]|（广告）|\\(广告\\)|赞助内容|软文推广|商业推广'
      + '|\\[ads?|adv|advert(?:isement)?|paid|promoted|promo|sponsored\\]'
      + '|\\bsponsored\\s*(?:post|content)?\\s*[:：|｜–—-]'
      + '|\\bpaid (?:post|partnership)\\b|\\badvertorial\\b/i',
  },
  {
    id: 'builtinPromo',
    nameKey: 'builtinRulePromo',
    field: 'title',
    action: 'hide',
    defaultEnabled: true,
    // Offers, not phenomena: 红包 and 砍价 show up in product-teardown essays, so the
    // list stays on wording that only appears in an actual offer.
    pattern: '/限时优惠|优惠券|优惠码|折扣码|领券|满减|秒杀|拼团|清仓|特价|买一送一'
      + '|抽奖|开奖公告|中奖名单|\\bcoupon code\\b|\\bdiscount code\\b|\\bpromo code\\b'
      + '|\\bgiveaway\\b|\\b\\d{1,2}%\\s*off\\b|\\bflash sale\\b'
      + '|\\bdeal of the day\\b|\\blimited[- ]time offer\\b/i',
  },
  {
    id: 'builtinSpamTag',
    nameKey: 'builtinRuleSpamTag',
    field: 'title',
    action: 'hide',
    defaultEnabled: true,
    // Forum / deal-site category tags. The brackets are the whole safety margin: bare
    // 合约, 中转 or 生日 are ordinary words in a technical or personal blog
    // ("智能合约入门", "API 中转服务", "今天是我的生日").
    pattern: tagPattern(),
  },
  {
    id: 'builtinDigest',
    nameKey: 'builtinRuleDigest',
    field: 'title',
    action: 'markRead',
    defaultEnabled: false,
    pattern: '/每周回顾|本周回顾|一周回顾|每周简报|周报精选|weekly (?:roundup|digest|recap)'
      + '|week in review|monthly (?:roundup|recap|digest)|newsletter\\s*#?\\s*\\d+|\\bissue\\s*#\\d+/i',
  },
  {
    id: 'builtinJobs',
    nameKey: 'builtinRuleJobs',
    field: 'title',
    action: 'hide',
    defaultEnabled: false,
    pattern: '/招聘|诚聘|内推|征稿|招人|\\bwe\'?re hiring\\b|\\bnow hiring\\b'
      + '|\\bjoin (?:our|the) team\\b|\\bjob openings?\\b/i',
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
    const author = article.author || '';
    cached = {
      rawTitle: title,
      rawAuthor: author,
      title: title.toLowerCase(),
      author: author.toLowerCase(),
      // Reference only, never copied.
      excerpt: article.excerpt || '',
      // Title+excerpt+author is by far the largest string we could hold per article. The
      // built-in pack (and most user rules) only look at the title, so this haystack is
      // materialised on demand instead of for every stored row up front.
      rawAll: '',
      all: '',
      // `rawAll`/`all` keep the text exactly as stored (a regex rule relies on real newlines
      // for `^`/`$` with the `m` flag). This second pair folds every whitespace run to one
      // space, which is what the list *renders*: a title wrapped across lines shows as one
      // line, so a user typing what they see has to find it. Substring search uses these.
      foldedAll: '',
      combined: false,
    };
    lowerFieldCache.set(article, cached);
  }
  return cached;
}

/**
 * Build the title+excerpt+author haystack the first time a rule or the search box needs it.
 * Memoised on the same cache entry, so repeated rules cost one lowercase pass per article.
 *
 * Whitespace runs collapse to a single space. A feed title wrapped across lines
 * (`A title that\nwraps`) is *rendered* as one line — the browser folds the newline — so a
 * user who types what they see (`A title that wraps`) found nothing. The same applies to the
 * double spaces feeds leave in after stripping markup. Collapsing both sides makes the
 * haystack match what the reader shows.
 */
function combinedFields(fields) {
  if (!fields.combined) {
    const rawAll = `${fields.rawTitle}\n${fields.excerpt}\n${fields.rawAuthor}`;
    fields.rawAll = rawAll;
    fields.all = rawAll.toLowerCase();
    fields.foldedAll = rawAll.replace(/\s+/g, ' ').toLowerCase();
    fields.combined = true;
  }
  return fields;
}

/**
 * Return cached lowercased searchable text for an article (reused by Reader search).
 *
 * Whitespace-folded on purpose: the list renders a wrapped title as one line, so the search
 * box has to match what the user sees. Regex rules keep the untouched text (`rawAll`).
 */
export function getArticleSearchText(article) {
  return combinedFields(getCachedFields(article)).foldedAll;
}

/** FNV-1a over the rule's own content, so a repaired id survives a page reload. */
function ruleIdFrom(pattern, field, action, feedId) {
  let hash = 2166136261;
  const seed = `${pattern}\u0001${field}\u0001${action}\u0001${feedId}`;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `rule_${(hash >>> 0).toString(36)}`;
}

/**
 * Sanitize and normalize raw filter rule objects loaded from storage or user input.
 *
 * A rule without an id (or with an id that collides with an earlier one) gets an id derived
 * from its own content rather than a timestamp: sanitising runs on every storage read, so a
 * clock-based id would hand the same rule a different identity each time the page reloaded —
 * toggles and edits then addressed an id that no longer existed.
 */
export function sanitizeFilterRules(rawRules) {
  if (!Array.isArray(rawRules)) return [];
  const cleaned = [];
  const seenIds = new Set();

  for (const r of rawRules) {
    if (!r || typeof r !== 'object') continue;
    const pattern = String(r.pattern || '').trim().slice(0, MAX_PATTERN_LEN);
    if (!pattern) continue;

    const field = VALID_FILTER_FIELDS.has(r.field) ? r.field : 'all';
    const action = VALID_FILTER_ACTIONS.has(r.action) ? r.action : 'hide';
    const feedId = typeof r.feedId === 'string' ? r.feedId.trim() : '';

    let id = String(r.id || '').trim();
    if (!id || seenIds.has(id)) {
      const base = ruleIdFrom(pattern, field, action, feedId);
      id = base;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${base}_${suffix}`;
        suffix += 1;
      }
    }
    seenIds.add(id);

    cleaned.push({
      id,
      pattern,
      field,
      feedId,
      action,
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
 * Edits applied on top of a shipped built-in rule: `{ builtinAd: { pattern, field, action, feedId } }`.
 * Storing only the changed fields keeps "restore default" trivial and lets a pack
 * update reach every rule the user has not touched.
 */
export function sanitizeBuiltinRuleEdits(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;

  for (const rule of BUILTIN_FILTER_RULES) {
    const value = raw[rule.id];
    if (!value || typeof value !== 'object') continue;
    const edit = {};
    if (typeof value.pattern === 'string') {
      const pattern = value.pattern.trim().slice(0, MAX_PATTERN_LEN);
      if (pattern) edit.pattern = pattern;
    }
    if (VALID_FILTER_FIELDS.has(value.field)) edit.field = value.field;
    if (VALID_FILTER_ACTIONS.has(value.action)) edit.action = value.action;
    if (typeof value.feedId === 'string' && value.feedId.trim()) edit.feedId = value.feedId.trim();
    if (Object.keys(edit).length > 0) out[rule.id] = edit;
  }
  return out;
}

/**
 * Turn the values of the edit form into the smallest possible override for a built-in
 * rule, or `null` when nothing differs from the shipped rule (so "click, then save"
 * does not brand the rule as modified).
 */
export function buildBuiltinRuleEdit(ruleId, values = {}) {
  const base = BUILTIN_FILTER_RULES.find((rule) => rule.id === ruleId);
  if (!base) return null;

  const edit = {};
  const pattern = String(values.pattern || '').trim().slice(0, MAX_PATTERN_LEN);
  if (pattern && pattern !== base.pattern) edit.pattern = pattern;
  if (values.field && values.field !== base.field && VALID_FILTER_FIELDS.has(values.field)) {
    edit.field = values.field;
  }
  if (values.action && values.action !== base.action && VALID_FILTER_ACTIONS.has(values.action)) {
    edit.action = values.action;
  }
  const feedId = typeof values.feedId === 'string' ? values.feedId.trim() : '';
  if (feedId) edit.feedId = feedId;

  return Object.keys(edit).length > 0 ? edit : null;
}

/**
 * The built-in pack with its `enabled` flag and any saved edits applied.
 * The master switch wins over every per-rule override.
 */
export function getBuiltinFilterRules(settings) {
  const masterOn = !settings || settings.builtinFilters !== false;
  const switches = settings && settings.builtinRuleState && typeof settings.builtinRuleState === 'object'
    ? settings.builtinRuleState
    : {};
  const edits = sanitizeBuiltinRuleEdits(settings && settings.builtinRuleEdits);

  return BUILTIN_FILTER_RULES.map((rule) => {
    const edit = edits[rule.id] || {};
    return {
      id: rule.id,
      pattern: edit.pattern || rule.pattern,
      field: edit.field || rule.field,
      feedId: edit.feedId || '',
      action: edit.action || rule.action,
      nameKey: rule.nameKey,
      builtin: true,
      edited: Object.keys(edit).length > 0,
      enabled: masterOn && (typeof switches[rule.id] === 'boolean' ? switches[rule.id] : rule.defaultEnabled),
    };
  });
}

/** Active built-in rules followed by the user's own rules. */
export function resolveFilterRules(userRules, settings) {
  const users = Array.isArray(userRules) ? userRules : [];
  const builtins = getBuiltinFilterRules(settings).filter((rule) => rule.enabled);
  return builtins.length === 0 ? users : [...builtins, ...users];
}

/**
 * Per-rule hit counts over the stored articles, so the rule panel can show what a
 * built-in rule actually does on these feeds instead of asking the user to trust a
 * regex. Disabled rules are measured too ("turning this on would hide 12 posts").
 * One pass per rule; titles only, so even a 20k-article store stays cheap.
 *
 * @returns {Map<string, {count: number, samples: string[]}>} keyed by rule id
 */
export function countBuiltinRuleMatches(articles, settings, sampleLimit = 3) {
  const counts = new Map();
  const list = Array.isArray(articles) ? articles : [];

  // With the master switch off nothing applies, so nothing is measured either: a
  // "would match 12" badge on a greyed-out row only invites confusion.
  const masterOn = !settings || settings.builtinFilters !== false;

  for (const rule of getBuiltinFilterRules(settings)) {
    const entry = { count: 0, samples: [] };
    counts.set(rule.id, entry);
    if (!masterOn) continue;

    const compiled = compileFilterRules([{ ...rule, enabled: true }]);
    for (const article of list) {
      if (!article) continue;
      let hit;
      if (rule.action === 'hide') {
        hit = isArticleHidden(article, compiled);
      } else if (rule.action === 'highlight') {
        hit = isArticleHighlighted(article, compiled);
      } else {
        // applyIngestionRules mutates, so give it a throwaway copy.
        const outcome = applyIngestionRules({ ...article }, compiled);
        hit = outcome.readChanged || outcome.starredChanged;
      }
      if (!hit) continue;
      entry.count += 1;
      if (entry.samples.length < sampleLimit) entry.samples.push(String(article.title || ''));
    }
  }

  return counts;
}

/**
 * Compile cache: see `compileFilterRules`. Bounded so a page cannot accumulate one compiled
 * set per distinct rule list; eight covers the pack, the user's rules, and the per-rule
 * probe `countBuiltinRuleMatches` builds.
 */
const COMPILE_CACHE_LIMIT = 8;
const compileCache = new Map();
const KEY_SEP = '\u0001';
const KEY_RULE_SEP = '\u0002';

/** Content fingerprint of a resolved rule list; everything that reaches the compiled object. */
function compileKey(source) {
  if (!Array.isArray(source) || source.length === 0) return '';
  const parts = [];
  for (const r of source) {
    if (!r || typeof r !== 'object') {
      parts.push('-');
      continue;
    }
    parts.push([
      r.id ?? '',
      r.pattern ?? '',
      r.field ?? '',
      r.feedId ?? '',
      r.action ?? '',
      r.enabled === false ? '0' : '1',
      r.nameKey || '',
      r.builtin ? '1' : '0',
    ].join(KEY_SEP));
  }
  return parts.join(KEY_RULE_SEP);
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
      // Everything after the closing slash has to *look* like flags. A path such as
      // `/r/programming` used to be read as "pattern r, flags rogramming" — the unknown
      // flags were dropped and the rule became `/r/i`, hiding every title with an "r" in it.
      if (body && VALID_REGEX_FLAGS.test(rawFlags) && !hasUnsafeQuantifiers(body)) {
        // Keep the flags that change matching for a single test (`i` case, `m`/`s` line and
        // dot handling, `u` unicode); drop the stateful ones (`g`, `y`, `d`, `v`), whose
        // `lastIndex` would leak between articles.
        const safeFlags = rawFlags.replace(/[^imsu]/g, '') || 'i';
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
 *
 * Results are memoised by the content of the resolved rule list. The per-article hidden
 * verdict is cached in a WeakMap keyed on the compiled object identity, and every storage
 * reload recompiles the rules: without this, an unchanged rule set handed out a fresh
 * identity on each reload and threw away one cached verdict per stored article (three
 * passes over a 20k-article library per read toggle instead of one).
 */
export function compileFilterRules(rules, settings = null) {
  const source = settings ? resolveFilterRules(rules, settings) : rules;
  const key = compileKey(source);
  const cached = compileCache.get(key);
  if (cached) {
    // Re-insert to keep the most recently requested set at the back of the queue.
    compileCache.delete(key);
    compileCache.set(key, cached);
    return cached;
  }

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
        // Kept for display: the hidden-article view has to name the rule that hid a post.
        pattern: r.pattern || '',
        nameKey: r.nameKey || '',
        builtin: Boolean(r.builtin),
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

  const result = {
    all: compiled,
    byAction,
    hasHide: byAction.hide.length > 0,
    hasHighlight: byAction.highlight.length > 0,
    hasIngestionRules: byAction.markRead.length > 0 || byAction.star.length > 0,
  };

  if (compileCache.size >= COMPILE_CACHE_LIMIT) {
    compileCache.delete(compileCache.keys().next().value);
  }
  compileCache.set(key, result);
  return result;
}

function matchesRule(rule, article) {
  if (rule.feedId && article.feedId !== rule.feedId) return false;
  const fields = getCachedFields(article);
  const { matcher } = rule;

  if (matcher.type === 'substring') {
    // The `all` field is searched folded, so a keyword rule also matches a title that wraps
    // across lines (which the list shows as one line). A *regex* rule still sees `all` raw,
    // so `^…$` with the `m` flag keeps working on real line boundaries.
    const target = rule.field === 'title'
      ? fields.title
      : rule.field === 'author'
        ? fields.author
        : combinedFields(fields).foldedAll;
    return target.includes(matcher.needle);
  }

  const rawTarget = rule.field === 'title'
    ? fields.rawTitle
    : rule.field === 'author'
      ? fields.rawAuthor
      : combinedFields(fields).rawAll;
  const bounded = rawTarget.length > MAX_REGEX_INPUT_LEN
    ? rawTarget.slice(0, MAX_REGEX_INPUT_LEN)
    : rawTarget;
  return matcher.re.test(bounded);
}

export function isArticleHidden(article, compiledRules) {
  // "Keep this one" wins over every rule, including the built-in pack.
  if (article && article.filterExempt) return false;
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

/** Which hide rules match this article (used to explain an entry in the hidden view). */
export function matchingHideRules(article, compiledRules) {
  if (!compiledRules || !compiledRules.hasHide) return [];
  return compiledRules.byAction.hide.filter((rule) => matchesRule(rule, article));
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
