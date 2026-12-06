/**
 * Regressions for the rule engine, the shared wording helpers, OPML and the icon primitive.
 *
 * Every section pins a defect that was measured, and the comment says what the old code did.
 * A test that only asserts the new value cannot tell a future reader why the value matters: the
 * ReDoS guard, for instance, has to stay rejected *and* fast, and the two halves fail
 * differently (a wrong verdict hides the wrong article; a slow one freezes the page).
 */
import assert from 'node:assert/strict';
import {
  applyIngestionRules,
  compileFilterRules,
  countBuiltinRuleMatches,
  getBuiltinFilterRules,
  isArticleHidden,
  isArticleHighlighted,
  matchingHideRules,
  ruleMatchesArticle,
  sanitizeFilterRules,
  getArticleSearchText,
} from '../src/lib/filters.js';
import {
  MESSAGES,
  formatFileSize,
  importResultMessage,
  refreshSummary,
  setLanguage,
  t,
} from '../src/lib/i18n.js';
import { generateOpml, parseOpml } from '../src/lib/opml.js';

const article = (title, extra = {}) => ({
  id: `a-${title.slice(0, 8)}`,
  feedId: 'f1',
  title,
  excerpt: '',
  author: '',
  read: false,
  starred: false,
  ...extra,
});

/** Compile one hide rule (titles only) so each assertion reads as "rule -> verdict". */
const ruleFor = (pattern, extra = {}) => compileFilterRules([
  { id: 'r', pattern, field: 'title', action: 'hide', enabled: true, ...extra },
]);

setLanguage('zh_CN');

// 1. The ReDoS guard now inspects patterns that have no parentheses at all.
// The old guard was three regexes that each required a `(...)` group, so `/a+a+a+a+b/` was never
// looked at and simply ran — on every article, in the list render *and* in the worker. Measured
// on this machine against one title: 8.8 ms at 41 characters, 65 ms at 61, 811 ms at 101, and
// 24-25 s at 201. One stored rule was enough to freeze both surfaces.
const redosCompiled = ruleFor('/a+a+a+a+b/');
assert.equal(redosCompiled.all.length, 1, 'an unsafe pattern still yields a rule');
assert.equal(redosCompiled.all[0].matcher.type, 'substring', 'it is downgraded to a literal search');
assert.equal(redosCompiled.problems.length, 1, 'and it is reported instead of silently doing nothing');
assert.equal(redosCompiled.problems[0].reason, 'unsafe');
assert.equal(redosCompiled.problems[0].applied, 'literal');

// Timed: the guard must remove the backtracking, not merely bound the input. The failing match
// (no trailing "b") is the expensive one; 200 ms is a generous budget for a literal search.
const redosStart = Date.now();
assert.equal(isArticleHidden(article('a'.repeat(200)), redosCompiled), false);
const redosElapsed = Date.now() - redosStart;
assert.ok(redosElapsed < 200, `an unsafe pattern must not backtrack (took ${redosElapsed} ms)`);

// The fallback is a real literal search, so a title that quotes the pattern is still found (the
// same contract the shipped `/path/` and `/[unclosed/` behaviour relies on).
assert.equal(isArticleHidden(article('a post quoting /a+a+a+a+b/ verbatim'), redosCompiled), true);

// Legitimate patterns must stay real regexes: the guard is not allowed to eat them.
for (const pattern of ['/^Rust|Go$/', '/(ab){2}/', '/\\d{4}-\\d{2}/', '/广告|推广/i', '/a+b/']) {
  const compiled = ruleFor(pattern);
  assert.equal(compiled.all[0]?.matcher.type, 'regex', `${pattern} must compile as a regex`);
  assert.deepEqual(compiled.problems, [], `${pattern} must not be reported as a problem`);
}

// 1b. Zero-width group syntax cannot launder a flat run past the guard.
//
// The run counter measured the *raw length* of the gap between two quantifiers, so `(?:)` — three
// characters that consume nothing — counted as required text and reset it. Measured on a
// 200-character title: `/a+(?:)a+(?:)a+b/` took 586 ms as a regex, and the four-group spelling
// took 23 s. Both were accepted; both freeze the reader and the worker, which is the exact
// failure this guard exists to prevent.
for (const pattern of [
  '/a+(?:)a+(?:)a+b/',
  '/a+(?:)a+(?:)a+(?:)a+b/',
  '/(?:a+)(?:a+)(?:a+)b/',
  '/a+()a+()a+b/',
  '/a+\\s*a+\\s*a+b/',
]) {
  const compiled = ruleFor(pattern);
  assert.equal(
    compiled.all[0]?.matcher.type,
    'substring',
    `${pattern} is a flat quantifier run disguised with zero-width syntax and must be refused`
  );
  assert.equal(compiled.problems[0]?.reason, 'unsafe', `${pattern} must be reported as unsafe`);
  const started = Date.now();
  isArticleHidden(article('a'.repeat(200)), compiled);
  assert.ok(Date.now() - started < 200, `${pattern} must not backtrack`);
}

// …while a real required character between the quantifiers still makes the pattern safe. The
// guard cannot simply reject every run of three quantifiers: ordinary patterns look like this,
// and the shipped digest rule is one of them.
//
// The digest rule used to be `newsletter\s*#?\s*\d+`, whose two `\s*` can consume the same
// characters — 1.1 s on a 911-space title. It now requires the `#`, which is what a newsletter
// issue number always has, so the separator is deterministic and the rule stays a regex.
for (const pattern of ['/a+b+c/', '/a.*b.*c/', '/\\s*#\\s*\\d+/']) {
  const compiled = ruleFor(pattern);
  assert.equal(compiled.all[0]?.matcher.type, 'regex', `${pattern} must stay a regex`);
  assert.deepEqual(compiled.problems, [], `${pattern} must not be reported`);
}

// A bounded outer quantifier is not automatically a bomb — but it is not automatically safe
// either, and the guard used to answer that question by looking at one group at a time.
//
// `(a+){2}` was documented here as "a fixed number of times, therefore cheap". It is not: the
// group can *stop anywhere* inside a run, so two repetitions already give the backtracker every
// way to split that run in two. Measured on a 512-character title (the parser's cap) with no
// trailing match: `/(a+){2}z/` 600 ms, `/(a+){1,2}z/` 600 ms, `/(a+){3}z/` 77 s. So it is refused.
const splittable = ruleFor('/(a+){2}/');
assert.equal(splittable.all[0].matcher.type, 'substring', 'a group that can stop anywhere is refused');
assert.equal(splittable.problems[0].reason, 'unsafe');

// …while a bounded repeat whose body ends in a *required* character cannot split a run, and stays
// a real regex. This is the distinction the guard now draws, and it is what keeps ordinary
// patterns like a version number or a phone format working.
for (const pattern of ['/(a+b){2}/', '/(\\d+\\.){3}\\d+/', '/(?:ab){2}/', '/(a{2}){3}/']) {
  const compiled = ruleFor(pattern);
  assert.equal(compiled.all[0]?.matcher.type, 'regex', `${pattern} cannot split a run and stays a regex`);
  assert.deepEqual(compiled.problems, [], `${pattern} must not be reported`);
}
// `(a+){1}` repeats once, which is no repetition at all.
const singleRepeat = ruleFor('/(a+){1}/');
assert.equal(singleRepeat.all[0].matcher.type, 'regex', 'a single repetition stays a regex');
assert.equal(isArticleHidden(article('aaa'), singleRepeat), true);

// The shipped pack must survive the stricter scan, including the digest rule's `\s*#?\s*\d+`.
for (const rule of getBuiltinFilterRules({})) {
  const compiled = compileFilterRules([{ ...rule, enabled: true }]);
  assert.equal(compiled.all[0].matcher.type, 'regex', `built-in ${rule.id} must stay a regex`);
  assert.deepEqual(compiled.problems, [], `built-in ${rule.id} must not be reported`);
}

// 2. A pattern that cannot run says why, and flags the engine cannot honour are refused.
// `/[a&&b]/v` used to have its `v` stripped, which reinterprets the class: it hid titles
// containing "a" or "&" — a rule nobody wrote.
const vFlagRule = ruleFor('/[a&&b]/v');
assert.equal(vFlagRule.all.length, 0, 'a rule with an unhonourable flag is not applied at all');
assert.equal(vFlagRule.problems[0].reason, 'flags');
assert.equal(vFlagRule.problems[0].applied, 'none');
assert.equal(isArticleHidden(article('a && b'), vFlagRule), false);
assert.equal(isArticleHidden(article('&'), vFlagRule), false);

// `y` (sticky) is the other flag whose meaning cannot survive being dropped: without it the
// matcher searches anywhere in the title instead of at a fixed position.
const stickyRule = ruleFor('/title/y');
assert.equal(stickyRule.all.length, 0);
assert.equal(stickyRule.problems[0].reason, 'flags');

// Case sensitivity belongs to the author of the rule: the old code forced `i` on every pattern.
const upperOnly = ruleFor('/ABC/');
assert.equal(upperOnly.all[0].matcher.type, 'regex');
assert.equal(isArticleHidden(article('ABC news'), upperOnly), true);
assert.equal(isArticleHidden(article('abc news'), upperOnly), false, 'a /ABC/ rule stays case-sensitive');
assert.equal(isArticleHidden(article('ABC news'), ruleFor('/abc/i')), true, 'and /abc/i still folds case');

// `g` and `d` are honourable: dropping `g` is what keeps `test()` repeatable (no `lastIndex`
// leaking from one article to the next), and `d` only adds `match.indices`.
const globalRule = ruleFor('/spam/g');
assert.equal(globalRule.all[0].matcher.type, 'regex');
assert.deepEqual(globalRule.problems, []);
assert.equal(isArticleHidden(article('spam'), globalRule), true);
assert.equal(isArticleHidden(article('spam'), globalRule), true, 'a g flag cannot make the matcher stateful');

// A `/path/` whose tail is not a valid flag set stays a plain keyword, never a broken regex.
const pathRule = ruleFor('/r/programming');
assert.equal(pathRule.all[0].matcher.type, 'substring');
assert.deepEqual(pathRule.problems, [], 'a keyword is not a problem to report');
assert.equal(isArticleHidden(article('Rust 1.90 发布'), pathRule), false);

// A syntax error keeps the documented literal fallback, now with a reason attached.
const brokenRule = ruleFor('/[unclosed/');
assert.equal(brokenRule.all[0].matcher.type, 'substring');
assert.equal(brokenRule.problems[0].reason, 'syntax');
assert.equal(brokenRule.problems[0].applied, 'literal');
assert.equal(isArticleHidden(article('Literal /[unclosed/ match'), brokenRule), true);

// 3. Hit counting counts matches, not mutations.
// `countBuiltinRuleMatches` used to run `applyIngestionRules` on a copy, and that only mutates an
// article which is not already read/starred — so a digest rule matching 3 stored titles reported
// 1 when 2 of them were already read, and the rule panel said "已命中 1 篇".
const digestArticles = [
  { id: 'd1', feedId: 'f1', title: '每周回顾 #1', excerpt: '', author: '', read: false, starred: false },
  { id: 'd2', feedId: 'f1', title: '每周回顾 #2', excerpt: '', author: '', read: true, starred: false },
  { id: 'd3', feedId: 'f1', title: '每周回顾 #3', excerpt: '', author: '', read: true, starred: false },
  { id: 'd4', feedId: 'f1', title: 'Rust 和 WebGPU 的一年', excerpt: '', author: '', read: false, starred: false },
];
const digestCounts = countBuiltinRuleMatches(digestArticles, {});
assert.equal(digestCounts.get('builtinDigest').count, 3, 'already-read matches count too');
assert.equal(digestCounts.get('builtinDigest').samples.length, 3);
assert.deepEqual(digestArticles.map((entry) => entry.read), [false, true, true, false], 'counting stays read-only');

const digestRule = getBuiltinFilterRules({}).find((rule) => rule.id === 'builtinDigest');
const digestCompiled = compileFilterRules([{ ...digestRule, enabled: true }]);
assert.equal(ruleMatchesArticle(digestArticles[1], digestCompiled.all[0]), true, 'the predicate sees the match');
assert.equal(
  applyIngestionRules({ ...digestArticles[1] }, digestCompiled).readChanged,
  false,
  'while the mutation path does not — which is exactly why counting through it was wrong'
);

// 4. The compile cache key and the compiled object normalise a rule the same way.
// The key used `r.feedId ?? ''` and the compiler `r.feedId || ''`, so `feedId: 0` and `feedId:
// '0'` shared one cache entry while compiling to a global rule and a scoped one: whichever caller
// ran first decided what the other got, and a per-feed rule started hiding across every feed.
const numericFeed = compileFilterRules([
  { id: 'n1', pattern: 'spam', field: 'title', feedId: 0, action: 'hide', enabled: true },
]);
const stringFeed = compileFilterRules([
  { id: 'n1', pattern: 'spam', field: 'title', feedId: '0', action: 'hide', enabled: true },
]);
assert.equal(numericFeed, stringFeed, 'the two spellings share one compiled set');
assert.equal(numericFeed.all[0].feedId, '0', 'and it is scoped, not global');
assert.equal(isArticleHidden({ ...article('spam'), feedId: '0' }, numericFeed), true);
assert.equal(isArticleHidden({ ...article('spam'), feedId: 'f1' }, numericFeed), false, 'the scope still applies');

// Same class of bug for `pattern`: `pattern: 0` is the keyword "0", and it used to compile to "".
const numericPattern = compileFilterRules([
  { id: 'p1', pattern: 0, field: 'title', action: 'hide', enabled: true },
]);
assert.equal(numericPattern.all[0].pattern, '0');
assert.equal(numericPattern.all[0].matcher.type, 'substring');
assert.equal(isArticleHidden(article('Rust 1.90'), numericPattern), true);

// 5. The regex haystack is not silently truncated.
// The haystack used to be sliced at 1200 characters before `test()`, which changes what `$` and
// `\b` mean: the first title below does not end with 广告 (only its 1200-character prefix did),
// and the second one ends with it past the cut.
const anchorRule = ruleFor('/广告$/');
assert.equal(isArticleHidden(article(`${'x'.repeat(1197)}广告${'y'.repeat(400)}`), anchorRule), false, 'a $ anchor must see the real end of the title');
assert.equal(isArticleHidden(article(`${'x'.repeat(1400)}广告`), anchorRule), true, 'and a title past 1200 characters is searched whole');

// 6. Every valid rule keeps behaving exactly as before (the reader calls all of these).
const behaviourRules = compileFilterRules(sanitizeFilterRules([
  { id: 'h', pattern: '广告', field: 'title', action: 'hide' },
  { id: 'hl', pattern: 'Rust', field: 'title', action: 'highlight' },
  { id: 'mr', pattern: 'weekly digest', field: 'all', action: 'markRead', feedId: 'f1' },
  { id: 'st', pattern: 'Alice', field: 'author', action: 'star' },
]));
const adArticle = article('双十一广告专场');
assert.equal(isArticleHidden(adArticle, behaviourRules), true);
assert.deepEqual(matchingHideRules(adArticle, behaviourRules).map((rule) => rule.id), ['h']);
assert.equal(isArticleHighlighted(article('Rust 2026 Release'), behaviourRules), true);
assert.equal(isArticleHidden({ ...adArticle, filterExempt: true }, behaviourRules), false, 'a kept article is never hidden');
const ingested = article('Issue #1', { excerpt: 'Weekly Digest summary', author: 'Alice' });
const ingestOutcome = applyIngestionRules(ingested, behaviourRules);
assert.equal(ingestOutcome.readChanged, true);
assert.equal(ingestOutcome.starredChanged, true);
assert.equal(ingested.read, true);
assert.equal(ingested.starred, true);

// 7. formatFileSize rounds first, then chooses the unit.
// The unit used to come from the raw number and `Math.round` ran afterwards, so 1048575 printed
// "1024 KB", 1023 printed "1023 B", and the print style flipped one step early (10239 -> "10.0 KB"
// beside 10240 -> "10 KB").
assert.equal(formatFileSize(0), '0 KB');
assert.equal(formatFileSize(512), '512 B');
assert.equal(formatFileSize(1023), '1.0 KB');
assert.equal(formatFileSize(1024), '1.0 KB');
assert.equal(formatFileSize(1536), '1.5 KB');
assert.equal(formatFileSize(10239), '10 KB');
assert.equal(formatFileSize(10240), '10 KB', 'the same style on both sides of the boundary');
assert.equal(formatFileSize(1048575), '1.0 MB', 'never "1024 KB"');
assert.equal(formatFileSize(200 * 1024), '200 KB');
assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
assert.equal(formatFileSize(3 * 1024 * 1024 * 1024), '3.0 GB');
assert.ok(!formatFileSize(1048575).includes('1024'), 'no unit is ever printed at its own threshold');

// 8. The shared refresh/import summaries never interpolate nonsense.
// The popup passes `state.feeds.length`, which is still 0 before the first load finishes — so a
// run where the only attempted feed failed printed "刷新完成，新增 0 篇（1 个源失败）".
const httpFail = MESSAGES.zh_CN.errorHttp.replace('{status}', '500');
assert.equal(
  refreshSummary({ ok: true, newCount: 0, errors: [{ error: 'HTTP 500' }], skipped: 0 }, 0),
  MESSAGES.zh_CN.feedFetchFailed.replace('{error}', httpFail),
  'an unknown feed count means "cannot know it was partial", not "partial"'
);
assert.equal(
  refreshSummary({ ok: true, newCount: 0, errors: [], skipped: 0 }, 3),
  MESSAGES.zh_CN.refreshNoNew
);
// `cooling` is a count. A boolean in that field used to be interpolated verbatim ("true 个订阅源").
assert.equal(
  refreshSummary({ ok: true, newCount: 3, errors: [], skipped: 0, cooling: true }, 2),
  MESSAGES.zh_CN.refreshComplete.replace('{count}', '3'),
  'a non-numeric cooling value is not printed at all'
);
assert.equal(
  refreshSummary({ ok: true, newCount: 3, errors: [], skipped: 0, cooling: 2 }, 2),
  `${MESSAGES.zh_CN.refreshComplete.replace('{count}', '3')} · ${MESSAGES.zh_CN.refreshCooling.replace('{n}', '2')}`
);
// The truncation clause mentions a limit only when the caller actually supplied one.
const noLimitImport = importResultMessage({ added: 2, limitSkipped: 4 });
assert.equal(noLimitImport, MESSAGES.zh_CN.opmlImportTruncatedNoMax.replace('{count}', '2').replace('{skipped}', '4'));
assert.ok(!noLimitImport.includes('（最多'), 'no empty "（最多  个）" clause');
assert.equal(
  importResultMessage({ added: 2, limitSkipped: 4, max: '' }),
  noLimitImport,
  'an empty max is as unknown as a missing one'
);
assert.equal(
  importResultMessage({ added: 2, limitSkipped: 4, max: 100 }),
  MESSAGES.zh_CN.opmlImportTruncated.replace('{count}', '2').replace('{skipped}', '4').replace('{max}', '100')
);
assert.equal(importResultMessage({ added: 0, limitSkipped: 0 }), MESSAGES.zh_CN.opmlImportEmpty);

// 9. t() interpolates in one pass.
// Replacing variable by variable left `{n}` in the output when no vars were passed, printed
// "undefined 篇" for an undefined value, and let one value's text be eaten by a later pass.
assert.equal(t('ruleHitCount'), MESSAGES.zh_CN.ruleHitCount, 'a missing variable leaves the placeholder visible');
assert.equal(t('ruleHitCount', { n: 7 }), MESSAGES.zh_CN.ruleHitCount.replace('{n}', '7'));
assert.equal(t('ruleHitCount', { n: undefined }), MESSAGES.zh_CN.ruleHitCount.replace('{n}', ''), 'undefined prints as empty');
assert.equal(t('ruleHitCount', { n: null }), MESSAGES.zh_CN.ruleHitCount.replace('{n}', ''), 'so does null');
const onePass = t('refreshPartialError', { count: '{failed}', failed: 3 });
assert.ok(onePass.includes('{failed}'), 'a value that looks like a placeholder is not re-interpolated');
assert.ok(onePass.includes('3'), 'while the real variable is replaced');
assert.equal(t('noSuchKey'), 'noSuchKey', 'an unknown key falls back to its own name');

// 10. OPML: `htmlUrl` is scheme-checked, and attributes survive a round trip.
// `htmlUrl` becomes the base URL of every relative link in an article body, so a
// `htmlUrl="javascript:alert(1)"` in an imported file used to re-point a whole feed.
const gatedEntries = parseOpml(`<opml version="2.0"><body>
  <outline text="Script" xmlUrl="https://script.example/rss" htmlUrl="javascript:alert(1)" />
  <outline text="Data" xmlUrl="https://data.example/rss" htmlUrl=" data:text/html,hi " />
  <outline text="Site" xmlUrl="https://site.example/rss" htmlUrl="https://site.example/" />
  <outline text="Upper" xmlUrl="https://upper.example/rss" htmlUrl="HTTPS://Upper.example/" />
</body></opml>`);
assert.deepEqual(
  gatedEntries.map((entry) => entry.siteUrl),
  ['', '', 'https://site.example/', 'HTTPS://Upper.example/'],
  'only http(s) site URLs are stored'
);

// Control characters are not legal XML 1.0 and the five entities do not cover a raw newline: a
// conforming parser normalises it to a space inside an attribute, so the round trip was lossy.
const trickyXml = generateOpml([
  { title: 'a\nb', url: 'https://x.example/rss', siteUrl: 'https://x.example/', folder: 'c\u0000d' },
]);
assert.ok(trickyXml.includes('text="a&#10;b"'), 'a newline is written as a character reference');
assert.ok(!trickyXml.includes('\u0000'), 'XML-illegal control characters are stripped');
assert.ok(
  !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(trickyXml),
  'nothing XML cannot represent reaches the file'
);
const trickyRoundTrip = parseOpml(trickyXml);
assert.equal(trickyRoundTrip[0].title, 'a\nb', 'the parser gets the newline back');
assert.equal(trickyRoundTrip[0].folder, 'cd', 'the control character is gone and the rest of the folder survives');
assert.equal(trickyRoundTrip[0].url, 'https://x.example/rss');

// 11. Hydrating icons does not overwrite an icon the code already set, and an unknown name is
// visible instead of a blank box. `setIcon(btn, 'moon')` followed by `hydrateIcons()` used to
// flip the theme button back to the markup's "contrast".
const { installGlobals } = await import('./dom-shim.mjs');
const { doc } = installGlobals({
  html: '<div id="host"><span id="theme" data-icon="contrast"></span></div>',
  url: 'chrome-extension://test/reader.html',
});
const { createIcon, hydrateIcons, setIcon } = await import('../src/lib/icons.js');
const themeSpan = doc.getElementById('theme');
const host = doc.getElementById('host');

hydrateIcons(doc);
assert.ok(themeSpan.querySelector('svg'), 'the placeholder becomes a real icon');
assert.equal(themeSpan.getAttribute('data-icon'), 'contrast', 'the markup keeps its declaration');
assert.ok(themeSpan.hasAttribute('data-icon-hydrated'), 'and records the work as done');
const contrastPath = createIcon('contrast').childNodes[0].getAttribute('d');
assert.equal(themeSpan.querySelector('svg').childNodes[0].getAttribute('d'), contrastPath);

const moonPath = createIcon('moon').childNodes[0].getAttribute('d');
setIcon(themeSpan, 'moon');
assert.equal(themeSpan.querySelector('svg').childNodes[0].getAttribute('d'), moonPath);
hydrateIcons(doc);
assert.equal(
  themeSpan.querySelector('svg').childNodes[0].getAttribute('d'),
  moonPath,
  'a second hydration leaves a live icon alone'
);

// A placeholder created later (markup rebuilt on a language switch) is still hydrated.
const freshSpan = doc.createElement('span');
freshSpan.setAttribute('data-icon', 'star');
host.appendChild(freshSpan);
hydrateIcons(doc);
assert.ok(freshSpan.querySelector('svg'), 'a new placeholder is hydrated as before');

// An unknown name must warn once per name and draw a placeholder, not an invisible empty box.
const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => warnings.push(args.join(' '));
let unknownIcon;
try {
  unknownIcon = createIcon('nope');
  createIcon('nope');
} finally {
  console.warn = realWarn;
}
assert.equal(warnings.length, 1, 'one warning per unknown name, not one per render');
assert.ok(warnings[0].includes('nope'), 'and it names the icon');
assert.ok(unknownIcon.childNodes.length > 0, 'the fallback has geometry');
assert.equal(unknownIcon.getAttribute('data-icon-unknown'), 'nope', 'and is tagged for the test/DOM');

/* ------------------------------------------------- whitespace folding is unchanged */

// The search haystack folds every whitespace run to one space. That pass is now guarded (test
// first, replace only when there is something to fold) and the redundant `all` copy — a second
// full lowercase pass that nothing ever read — is gone. The guard MUST be byte-identical to the
// unconditional replace, including the non-global-vs-global trap: `replace` with a non-global
// regex rewrites only the FIRST match, which silently left runs unfolded.
{
  const fold = (s) => s.replace(/\s+/g, ' ').toLowerCase();
  const cases = [
    'Title\nExcerpt\nAuthor',
    'A title that\nwraps',
    'A  double  spaced',
    'tabs\there\tand\tthere',
    'CRLF\r\ninside',
    '  both  ',
    '中文\n\n多行   内容',
    'form\ffeed',
    'no whitespace at all',
    '',
  ];
  for (const title of cases) {
    const article = { title, excerpt: 'a  b', author: 'x\ty' };
    assert.equal(
      getArticleSearchText(article),
      fold(`${title}\na  b\nx\ty`),
      `the folded haystack matches an unconditional replace for ${JSON.stringify(title)}`
    );
  }
  // The excerpt and author are part of the haystack; a run inside either must fold too.
  assert.equal(getArticleSearchText({ title: 't', excerpt: 'a\n\nb', author: '' }), fold('t\na\n\nb\n'));
  // The haystack is `title\nexcerpt\nauthor`, so an empty author leaves a trailing separator
  // that folds to a trailing space. Compare against the reference fold rather than a guess.
  assert.equal(
    getArticleSearchText({ title: 't', excerpt: '', author: 'A\tB' }),
    fold('t\n\nA\tB')
  );
}

/* ------------------------------------- the ReDoS guard also covers bounded outer repeats */

// The guard only inspected a group whose *own* quantifier was unbounded, and it documented
// "a bounded outer quantifier only repeats a fixed number of times and is safe". That is false
// from 4 on: `(a+){10}` gives the backtracker C(n-1, 9) ways to split a run of n. Measured on a
// 30-character title: `/(a+){10}b/` 868 ms, `/(a{1,3})+b/` 926 ms, both growing exponentially —
// and titles are capped at 512 characters.
{
  const downgraded = (pattern) => {
    const compiled = compileFilterRules([
      { id: 'r1', pattern, field: 'title', action: 'hide', feedId: '' },
    ]);
    return compiled.all[0]?.matcher?.type !== 'regex';
  };
  assert.ok(downgraded('/(a+){10}b/'), 'a bounded outer repeat of a quantified group is not compiled');
  assert.ok(downgraded('/(a+){5}b/'), 'five repetitions are enough to blow up');
  assert.ok(downgraded('/(a{1,3})+b/'), 'a bounded inner repeat under an unbounded group is not compiled');
  assert.ok(downgraded('/(?:a{2,3})+b/'), 'and the same through a non-capturing group');
  // Two repetitions are *not* cheap when the group can stop anywhere — see the measurement in
  // the `splittable` block above (`/(a+){2}z/` is 600 ms on a 512-character title).
  assert.ok(downgraded('/(a+){2}/'), 'a group that can stop anywhere is refused even at two repetitions');
  // …without over-reaching: a group whose body ends in a required character, a group with no
  // quantifier inside, and a plain literal all stay regexes.
  assert.ok(!downgraded('/(a+b){2}/'), 'a group that cannot stop anywhere stays a regex');
  assert.ok(!downgraded('/(ab){2}/'), 'a group with no quantifier inside stays a regex');
  assert.ok(!downgraded('/abc/i'), 'a plain pattern stays a regex');
  // The shipped pack must still compile to regexes; a downgrade here would silently disable it.
  const pack = compileFilterRules([], {});
  assert.equal(pack.problems.length, 0, 'no built-in rule is reported as unsafe');
}

// `\B` is a zero-width assertion between word characters, so it constrains nothing — unlike
// `\b`, which genuinely requires a boundary. Counting its `B` as a required character let
// `/\w+\B\w+\B\w+\Bz/` look like a safe flat pattern: 3.8 s on a 512-character title.
{
  const compiled = compileFilterRules([
    { id: 'r1', pattern: '/\\w+\\B\\w+\\B\\w+\\Bz/', field: 'title', action: 'hide', feedId: '' },
  ]);
  assert.notEqual(compiled.all[0]?.matcher?.type, 'regex', 'a \\B-separated quantifier run is not compiled');
  const wordBoundary = compileFilterRules([
    { id: 'r1', pattern: '/\\bsponsored\\s+post\\b/', field: 'title', action: 'hide', feedId: '' },
  ]);
  assert.equal(wordBoundary.all[0]?.matcher?.type, 'regex', 'a real \\b-separated pattern still compiles');
}

console.log('FILTER REGRESSIONS PASSED: ReDoS guard on ungrouped quantifier runs (timed) + zero-width-group disguises + bounded-group and shipped-pack safety, unsafe/syntax/flags descriptors and flag honouring (v/y refused, g/d dropped, no forced i), already-read hit counting, compile-key/compiler agreement (feedId 0 vs "0", pattern 0), untruncated regex haystack, unchanged hide/highlight/ingestion behaviour, formatFileSize boundaries, refreshSummary/importResultMessage interpolation, one-pass t(), OPML htmlUrl gate + control-character round trip, and icon re-hydration + unknown-name fallback verified.');
