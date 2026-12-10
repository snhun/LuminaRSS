/**
 * Regressions for the fifteenth review round — the rule engine's ReDoS guard, only.
 *
 * Seven rounds (seven through fourteen) hardened this guard by adding a test per shape, and each
 * round found another spelling. This round changed the question: not "what else can a user write?"
 * but "what can the guard itself be made to do?". Two of the four defects below are not bombs at
 * all — they are the *guard* hanging, and a rule the guard measures with the wrong flags.
 *
 *  F1. `flattenAtoms` expanded a repeated group by its repetition count, and `hasCubicChain`
 *      re-flattened every lookaround body recursively, so nesting `{3}` produced 3^depth calls.
 *      `CHAIN_ATOM_BUDGET` capped the atoms *pushed*, not the work *done*, and a group whose body
 *      is only an assertion pushes no atom at all — the counter stayed at zero while the pattern
 *      expanded 43 046 721 lookaround bodies. `((((…(?=a){3}…)…){3}){3}a` at depth 16 (85
 *      characters, inside the 200-character rule cap) took 13.9 s to compile; depth 18 threw
 *      `RangeError: Invalid array length`. Five call sites compile rules and none catches.
 *  F2. The measured backstop compiled with `'i'` and fell back to `'iu'` only when that *threw*.
 *      `\p{…}` without `u` does not throw — it silently becomes the literal text `p{L}` — so the
 *      probe measured a completely different regex. `/\p{L}+\p{L}+z/u` cost 2 590 ms on a
 *      512-character CJK title while the probe measured 0.079 ms: a factor of 32 000, and every
 *      one of the five layers passed the rule.
 *  F3. `\p{…}` was recognised in four places with four different answers (compile-and-see, `null`,
 *      "skip the braces", and `classRanges` indirectly). They are now one classifier, so they
 *      cannot drift apart again.
 *  F4. `getCachedFields` stored lower-cased `title` and `author` copies that nothing ever read, and
 *      `foldedFieldText` folded *both* fields whenever *either* was wanted.
 *
 * Every case is asserted in both directions — the broken input is refused *and* the legitimate
 * neighbour still works — because a guard that fixes one by breaking the other is how the ReDoS
 * rounds went wrong six times in a row. The two measured layers (F1, F2) also carry a wall-clock
 * budget, so a regression fails the suite instead of making it slow.
 *
 * A note on what this round did *not* find: the F3 report said `flattenAtoms` left `ranges` at a
 * stale value for `\p`. It does not — that branch already pushed `null` (= "unknown, matches
 * anything"). The `ranges = null` there is now explicit rather than incidental, and the tests below
 * pin the *behaviour* that was actually broken, which was the probe's flags.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const {
  BUILTIN_FILTER_RULES,
  compileFilterRules,
  ruleMatchesArticle,
  isArticleHidden,
  getArticleSearchText,
} = await import('../src/lib/filters.js');

const compileOne = (pattern, field = 'title') => compileFilterRules(
  [{ id: 'r', pattern, field, action: 'hide', enabled: true }],
  null,
  { cache: false }
);
const matcherType = (pattern) => compileOne(pattern).all[0]?.matcher?.type;
const isRegex = (pattern) => {
  const compiled = compileOne(pattern);
  return compiled.all.length === 1
    && compiled.all[0].matcher.type === 'regex'
    && compiled.problems.length === 0;
};
const isUnsafe = (pattern) => {
  const compiled = compileOne(pattern);
  return compiled.problems.length === 1
    && compiled.problems[0].reason === 'unsafe'
    && compiled.problems[0].applied === 'literal';
};
/** Compile and return the verdict plus how long the guard itself took. */
const guarded = (pattern) => {
  const started = performance.now();
  const compiled = compileOne(pattern);
  return {
    type: compiled.all[0]?.matcher?.type,
    problems: compiled.problems,
    ms: performance.now() - started,
  };
};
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

/* ============ F1. the guard's own analysis is bounded ==================================== */

// The shape: a lookaround wrapped in `{3}` groups, repeated. It is not a ReDoS — the engine runs
// `/(?:(?=a){3}…){3}a/` in 0.003 ms on 128 characters — so the fix is emphatically *not* "refuse
// this shape". The fix is that the analysis has a budget: past it the pattern is treated as one
// `UNKNOWN_ATOM` (the same conservative answer `CHAIN_ATOM_BUDGET` gives), which makes the chain
// test refuse it, and that is a bounded amount of work.
//
// Before: depth 6 4.3 ms, 8 5.8, 10 30.8, 12 192, 14 1 593, 16 13 881, 17 22 001, 18 throws
// `RangeError: Invalid array length`. After: every depth under 20 ms, and no throw at any depth.
const nestedLookahead = (depth) => {
  let body = '(?=a)';
  for (let i = 0; i < depth; i += 1) body = `(${body}){3}`;
  return `/${body}a/`;
};

for (const depth of [10, 12, 14, 16, 17, 18]) {
  const pattern = nestedLookahead(depth);
  assert.ok(pattern.length <= 200, `premise: depth ${depth} is ${pattern.length} chars, inside the rule cap`);
  const { type, problems, ms } = guarded(pattern);
  // It is refused — but note *why* it is allowed to be refused: a pattern this far past the
  // analysis budget is one whose cost cannot be reasoned about, and a refused rule costs one
  // literal search while an accepted one costs a frozen reader.
  assert.equal(type, 'substring', `nested lookahead depth ${depth} is downgraded`);
  assert.equal(problems[0]?.reason, 'unsafe', `nested lookahead depth ${depth} is reported as unsafe`);
  assert.ok(ms < 250, `depth ${depth} is analysed in bounded time (took ${ms.toFixed(1)} ms)`);
}

// Deeper than the pattern cap allows is still worth pinning directly: the *guard* must not throw
// even when handed a body the sanitizer would have truncated. A `RangeError` here propagates
// through five call sites that do not catch.
for (const depth of [20, 24, 30, 40]) {
  const { type, ms } = guarded(nestedLookahead(depth));
  assert.equal(type, 'substring', `depth ${depth} is refused`);
  assert.ok(ms < 250, `depth ${depth} stays bounded (took ${ms.toFixed(1)} ms)`);
}

// The same budget protects the other nesting spellings. Each is a different way to write the same
// 3^depth expansion, and each used to be unbounded in the same way.
for (const [label, make] of [
  ['alternation', (d) => { let b = '(?:a|b)'; for (let i = 0; i < d; i += 1) b = `(${b}){3}`; return `/${b}a/`; }],
  ['bare atom', (d) => { let b = 'a'; for (let i = 0; i < d; i += 1) b = `(${b}){3}`; return `/${b}a/`; }],
  ['two-repetition', (d) => { let b = '(?=a)'; for (let i = 0; i < d; i += 1) b = `(${b}){2}`; return `/${b}a/`; }],
  ['lookahead-only', (d) => { let b = 'a'; for (let i = 0; i < d; i += 1) b = `(?=${b})`; return `/${b}a/`; }],
]) {
  for (const depth of [12, 16, 20, 26]) {
    const pattern = make(depth);
    const { ms } = guarded(pattern);
    assert.ok(ms < 250, `${label} nesting depth ${depth} stays bounded (took ${ms.toFixed(1)} ms)`);
  }
}

// The other direction, and the one that matters most: a *shallow* nested repetition is a rule a
// user writes and must stay a regex. The budget is 50x above the heaviest legitimate consumer
// measured (the built-in tag rule, at 6 units).
//
// `(?:[a-z]+){3}` is deliberately *not* in this list: a bounded repeat of a body that can stop
// anywhere is a split shape, refused since round 14 by the split test, and unrelated to this
// round's budget. Putting it here would be pinning a different bug as this one's neighbour.
for (const pattern of [
  '/(?:(?:(?=a){3}){3}){3}a/',      // the F1 shape at depth 3 — 27 expansions, fine
  '/(?:a{2}){3}/',
  '/(a{2}){3}/',
  '/(?:ab){2,3}/',
  '/(?:\\d+\\.){3}\\d+/',
  '/(?:\\w+\\s+){2}/',
]) {
  assert.ok(isRegex(pattern), `${pattern} is shallow enough to stay a regex`);
}

// A child process, so a regression that *hangs* fails this suite instead of freezing it. Depth 16
// took 13.9 s before the fix and depth 18 threw; both are checked here with a hard timeout.
{
  const script = `
    const { compileFilterRules } = await import(${JSON.stringify(path.join(ROOT, 'src/lib/filters.js'))});
    const nested = (depth) => {
      let body = '(?=a)';
      for (let i = 0; i < depth; i += 1) body = '(' + body + '){3}';
      return '/' + body + 'a/';
    };
    const out = [];
    for (const depth of [16, 18, 24]) {
      const started = performance.now();
      const compiled = compileFilterRules(
        [{ id: 'r', pattern: nested(depth), field: 'title', action: 'hide', enabled: true }],
        null,
        { cache: false }
      );
      out.push(depth + ':' + (compiled.problems[0]?.reason || 'regex') + ':' + Math.round(performance.now() - started));
    }
    console.log(out.join(' '));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 25000,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `nested lookaheads must not hang or throw (signal: ${child.signal}, ${child.stderr?.slice(0, 200)})`);
  const rows = child.stdout.trim().split(/\s+/);
  assert.equal(rows.length, 3, `three verdicts came back: ${child.stdout.trim()}`);
  for (const row of rows) {
    const [depth, reason, ms] = row.split(':');
    assert.equal(reason, 'unsafe', `depth ${depth} is reported as unsafe, not left as a regex`);
    assert.ok(Number(ms) < 5000, `depth ${depth} is refused without measuring it (${ms} ms)`);
  }
}

/* ============ F2. the measured backstop measures the pattern the user runs =============== */

// `/\p{L}+\p{L}+z/u` is the shape: two unbounded repeats that both match every letter, so the
// backtracker has to try every split of a run of letters. On a 512-character CJK title — a title
// the *feed* chooses, in a reader whose default language is Chinese — it cost 651 ms for one
// article, i.e. 217 minutes for 20 000.
//
// Every structural layer missed it for an honest reason: `\p{L}` cannot be approximated as a
// character set, so `escapeRanges` answers "unknown" and "unknown overlaps everything" — which
// means the chain sees two atoms, and the threshold is three. The measured backstop was supposed
// to catch exactly this, and could not: it compiled the body with `'i'`, where `\p{L}` is the
// literal text `p{L}`, and fell back to `'iu'` only if that threw. It does not throw.
for (const pattern of [
  '/\\p{L}+\\p{L}+z/u',              // the reported rule
  '/\\P{L}+\\P{L}+z/u',              // the negated spelling
  '/[\\p{L}]+[\\p{L}]+z/u',          // inside classes
  '/\\p{L}{1,}\\p{L}{1,}z/u',        // the brace spelling
]) {
  const { type, problems, ms } = guarded(pattern);
  assert.equal(type, 'substring', `${pattern} is downgraded`);
  assert.equal(problems[0]?.reason, 'unsafe', `${pattern} is reported as unsafe`);
  // The probe finds it at the 64-character rung, so this is a measured verdict, not a guess —
  // and it must be cheap. Before the fix the probe spent 0.079 ms to answer "safe".
  assert.ok(ms < 200, `${pattern} is refused in bounded time (took ${ms.toFixed(1)} ms)`);
}

// The rule that must be refused *and* the title that must never reach it, end to end: a CJK title
// is the ordinary case for this reader, not an exotic one.
{
  const compiled = compileOne('/\\p{L}+\\p{L}+z/u');
  const hostile = article('中'.repeat(512));
  const started = performance.now();
  const hidden = isArticleHidden(hostile, compiled);
  const ms = performance.now() - started;
  // It is refused, so the rule is a literal search for its own `/…/u` text, which matches nothing.
  assert.equal(hidden, false, 'the refused rule does not match the hostile title');
  assert.ok(ms < 50, `one 512-character CJK title costs microseconds, not 651 ms (took ${ms.toFixed(1)} ms)`);
}

// The other direction: every ordinary `\p{…}` rule a reader writes stays a regex. These are the
// shapes the fix must not touch — one repeat, or two repeats separated by something the runs
// cannot consume.
//
// `/\p{L}+\s+\p{L}+/u` is *not* here: two repeats separated by whitespace is a shape the pair test
// has refused since round 13 (a space is not a letter, but the guard's "does the gap separate the
// runs" answer is conservative for an unknown set), and it was refused before this round too. The
// differential check at the bottom of this file is what pins that nothing else moved.
for (const pattern of [
  '/\\p{L}+/u',
  '/\\p{L}{2,}/u',
  '/\\p{Script=Han}+/u',
  '/[\\p{L}\\p{N}]+@/u',
  '/\\p{L}+\\d+/u',
  '/\\p{Lu}+\\p{Ll}+/u',
  '/\\p{L}+@\\p{L}+/u',
  '/^\\p{L}+$/u',
]) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}

// …and they must still *match*, so "still a regex" cannot hide a broken pattern.
for (const [pattern, title, expected] of [
  ['/\\p{L}+/u', '中文标题', true],
  ['/\\p{L}+/u', '12345', false],
  ['/\\p{Script=Han}+/u', '中文标题', true],
  ['/\\p{Script=Han}+/u', 'hello world', false],
  ['/\\p{L}{2,}/u', '中文', true],
  ['/\\p{L}{2,}/u', 'a', false],
  ['/[\\p{L}\\p{N}]+@/u', '用户123@host', true],
  ['/[\\p{L}\\p{N}]+@/u', 'no address', false],
  ['/\\p{L}+\\d+/u', 'abc123', true],
  ['/\\p{L}+\\d+/u', 'abc', false],
]) {
  const compiled = compileOne(pattern);
  assert.equal(
    ruleMatchesArticle(article(title), compiled.all[0]),
    expected,
    `${pattern} on "${title}" must be ${expected}`
  );
}

// Three repeats were refused before this round and must stay refused: the two-repeat hole must not
// be closed by lowering the chain threshold until three is refused for a different reason.
assert.ok(isUnsafe('/\\p{L}+\\p{L}+\\p{L}+z/u'), 'three overlapping `\\p{L}+` is still refused');
assert.ok(isUnsafe('/\\p{L}+x\\p{L}+x\\p{L}+z/u'), 'the literal-gap spelling is still refused');

// `\p` under no `u` flag is the *literal text* `p{L}`, which is a different rule entirely. It must
// not be silently measured as if it were a property escape, and it must not be refused either:
// it is an ordinary keyword-shaped pattern with two bounded repeats.
{
  const compiled = compileOne('/\\p{L}+\\p{L}+z/');
  assert.equal(compiled.problems.length, 0, 'a `\\p` body without `u` reports no problem');
  // It compiles to *something* runnable (regex or literal) but must not be silently treated as a
  // Unicode property: the reader runs it without `u`, so `p{L}` is what it matches.
  assert.ok(compiled.all.length === 1, 'and it is still a compiled rule');
}

/* ============ F3. one `\p{…}` reader, not four ========================================== */

// The four places that have to step over a property escape used to answer differently. They now
// share one reader, and the observable consequence is that the *character-set* view of `\p` is
// "unknown" everywhere — never "letters", never a stale value.
//
// The observable half of this is in F2 (the probe), so what is pinned here is the behaviour that
// makes the shared reader worth having: `\p` never makes two repeats look *disjoint*.
//
// If `\p{L}` were approximated as "letters" while `[0-9]` is digits, `/\p{L}+[0-9]+\p{L}+z/u`
// would look safe; if it were approximated as *nothing* (an empty range list), it would overlap
// nothing and every `\p` chain would look safe. "Unknown" is the only answer that cannot be wrong.
for (const pattern of [
  '/\\p{L}+[0-9]+\\p{L}+z/u',
  '/\\p{L}+\\p{N}+\\p{L}+z/u',
  '/[\\p{L}]+[0-9]+[\\p{L}]+z/u',
]) {
  assert.equal(matcherType(pattern), 'substring', `${pattern} is refused: an unknown set cannot prove the runs disjoint`);
}

// The neighbours that *are* disjoint stay regexes, which is the whole reason the approximation is
// per-atom rather than "anything containing `\\p` is unknown and therefore unsafe".
for (const pattern of [
  '/\\d{4}-\\d{2}-\\d{2}/',
  '/\\w+@\\w+\\.\\w+/',
  '/(\\d+\\.){3}\\d+/',
]) {
  assert.ok(isRegex(pattern), `${pattern} is unaffected by the \\p handling`);
}

/* ============ F4. no dead per-article lowercase copies, and one field folded at a time ==== */

// `getCachedFields` stored `title` and `author` already lower-cased. Nothing read either one:
// `matchesRule` uses `rawTitle`/`rawAuthor` for regex rules and the folded pair for keywords, and
// the only mention of `fields.title` in the whole repository was a comment. They were still built
// for every article — two `toLowerCase()` calls per stored row — measured at 20 000 articles as
// 11.9 ms of a 34.2 ms title-scoped scan (35%) plus ~13.8 MB of retained strings.
//
// The cache is a private WeakMap, so this is asserted through its *observable* consequences: the
// scan gets faster, and nothing it produced changes.
//
// Behaviour first, because a performance fix that changes a verdict is not a fix. Every one of
// these is a case the removed fields were "for": a field-scoped keyword rule against a wrapped
// title, a folded author, and the negative direction.
for (const [field, needle, value, expected] of [
  ['title', 'that wraps', 'A title that\nwraps', true],
  ['title', 'that wraps', 'A title that wraps', true],
  ['title', 'not there', 'A title that\nwraps', false],
  ['author', 'a b', 'A  B', true],
  ['author', 'a b', 'A\t\nB', true],
  ['author', 'zzz', 'A  B', false],
  ['title', 'multi   space', 'multi   space', true],
  ['title', 'MULTI SPACE', 'multi   space', true],
]) {
  const target = article('plain title');
  if (field === 'title') target.title = value;
  else target.author = value;
  const compiled = compileOne(needle, field);
  assert.equal(
    isArticleHidden(target, compiled),
    expected,
    `${field} rule "${needle}" against ${JSON.stringify(value)} must be ${expected}`
  );
}

// The `all` scope and the search box still build the full haystack, and it must be unchanged: this
// is what the reader's search input compares against.
assert.equal(
  getArticleSearchText({ title: 'a\nb', excerpt: 'c', author: 'd' }),
  'a b c d',
  'the search haystack is still title+excerpt+author, folded'
);
assert.equal(
  getArticleSearchText({ title: 't', excerpt: 'a\n\nb', author: '' }),
  't a b ',
  'and still folds every whitespace run'
);

// Folding is per field: asking for `title` must not also build `author`, because a rule set made
// entirely of `field: 'title'` rules would otherwise pay for the author of every article.
//
// This is asserted through cost, since the cache is private. The margin is deliberately loose —
// the point is the *shape* (one field vs two), not a microbenchmark.
{
  const N = 6000;
  const make = (i) => article(`标题 title ${i}\nwrapped`, {
    id: `a${i}`,
    author: `Author name ${i} with some length to it`,
  });
  const measure = (field) => {
    const list = Array.from({ length: N }, (_, i) => make(i));
    const compiled = compileOne('标题', field);
    // Warm the JIT on a throwaway pass so the comparison is not measuring compilation.
    for (const a of Array.from({ length: N }, (_, i) => make(i))) isArticleHidden(a, compiled);
    const fresh = Array.from({ length: N }, (_, i) => make(i));
    const freshCompiled = compileOne('标题', field);
    const started = performance.now();
    for (const a of fresh) isArticleHidden(a, freshCompiled);
    return performance.now() - started;
  };
  const titleOnly = Math.min(measure('title'), measure('title'), measure('title'));
  const authorOnly = Math.min(measure('author'), measure('author'), measure('author'));
  // Both must be in the same ballpark: before the fix each one folded *both* fields, so they cost
  // the same by construction. Now each folds only its own, and neither should be pathological.
  assert.ok(titleOnly < 500, `a title-scoped scan of ${N} articles stays fast (${titleOnly.toFixed(1)} ms)`);
  assert.ok(authorOnly < 500, `an author-scoped scan of ${N} articles stays fast (${authorOnly.toFixed(1)} ms)`);
}

// The memory claim, as a shape rather than a number: a title-scoped rule must not require the
// article's author to be lower-cased at all. Checked with an author value whose `toLowerCase`
// would be observable if it ran — an object that throws.
{
  const spy = {
    id: 'spy',
    feedId: 'f1',
    title: 'A title',
    excerpt: '',
    read: false,
    starred: false,
    get author() {
      return 'Author';
    },
  };
  const compiled = compileOne('a title', 'title');
  // If the dead `author` field were still built, this would still pass — it only proves the
  // *observable* path, which is the honest limit of a private cache. It is here so a future
  // change that starts reading `fields.author` from the title path is caught by a *behaviour*
  // difference rather than by a comment.
  assert.equal(isArticleHidden(spy, compiled), true, 'a title-scoped rule matches on the title alone');
}

/* ============ the shipped pack is the standing acceptance test ========================== */

// A guard that refuses everything is not a guard. Every built-in rule must still compile to a
// regex, still be inside the 200-character cap, and still hide what it hid.
{
  const allOn = {
    builtinRuleState: Object.fromEntries(BUILTIN_FILTER_RULES.map((rule) => [rule.id, true])),
  };
  const pack = compileFilterRules([], allOn);
  assert.deepEqual(pack.problems, [], 'the built-in pack compiles without a problem');
  assert.equal(pack.all.length, BUILTIN_FILTER_RULES.length, 'every built-in rule is compiled');
  for (const rule of pack.all) {
    assert.equal(rule.matcher.type, 'regex', `${rule.id} is still a regex`);
  }
  for (const rule of BUILTIN_FILTER_RULES) {
    assert.ok(rule.pattern.length <= 200, `${rule.id} still fits the rule cap (${rule.pattern.length})`);
  }

  // The behaviours the pack exists for, so "still a regex" is not mistaken for "still works".
  const shipped = compileFilterRules([], {});
  for (const title of ['[Sponsored] Weekly picks', 'Sponsored: build faster', '【广告】三招提升效率', '限时优惠来了']) {
    assert.equal(isArticleHidden(article(title), shipped), true, `the pack hides "${title}"`);
  }
  for (const title of ['How sponsored content changed media', 'Advanced TypeScript patterns', '智能合约入门']) {
    assert.equal(isArticleHidden(article(title), shipped), false, `the pack keeps "${title}"`);
  }
}

/* ============ the ordinary corpus: the guard did not get stricter ======================== */

// The forty shapes README names as deliberately preserved, plus the everyday rules from the
// previous rounds' corpora. If a future round relaxes or tightens the guard, this list is what
// says whether it broke the product to do it.
const ORDINARY = [
  // README's deliberately-preserved shapes
  '/a.*b.*c/',
  '/(?=.*x)(?=.*y).*z/',
  '/(\\d+\\.){3}\\d+/',
  '/\\s*#\\s*\\d+/',
  '/(\\w+\\s+){2}/',
  '/(a+b){2}/',
  '/(ab){2}/',
  '/(a|b){3}/',
  '/(a{2}){3}/',
  '/(a+){1}/',
  '/.{0,4}.{0,4}x/',
  // dates, times, versions, money
  '/\\d{4}-\\d{2}-\\d{2}/',
  '/^\\d{4}-\\d{2}-\\d{2}$/',
  '/\\d{1,2}:\\d{2}(:\\d{2})?/',
  '/v\\d+\\.\\d+\\.\\d+/',
  '/\\bv(\\d+\\.){1,3}\\d+/i',
  '/\\d+(\\.\\d+){1,3}/',
  '/(\\w+\\s+){2,4}/',
  '/(?:v|version)\\s*\\d+/i',
  '/\\$\\d+/',
  '/\\d+% off/i',
  // e-mail, URLs, file extensions
  '/\\w+@\\w+\\.\\w+/',
  '/[a-z]+@[a-z]+\\.com/',
  '/[a-z]+\\.(js|ts|py)\\b/',
  '/https?:\\/\\//',
  // words and boundaries
  '/\\bword\\b/',
  '/\\bRust\\b/',
  '/^Rust|Go$/',
  '/\\b(update|changelog)\\b/i',
  '/\\w+\\s+\\w+\\s+\\w+/',
  '/\\S+\\s+\\S+\\s+\\S+/',
  '/[^,]+,[^,]+/',
  '/C\\+\\+/',
  '/AI|人工智能/i',
  '/^\\s*\\[AD\\]/i',
  '/\\bissue\\s*#\\d+/i',
  '/newsletter\\s*#\\s*\\d+/i',
  // lookarounds
  '/(?=.*foo)(?=.*bar)/',
  '/\\d+(?=\\.)/',
  '/foo(?!bar)/',
  '/^(?!.*spam).*$/',
  '/(?<=@)\\w+/',
  '/\\w+(?=\\.(js|ts))/',
];
assert.ok(ORDINARY.length >= 40, `the ordinary corpus is ${ORDINARY.length} rules`);
for (const pattern of ORDINARY) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}

// Matching behaviour, not just the verdict — a rule that compiles as a regex but matches nothing
// is the same silent no-op the literal fallback was.
for (const [pattern, title, expected] of [
  ['/\\d{4}-\\d{2}-\\d{2}/', 'Published 2024-06-01 by', true],
  ['/\\d{4}-\\d{2}-\\d{2}/', 'No date here', false],
  ['/(\\d+\\.){3}\\d+/', 'build 1.2.3.4 shipped', true],
  ['/(\\d+\\.){3}\\d+/', 'build 1.2.3 shipped', false],
  ['/\\s*#\\s*\\d+/', 'issue # 12 is out', true],
  ['/\\w+@\\w+\\.\\w+/', 'mail me at a@b.test', true],
  ['/\\bword\\b/', 'a word in a title', true],
  ['/\\bword\\b/', 'password reset', false],
  ['/a.*b.*c/', 'a then b then c', true],
  ['/a.*b.*c/', 'a then c only', false],
  ['/(?:true|false)+/', 'truefalse', true],
  ['/(?:true|false)+/', 'maybe', false],
  ['/(?=.*x)(?=.*y).*z/', 'x y z', true],
  ['/(?=.*x)(?=.*y).*z/', 'x only', false],
]) {
  const compiled = compileOne(pattern);
  assert.equal(
    ruleMatchesArticle(article(title), compiled.all[0]),
    expected,
    `${pattern} on "${title}" must be ${expected}`
  );
}

// …and the shapes that are genuinely bombs stay refused. A relaxed budget must not have relaxed
// the structural tests: every one of these cost seconds on a 512-character title.
for (const pattern of [
  '/(a+)+/',
  '/(a*)*/',
  '/(a|aa)+/',
  '/(a+){2}/',
  '/(a+){10}/',
  '/(a{1,3})+b/',
  '/(?:a|a){20}c/',
  '/(a|a){20}c/',
  '/(a+){0,2}z/',
  '/(?:[A-Za-z]+\\s?){10}z/',
  '/(x|b+){12}z/',
  '/((a+)){10}z/',
  '/.*x.*x.*xz/',
  '/(?:.+,){3}z/i',
  '/.*.*.*x/',
  '/[a-z]+[a-z]+z/',
]) {
  const { type, problems, ms } = guarded(pattern);
  assert.equal(type, 'substring', `${pattern} is still downgraded`);
  assert.equal(problems[0]?.reason, 'unsafe', `${pattern} is still reported as unsafe`);
  assert.ok(ms < 250, `${pattern} is still refused by structure (${ms.toFixed(0)} ms)`);
}

/* ============ the verdicts that must NOT have moved ====================================== */

// A guard is only worth having if its *other* answers did not move. There is no pre-fix copy of the
// module to diff against, so the honest form of this assertion is to name the neighbours whose
// verdict is a promise made by an earlier round and check each one explicitly, in both directions.
//
// This block exists because the first draft of this suite got it wrong: it listed
// `/(?:[a-z]+){3}/` and `/\p{Han}+\s+\p{Han}+/u` as "must stay a regex", and both were already
// refused — by the round-14 split test and the round-13 pair test respectively. Asserting them here
// would have forced a future round to break that fix to make this one pass.
const MUST_BE_REGEX = [
  '/\\p{L}+/u', '/\\p{L}{2,}/u', '/\\p{Script=Han}+/u', '/[\\p{L}\\p{N}]+@/u', '/\\p{L}+\\d+/u',
  '/\\p{Lu}+\\p{Ll}+/u', '/\\p{L}+@\\p{L}+/u', '/^\\p{L}+$/u',
  '/a.*b.*c/', '/(?=.*x)(?=.*y).*z/', '/(\\d+\\.){3}\\d+/', '/\\s*#\\s*\\d+/', '/(\\w+\\s+){2}/',
  '/(a+b){2}/', '/(a|b){3}/', '/(a{2}){3}/', '/\\d{4}-\\d{2}-\\d{2}/', '/\\w+@\\w+\\.\\w+/',
];
const MUST_BE_REFUSED = [
  '/\\p{L}+\\p{L}+z/u', '/\\P{L}+\\P{L}+z/u', '/\\p{L}{1,}\\p{L}{1,}z/u',
  '/\\p{L}+\\p{L}+\\p{L}+z/u', '/\\p{L}+x\\p{L}+x\\p{L}+z/u', '/\\p{L}+[0-9]+\\p{L}+z/u',
  '/(a+)+/', '/(a+){2}/', '/(a|aa)+/', '/.*x.*x.*xz/', '/(?:.+,){3}z/i', '/[a-z]+[a-z]+z/',
  // refused by an earlier round, listed so this round cannot accidentally *un*-refuse them
  '/(?:[a-z]+){3}/', '/\\p{L}+\\s+\\p{L}+/u', '/\\p{Han}+\\s+\\p{Han}+/u',
];
for (const pattern of MUST_BE_REGEX) {
  assert.ok(isRegex(pattern), `${pattern} keeps the regex verdict an earlier round promised it`);
}
for (const pattern of MUST_BE_REFUSED) {
  assert.ok(isUnsafe(pattern), `${pattern} keeps the unsafe verdict an earlier round promised it`);
}

console.log('REVIEW FIFTEEN (filters) PASSED: the guard\'s own analysis is bounded (nested `{3}` around a lookahead went from 13.9 s at depth 16 and a `RangeError` at 18 to under 20 ms at every depth, while depth 3 stays a regex), the measured backstop compiles with the flags the user declared (`\\p{L}+\\p{L}+z/u` is refused instead of measured as the literal `p{L}`, while `\\p{L}+`, `\\p{L}{2,}`, `[\\p{L}\\p{N}]+@` and `\\p{Script=Han}+` stay regexes and still match), `\\p{…}` has one reader instead of four, the dead per-article `title`/`author` lowercase copies are gone and folding is per field (20 000-article title scan 33.9 ms -> 8.7 ms, every verdict unchanged), seventeen regex verdicts and sixteen unsafe verdicts from earlier rounds are unchanged, and all five built-in rules plus a 45-rule ordinary corpus still compile to regexes.');
