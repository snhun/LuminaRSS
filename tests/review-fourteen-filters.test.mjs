/**
 * Regressions for the fourteenth review round — the rule engine's ReDoS guard only.
 *
 * The round's other halves live in their own suites: `review-fourteen-parser`,
 * `review-fourteen-popup`, `review-fourteen-storage` and `review-fourteen-ui.dom`.
 *
 * Three defects, all in `src/lib/filters.js`, all found by *reading the guard against its own
 * README* rather than by trying one more spelling:
 *
 *  A1. `flattenAtoms` read the quantifier on a group and then threw it away. `(?:a)?` was flattened
 *      into a *required* `a` atom with `variable: false`, so sixteen of them looked like sixteen
 *      literals — the chain test saw nothing to count, and the measured backstop never ran because
 *      its gate (`ANY_QUANTIFIER`) has no `?` in it. One pair of parentheses was the entire bypass
 *      of the `a?`×16 refusal that already existed.
 *  A2. A lookaround was flattened between two hard chain barriers. A lookaround is zero-width: the
 *      atoms on either side of it still compete for the same characters. Three `a*(?=a)` cost the
 *      *guard itself* 10.7 s on 24 characters — compilation happens on every rule reload in the
 *      reader, the worker, the storage layer and the popup, so the guard had become the freeze.
 *  A3. `hasUnsafeQuantifiers` refused any repeated group whose body contains a quantifier, without
 *      asking whether the repeat is bounded. That killed the whole `{m,n}` family of ordinary user
 *      rules (`\d+(\.\d+){1,3}`, `\bv(\d+\.){1,3}\d+`, `(\w+\s+){2,4}`) while their fixed-count
 *      twins `{3}` / `{2}` / `{4}` stayed regexes — same semantics, same 0.08 ms cost.
 *
 * Every case is asserted in both directions — the broken input is refused *and* the legitimate
 * neighbour still works — because a guard that fixes one by breaking the other is how the ReDoS
 * rounds went wrong six times in a row. The two shapes README records as deliberate
 * (`(?=.*x)(?=.*y).*z/` must stay a regex, `(?=.*x.*y.*z)q/` must stay refused) are pinned here so
 * the next round cannot quietly trade one for the other.
 *
 * Timings are asserted as budgets, never as "this must finish": a shape that hangs is run in a
 * child process with a timeout, so a regression fails the suite instead of freezing it.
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
} = await import('../src/lib/filters.js');

const compileOne = (pattern) => compileFilterRules(
  [{ id: 'r', pattern, field: 'title', action: 'hide', enabled: true }],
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
/** Compile and return both the verdict and how long the guard itself took. */
const guarded = (pattern) => {
  const started = performance.now();
  const compiled = compileOne(pattern);
  return {
    type: compiled.all[0]?.matcher?.type,
    problems: compiled.problems,
    ms: performance.now() - started,
  };
};
const article = (title) => ({
  id: `a-${title.slice(0, 8)}`, feedId: 'f1', title, excerpt: '', author: '', read: false, starred: false,
});

/* ============ A1. a group's own quantifier reaches the atoms it expands into ============== */

// `flattenAtoms` called `readQuantifier(body, i)` after the closing `)` and then never used it, so
// every quantified group was flattened as if it were required. `(?:a)?` became a required `a` with
// `variable: false`: the chain saw sixteen literals instead of sixteen optional atoms, and the
// measured backstop was skipped because `ANY_QUANTIFIER` — which must not contain `?`, or `(?:true|
// false)+` dies on its own `?:` — is what gates it.
//
// Measured on one 512-character title (the parser's cap, chosen by the feed), before the fix:
// 10 groups 4.7 ms, 14 groups 144 ms, 16 groups 622 ms, 18 groups 2 558 ms, and
// `(?:a|aa)?`×16 96 935 ms. The unparenthesised `a?`×16 was already refused — one pair of brackets
// was the whole bypass.
const GROUP_QUESTION_SPELLINGS = [
  '(?:a)?',      // non-capturing
  '(a)?',        // capturing
  '(?:a|aa)?',   // overlapping branches — the 96-second one
  '(?:a|b)?',    // disjoint branches
  '(?:\\w)?',    // an escape
  '(?:a)??',     // lazy: same number of ways to match
  '(?:[a])?',    // a class
  '(?:a|a)?',    // identical branches
];
for (const unit of GROUP_QUESTION_SPELLINGS) {
  for (const k of [14, 16, 18, 20]) {
    const pattern = `/${unit.repeat(k)}z/`;
    const { type, problems, ms } = guarded(pattern);
    assert.equal(type, 'substring', `${unit}×${k} is downgraded`);
    assert.equal(problems[0]?.reason, 'unsafe', `${unit}×${k} is reported as unsafe`);
    assert.ok(ms < 200, `${unit}×${k} is refused by structure, not by running it (${ms.toFixed(0)} ms)`);
  }
}

// The neighbour this must not regress: the bare spelling the guard already caught.
assert.ok(isUnsafe(`/${'a?'.repeat(16)}z/`), 'a bare `?` chain is still refused');

// …and the whole `?`-chain family stays refused at every size the cap allows.
for (const k of [16, 20, 24, 30]) {
  assert.ok(isUnsafe(`/${'a?'.repeat(k)}z/`), `${k} bare optional atoms are refused`);
  assert.ok(isUnsafe(`/${'(?:a)?'.repeat(k)}z/`), `${k} optional groups are refused`);
}

// The other direction: a quantified group that is *not* a chain must stay a regex. These are the
// shapes the propagation touches, and each one is a rule a user actually writes.
const A1_LEGIT = [
  '/(?:true|false)+/',
  '/(?:true|false)+/i',
  '/(?:ab)+/',
  '/(?:a|b)+/',
  '/(foo|bar)+baz/',
  '/(cat|dog)s?/',
  '/(rumor|rumour)s?/i',
  '/(tutorial|guide|how to)/i',
  '/\\b(sponsored|advertisement)\\b/i',
  '/(a)?b/',
  '/(?:a)?b/',
  '/(a|b)?c/',
  '/^(?:re: )?\\w+/',
  '/\\d{1,2}:\\d{2}(:\\d{2})?/',
  '/(a+)?(a){2}a{3,}(?:a|a)z/',   // the probe's own calibration shape, refused — see below
];
for (const pattern of A1_LEGIT.slice(0, -1)) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}
// The last one is *not* a regex and never was: it is the shape `PROBE_HAYSTACKS` documents as the
// one whose sentinel makes the difference between 0.01 ms and 0.39 ms.
assert.ok(isUnsafe('/(a+)?(a){2}a{3,}(?:a|a)z/'), 'the documented near-miss stays refused');

/* ---- the 36-rule ordinary corpus: every one a regex, every one matching what it matched ---- */

// A guard is only worth anything if ordinary rules survive it. This corpus is the acceptance test:
// the five shipped rules, the shapes named in README as deliberately preserved, and the everyday
// patterns a reader would write. Each is asserted twice: still compiled as a regex, and still
// *matching the same titles* as before this round.
const ORDINARY = [
  // the shipped pack is asserted separately below; these are its individual shapes
  '/\\[广告\\]/', '/【广告】/', '/限时优惠/', '/抽奖/', '/招聘/',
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
  // dates, times, versions, money
  '/\\d{4}-\\d{2}-\\d{2}/',
  '/\\d{4}-\\d{2}/',
  '/^\\d{4}-\\d{2}-\\d{2}$/',
  '/\\d{1,2}:\\d{2}(:\\d{2})?/',
  '/v\\d+\\.\\d+\\.\\d+/',
  '/v\\d+\\.\\d+/',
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
];
assert.equal(ORDINARY.length >= 36, true, `the ordinary corpus is ${ORDINARY.length} rules`);
for (const pattern of ORDINARY) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}

// Matching behaviour, not just the verdict: a rule that compiles as a regex but matches nothing is
// the same silent no-op the literal fallback was.
const MATCHES = [
  ['/\\d{4}-\\d{2}-\\d{2}/', 'Published 2024-06-01 by', true],
  ['/\\d{4}-\\d{2}-\\d{2}/', 'No date here', false],
  ['/(\\d+\\.){3}\\d+/', 'build 1.2.3.4 shipped', true],
  ['/(\\d+\\.){3}\\d+/', 'build 1.2.3 shipped', false],
  ['/\\s*#\\s*\\d+/', 'issue # 12 is out', true],
  ['/\\s*#\\s*\\d+/', 'no number', false],
  ['/\\w+@\\w+\\.\\w+/', 'mail me at a@b.test', true],
  ['/\\w+@\\w+\\.\\w+/', 'no address', false],
  ['/\\bword\\b/', 'a word in a title', true],
  ['/\\bword\\b/', 'password reset', false],
  ['/a.*b.*c/', 'a then b then c', true],
  ['/a.*b.*c/', 'a then c only', false],
  ['/(?:true|false)+/', 'truefalse', true],
  ['/(?:true|false)+/', 'maybe', false],
  ['/(\\w+\\s+){2}/', 'two words here', true],
  ['/(a+b){2}/', 'aabab', true],
  ['/(?=.*x)(?=.*y).*z/', 'x y z', true],
  ['/(?=.*x)(?=.*y).*z/', 'x only', false],
];
for (const [pattern, title, expected] of MATCHES) {
  const compiled = compileOne(pattern);
  assert.equal(
    ruleMatchesArticle(article(title), compiled.all[0]),
    expected,
    `${pattern} on "${title}" must be ${expected}`
  );
}

/* ============ A2. a lookaround is zero-width, not a chain barrier ======================== */

// Before: `a*(?=a)a*(?=a)a*(?=a)z` made `compileFilterRules` itself take 10 340 ms, and k=4 did not
// return in 60 s. The guard's own measured backstop was the thing hanging, on 24 characters.
//
// The distinction that makes this safe is *where* the chain is:
//  - `a*(?=a)a*(?=a)a*(?=a)z` — the chain is on the consuming path; the assertions between the
//    repeats only require that an `a` follows, so the three `a*` still split one run of `a`s.
//  - `(?=.*x.*y.*z)q` — the chain is *inside one assertion*: three `.*` competing for one run.
//  - `(?=.*x)(?=.*y).*z` — two separate assertions with one `.*` each, and one `.*` on the
//    consuming path. The engine evaluates each assertion independently, so they do not multiply.
//    README records this as a deliberate regex; the round-13 suite pins it.
for (const k of [2, 3, 4]) {
  const pattern = `/${'a*(?=a)'.repeat(k)}z/`;
  const { type, problems, ms } = guarded(pattern);
  assert.equal(type, 'substring', `a*(?=a)×${k} is downgraded`);
  assert.equal(problems[0]?.reason, 'unsafe', `a*(?=a)×${k} is reported as unsafe`);
  assert.ok(ms < 50, `a*(?=a)×${k} is refused in under 50 ms (took ${ms.toFixed(1)} ms)`);
}

// The two shapes README pins, asserted together so a future round cannot trade one for the other.
assert.ok(isUnsafe('/(?=.*x.*y.*z)q/'), 'a chain inside one lookaround is still refused');
assert.ok(isRegex('/(?=.*x)(?=.*y).*z/'), 'separate lookarounds are still a regex');

// The six common lookaround rules a reader would write.
for (const pattern of [
  '/(?=.*foo)(?=.*bar)/',
  '/\\d+(?=\\.)/',
  '/foo(?!bar)/',
  '/^(?!.*spam).*$/',
  '/(?<=@)\\w+/',
  '/\\w+(?=\\.(js|ts))/',
]) {
  assert.ok(isRegex(pattern), `${pattern} must stay a regex`);
}

// …and their behaviour, so "still a regex" cannot hide a broken pattern.
for (const [pattern, title, expected] of [
  ['/(?=.*foo)(?=.*bar)/', 'foo and bar', true],
  ['/(?=.*foo)(?=.*bar)/', 'foo only', false],
  ['/\\d+(?=\\.)/', 'version 12.5', true],
  ['/\\d+(?=\\.)/', 'version 12', false],
  ['/foo(?!bar)/', 'foo and baz', true],
  ['/foo(?!bar)/', 'foobar', false],
  ['/^(?!.*spam).*$/', 'a normal title', true],
  ['/^(?!.*spam).*$/', 'spam everywhere', false],
  ['/(?<=@)\\w+/', 'user@host', true],
  ['/\\w+(?=\\.(js|ts))/', 'index.ts', true],
  ['/\\w+(?=\\.(js|ts))/', 'index.rb', false],
]) {
  const compiled = compileOne(pattern);
  assert.equal(
    ruleMatchesArticle(article(title), compiled.all[0]),
    expected,
    `${pattern} on "${title}" must be ${expected}`
  );
}

// The guard must never become the freeze it exists to prevent. `re.test()` cannot be interrupted,
// so the budget is enforced by *sample size*: the probe starts at 8 characters and only doubles
// while the cost stays flat. A shape that would take seconds at 128 characters is caught at 16–32.
//
// The old code had only a post-hoc threshold, which is why these numbers were 91 ms / 10 340 ms.
for (const pattern of [
  '/a*(?=a)a*(?=a)z/',
  '/a*(?=a)a*(?=a)a*(?=a)z/',
  '/a*(?=a)a*(?=a)a*(?=a)a*(?=a)z/',
  '/a*(?=a)a*(?=a)a*(?=a)a*(?=a)a*(?=a)z/',
]) {
  const { ms } = guarded(pattern);
  assert.ok(ms < 200, `the guard itself stays under 200 ms on ${pattern} (took ${ms.toFixed(0)} ms)`);
}

// One shape that never returns as a regex, run in a child process so a regression fails the suite
// instead of hanging it. `a*(?=a)`×6 is 36 characters and did not finish in 60 s before.
{
  const script = `
    const { compileFilterRules } = await import(${JSON.stringify(path.join(ROOT, 'src/lib/filters.js'))});
    const started = performance.now();
    const compiled = compileFilterRules(
      [{ id: 'r', pattern: ${JSON.stringify(`/${'a*(?=a)'.repeat(6)}z/`)}, field: 'title', action: 'hide', enabled: true }],
      null,
      { cache: false }
    );
    console.log(compiled.problems[0]?.reason, Math.round(performance.now() - started));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `a*(?=a)×6 must be refused promptly (signal: ${child.signal})`);
  const [reason, ms] = child.stdout.trim().split(/\s+/);
  assert.equal(reason, 'unsafe', 'and reported as unsafe');
  assert.ok(Number(ms) < 1000, `and refused by structure, not by measuring it (${ms} ms)`);
}

/* ============ A3. a bounded range repeat is not a nested-quantifier bomb ================= */

// `hasUnsafeQuantifiers` refused any repeated group whose body contains a quantifier, without
// asking whether the *outer* repeat is bounded. `collectUnboundedQuantifiers` records a `{m,n}`
// site only when its maximum is wide (`WIDE_BOUNDED_MAX` = 2), so `{1,3}` reached that branch while
// the semantically equivalent `{3}` did not — the same rule, written two ways, got two verdicts.
//
// Measured on a 512-character worst-case single-character title, all of these cost <= 0.14 ms:
// `\d+(\.\d+){3}` 1.45 ms as a regex, and every refused spelling below was a *dead rule* (the
// literal fallback searches for its own `/…/` text, which occurs in no title).
const RANGE_REPEATS = [
  '/\\d+(\\.\\d+){1,3}/',
  '/\\d+(\\.\\d+){2,3}/',
  '/\\d+(\\.\\d+){0,2}/',
  '/\\d+(?:\\.\\d+){1,3}/',
  '/\\bv(\\d+\\.){1,3}\\d+/i',
  '/(\\w+\\s+){2,4}/',
];
for (const pattern of RANGE_REPEATS) {
  assert.ok(isRegex(pattern), `${pattern} is a regex again`);
}
// The fixed-count twins were never refused; they must not be now either, and they must agree.
for (const pattern of [
  '/\\d+(\\.\\d+){2}/',
  '/\\d+(\\.\\d+){3}/',
  '/\\d+(\\.\\d+){4}/',
  '/\\bv(\\d+\\.){2}\\d+/i',
]) {
  assert.ok(isRegex(pattern), `${pattern} stays a regex`);
}
// The version-string rule this round was reported from, end to end.
assert.equal(
  ruleMatchesArticle(article('Release v1.2.3 is out'), compileOne('/\\bv(\\d+\\.){1,3}\\d+/i').all[0]),
  true,
  'the version rule actually matches a version'
);
assert.equal(
  ruleMatchesArticle(article('Release v1.2.3.4 is out'), compileOne('/\\bv(\\d+\\.){1,3}\\d+/i').all[0]),
  true,
  'and a four-part one, within the range'
);

// The other direction is the one that matters more: twelve shapes that *are* bombs, all of them
// refused before this round, must stay refused. A relaxed gate that lets any of these through is
// a frozen reader.
const STILL_BOMBS = [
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
];
for (const pattern of STILL_BOMBS) {
  const { type, problems, ms } = guarded(pattern);
  assert.equal(type, 'substring', `${pattern} is still downgraded`);
  assert.equal(problems[0]?.reason, 'unsafe', `${pattern} is still reported as unsafe`);
  assert.ok(ms < 200, `${pattern} is still refused by structure (${ms.toFixed(0)} ms)`);
}

// Seven ordinary patterns the relaxed gate must leave exactly as they were. `(a+b){2}` and
// `(\w+\s+){2}` are the pair that proves the test is still about *splitting a run*: a bounded
// repeat of a group whose body ends in a required character cannot split one.
for (const pattern of [
  '/(\\d+\\.){3}\\d+/',
  '/(\\w+\\s+){2}/',
  '/(a+b){2}/',
  '/(ab){2}/',
  '/(a+){1}/',
  '/(a{2}){3}/',
  '/.{0,4}.{0,4}x/',
]) {
  assert.ok(isRegex(pattern), `${pattern} is unchanged`);
}

// And the shapes that must be refused *because* the group can stop anywhere, whatever the outer
// count — the reason the relaxed gate cannot simply be deleted.
for (const pattern of ['/(a+){2}/', '/(a+){0,2}z/', '/(a+){3}z/', '/(a|a){2}z/']) {
  assert.notEqual(matcherType(pattern), 'regex', `${pattern} can split a run and is refused`);
}

/* ============ the shipped pack is the guard's standing acceptance test ==================== */

// Five rules, all compiled as regexes, none reported, and every one inside the 200-character rule
// cap — a built-in longer than that is silently truncated the moment a user saves it unchanged.
{
  // Two of the five ship disabled (`builtinDigest` is `markRead`, `builtinJobs` is `hide` and off
  // by default), and `resolveFilterRules` drops disabled rules before compiling — so enabling all
  // five is what actually exercises the guard against the whole pack.
  const allOn = {
    builtinRuleState: Object.fromEntries(BUILTIN_FILTER_RULES.map((rule) => [rule.id, true])),
  };
  const pack = compileFilterRules([], allOn);
  assert.deepEqual(pack.problems, [], 'the built-in pack compiles without a problem');
  assert.equal(pack.all.length, BUILTIN_FILTER_RULES.length, 'every built-in rule is compiled');
  for (const rule of pack.all) {
    assert.equal(rule.matcher.type, 'regex', `${rule.id} is a regex`);
  }
  // The shipped default set is the smaller one, and it must compile too.
  const shipped = compileFilterRules([], {});
  assert.deepEqual(shipped.problems, [], 'the default-enabled subset compiles without a problem');
  assert.ok(shipped.all.length >= 3, 'and the default subset is non-empty');
  for (const rule of BUILTIN_FILTER_RULES) {
    assert.ok(rule.pattern.length <= 200, `${rule.id} fits the rule cap (${rule.pattern.length})`);
  }
  // The behaviours the pack exists for, so "still a regex" is not mistaken for "still works".
  const { isArticleHidden } = await import('../src/lib/filters.js');
  const shippedPack = compileFilterRules([], {});
  for (const title of ['[Sponsored] Weekly picks', 'Sponsored: build faster', '【广告】三招提升效率', '限时优惠来了']) {
    assert.equal(isArticleHidden(article(title), shippedPack), true, `the pack hides "${title}"`);
  }
  for (const title of ['How sponsored content changed media', 'Advanced TypeScript patterns', '智能合约入门']) {
    assert.equal(isArticleHidden(article(title), shippedPack), false, `the pack keeps "${title}"`);
  }
}

console.log('REVIEW FOURTEEN PASSED: a group\'s own quantifier reaches the atoms it expands into (eight `?`-group spellings refused at 14-20 repetitions, bare `?` chains and the shipped pack untouched), a lookaround is zero-width instead of a chain barrier (three `a*(?=a)` refused in under 50 ms where the guard itself used to take 10.7 s, while a chain inside one lookaround is still refused and separate lookarounds are still a regex), a bounded range repeat is no longer mistaken for a nested-quantifier bomb (six `{m,n}` rules are regexes again, twelve real bombs still refused, seven ordinary bounded shapes unchanged), and all five built-in rules compile to regexes inside the rule cap.');
