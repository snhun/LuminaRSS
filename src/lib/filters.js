/**
 * Zero-dependency article filtering & rule engine for Lumina RSS Reader.
 * Supports plain case-insensitive keywords and /regex/flags patterns (with ReDoS guard),
 * scoped globally or per-feed, with actions: hide, markRead, star, highlight.
 * Uses WeakMap-backed lowercase field caching so evaluating thousands of articles
 * across multiple rules stays fast with minimal allocations.
 */
import { fnv1a } from './hash.js';

const VALID_FILTER_ACTIONS = new Set(['hide', 'markRead', 'star', 'highlight']);
const VALID_FILTER_FIELDS = new Set(['all', 'title', 'author']);
const MAX_FILTER_RULES = 200;
const MAX_PATTERN_LEN = 200;
// --- ReDoS guard -----------------------------------------------------------
// One stored pattern can freeze the reader *and* the worker: this guard is all that stands
// between a rule and a page that never repaints, because the pattern runs on every article in
// `renderAll` and in the ingestion pass. Measured on this machine, `/a+a+a+a+b/` against one
// title: 8.8 ms at 41 characters, 65 ms at 61, 811 ms at 101, 24-25 s at 201.
//
// Three shapes are rejected. All three are "the same character can be consumed by more than one
// unbounded repeat", which is what makes the backtracker explore combinations:
//
//  1. a nested quantifier under a repeated group: `(a+)+`, `(a*)*`, `(a{2,})*` — and equally
//     `(a+){10}`, `(a{1,3})+`, `(a{2,3})+`. A *bounded* outer quantifier is only cheap when it
//     is small: `(a+){2}` is fine, but the backtracker explores `C(n-1, 9)` ways to split a run
//     of `n` under `{10}`, so `/(a+){10}b/` cost 868 ms on a 30-character title and grows
//     exponentially (the same for a bounded *inner* repeat under an unbounded group:
//     `/(a{1,3})+b/` was 926 ms at 30 characters).
//  2. an unbounded quantifier on an alternation: `(a|aa)+` — every branch can eat the same
//     character, so each step has two ways to proceed.
//  3. a flat run of adjacent unbounded quantifiers: `a+a+a+a+b`. There are no parentheses at
//     all, and the previous guard was three regexes that each required `(...)`, so this shape
//     was never inspected: it compiled, and it ran.
//
// For (3) "adjacent" is measured in *required* characters: `?` is a modifier, not text, so it
// does not separate two quantifiers, while any required literal does. Three or more adjacent
// unbounded quantifiers is polynomial-to-exponential in the input length; one required character
// between them (`a.*b.*c`) is what ordinary patterns look like and is left alone. The threshold
// cannot go lower: the shipped digest rule itself contains `\s*#?\s*\d+`, so a stricter scan
// would reject a built-in pattern and disable a feature.
//
// Since round 13 there is a fourth, more general test — the *chain* (`hasCubicChain`). Every test
// above reasons about one shape at a time, and each round found another spelling that slipped
// between them; the chain asks the single question they all approximate: how many variable-length
// atoms can the engine hand the *same* characters to, with only atoms between them that those
// same characters satisfy? Three is cubic in the title length, and the title is chosen by the
// feed, not by the user. `.*x.*x.*xz` (14.5 s on 512 `x`s), `(?:.+,){3}z` (2.3 s on 512 commas)
// and thirty `a?` in a row (never returns) all compile as regexes without it.
const UNSAFE_FLAT_RUN = 3;
// Chain length at which a pattern is refused (see `hasCubicChain`).
const UNSAFE_CHAIN = 3;
// How many repetitions of a group the chain test expands. Three is all it needs: a fourth
// repetition can only make a chain longer than `UNSAFE_CHAIN`, never shorter.
const CHAIN_REPEAT_CAP = 3;
// Ceiling on the atoms one pattern is flattened into, so nested repetition (`(?:(?:a+){9}){9}`…)
// cannot make the analysis itself expensive. Past it the pattern is treated as one unknown
// variable atom, which is the conservative answer.
const CHAIN_ATOM_BUDGET = 4000;
// Ceiling on the *analysis*, not on what it produces.
//
// `CHAIN_ATOM_BUDGET` counts the atoms pushed into the flat list, and that is the wrong unit: a
// group whose body is only an assertion pushes nothing at all. `((((…(?=a){3}…)…){3}){3}a` — 85
// characters, far inside the 200-character rule cap — expanded 3^16 = 43 046 721 lookaround bodies
// while the atom counter stayed at zero, and then re-flattened every one of them. The cost is in
// the *recursion*, so the budget has to be there: how many group bodies one pattern may expand
// into, shared by every pass of one `hasUnsafeQuantifiers` call.
//
// Past it the answer is `UNKNOWN_ATOM` (variable, overlapping everything) — the same conservative
// answer `CHAIN_ATOM_BUDGET` gives — and the pattern is refused. Measured before the fix, that
// ladder ran 6.5 ms at depth 8, 30.8 ms at 10, 192 ms at 12, 1.6 s at 14, 13.9 s at 16, 22 s at
// 17, and depth 18 threw `RangeError: Invalid array length` — from a rule the user can type in a
// form. The largest legitimate consumer measured (the built-in tag rule, the ordinary-rule corpus,
// every nested `{m,n}` spelling in the suites) expands fewer than 60 bodies, so this sits more than
// an order of magnitude above anything a real rule needs.
const CHAIN_WORK_BUDGET = 2000;
// 实测兜底（`regexShowsBacktracking`）的四道闸门。
//
// 旧版是"先跑 128 字符，明显不慢就跳过 512，否则把 128 和 512 的较大值跟 8 ms 比"——
// 它只有**事后**阈值，没有任何**上界**：`re.test()` 不可中断，一旦某次调用要 10 秒，
// 守卫自己就卡 10 秒。实测 `a*(?=a)` 三次（24 个字符）让 `compileFilterRules` 自己花了
// 10 340 ms，k=4 超过 60 秒没返回；而编译发生在 reader / background / storage / popup
// 每一处规则重载上，等于把"守卫"变成了新的卡死点。
//
// 现在改成**分级样本**：长度从 8 字符起逐级加长，任一级出现下面任一情况就立刻判不安全：
//
//  1. 单次 `test()` 达到 `PROBE_CEILING_MS`（8 ms）——512 字符标题上这就是几百毫秒；
//  2. 某一级的最坏耗时比上一级涨了 `PROBE_GROWTH` 倍以上——长度涨得比这慢时，耗时涨得比它
//     快就是超线性：翻倍 2 倍是线性，4 倍二次方、8 倍三次方、指数更高；
//  3. 累计耗时超过 `PROBE_DEADLINE_MS`——把守卫自己的开销真正钉死。
//
// 为什么从 8 字符起步而不是 128：炸弹在小样本上就已经露头，而小样本便宜到可以多测几级。
// 实测（预热后取两次最小值，最坏 haystack）：`(a+){10}z` 10 字符 0.007、12 字符 0.029、
// 14 字符 0.116、16 字符 0.447（4.7 倍→判超线性，此时只花了 0.6 ms）；`a+a+a+a+b` 16 字符
// 0.016、20 字符 0.046、24 字符 0.108（2.4 倍→拒）。全部在到达"贵"的长度之前被涨幅抓住。
//
// 天花板是 128 字符而不是 512：128 这一级已经把 `a*(?=a)a*(?=a)z` 的 0.365 ms 露出来了，
// 而再往上就会误伤真正二次方的常规写法——`a.*b.*c` 在 128 是 0.013 ms、256 是 0.048 ms，
// 涨幅 3.7 倍超过阈值，但它正是 README 明确保留的"两个通配符"形状。所以 0.03 ms 的噪声地板
// 之上才看倍数，而 128 字符时常规规则（内置包、日期/版本/邮箱、`\bword\b`、`a.*b.*c`、
// 六条常用前瞻）实测最大 0.016 ms，全在地板之下。
const PROBE_CEILING_MS = 8;
const PROBE_GROWTH = 2.5;
const PROBE_NOISE_MS = 0.03;
const PROBE_DEADLINE_MS = 40;
// 长度逐级翻倍，倍数判定因此可以读成"翻倍后耗时涨了几倍"。
const PROBE_RUNGS = Object.freeze([8, 16, 32, 64, 128]);
// The trailing NUL cannot appear in a feed title, so a match always ultimately fails — which is
// the only state in which a backtracker has to explore every split.
const PROBE_SENTINEL = '\u0000S';
// Haystacks built so a pattern's literals can actually be found: pure `a`, `a…b…a`, `a…b…c…a`,
// plus whitespace and digits for the shapes that need them.
const PROBE_HAYSTACKS = Object.freeze([
  (n) => 'a'.repeat(n) + PROBE_SENTINEL,
  (n) => `${'a'.repeat(n >> 1)}b${'a'.repeat((n >> 1) - 1)}${PROBE_SENTINEL}`,
  (n) => `${'a'.repeat(n >> 2)}b${'a'.repeat(n >> 2)}c${'a'.repeat(n >> 2)}${PROBE_SENTINEL}`,
  (n) => ' '.repeat(n) + PROBE_SENTINEL,
  (n) => '1'.repeat(n) + PROBE_SENTINEL,
]);
// Repetition budget for shape 4 (see `hasSplittableRepeat`). The danger is *not* how often one
// group repeats; it is how many ways the whole pattern can split one run of characters between
// several variable-length repeats. Those split counts multiply, so the budget is a product.
//
// Measured against a 512-character title (the parser's own cap) with no trailing match, i.e. the
// expensive path. A single repeat of a group that ends in a quantifier is already expensive:
// `/(a+){2}z/` 600 ms, `/(a+){3}z/` 77 s, `/(a+){1,2}z/` 600 ms. Two of them multiply:
// `/(a+){2}(a+){1}z/` 25 s, `/(a+){2}(a+){2}z/` 115 s. A group whose body ends in a *required*
// character cannot split a run (`(\d+\.){3}\d+` is 1.4 ms, `(a+b){2}z` is 0.0 ms), so only
// end-of-body quantifiers are counted.
const SPLIT_REPEAT_BUDGET = 2;
// `{n,}` is the only brace form that is still unbounded; `{n}` and `{n,m}` are finite.
const UNBOUNDED_BRACE = /^\{\d+,\}/;
// A *wide* bounded brace, `{m,n}` with a maximum big enough to be a backtracking source.
//
// `collectUnboundedQuantifiers` records only `+`, `*` and `{n,}`, so a pattern built entirely
// from wide bounded wildcards was never inspected by any pass: `/.{0,100}.{0,100}.{0,100}x/`
// compiled as a real regex, reported no problem, and cost 14.3 s on a 911-character title (8.2 s
// at 400 characters) — 36 characters to type. Three *unbounded* wildcards were already caught;
// this is the same shape with a finite ceiling high enough not to matter.
//
// The shipped tag rule's `{0,4}` paddings reach the chain but multiply to 16, far under the
// product ceiling; `(\d+\.){3}\d+` keeps its `{3}` as a fixed count and is untouched.
const WIDE_BOUNDED_BRACE = /^\{(\d+),(\d+)\}/;
// A bounded repeat is a *split point* at any width above 1: the product check below is what
// decides whether the total is dangerous, so this only has to keep fixed counts and `?` out.
//
// It used to be 10, which silently excluded the whole `{0,9}` family — five of them multiply to
// 10^5 and cost 2.0 s on a 911-character title while looking like "five small repeats".
const WIDE_BOUNDED_MAX = 2;
// Wider floor for the two-repeat overlap test (see `isWideEnoughToSplit`): a `{0,4}` pair is free
// and the shipped tag rule is made of them.
const PAIR_WIDE_BOUNDED_MAX = 20;
// Ceiling on the *product* of consecutive bounded repeats, for the flat-run test.
//
// The cost of splitting one run among several bounded repeats is the product of their counts, so
// the count of repeats is the wrong unit: `/[a-z]{0,9}` five times is "five repeats" (under the
// run threshold of three) but 10^5 ways to divide a run, and it measured 2.0 s on a 911-character
// title. Measured ladder on a 911-character title: 10^2 → 2 ms, 3.6×10^3 (`{0,60}` twice) → 62 ms,
// 10^4 → 150 ms, 9×10^4 → 1.0 s, 10^5 → 2.0 s. 2 500 keeps every case under ~50 ms while the
// shipped tag rule's `{0,4}` paddings (product 16) stay far below it.
const UNSAFE_FLAT_PRODUCT = 2_500;
// A bounded brace with its repetition count, for the group-repetition rule above.
const BOUNDED_BRACE = /^\{(\d+)(?:,(\d*))?\}/;
// Any quantifier at all — used to decide whether a group's body can split a run.
const ANY_QUANTIFIER = /[+*]|\{\d+(?:,\d*)?\}/;
// A `?` quantifier, but *not* a group modifier (`?:`, `?=`, `?!`, `?<=`, `?<!`, `?<name>`).
//
// 它必须单独存在，**不能**并进 `ANY_QUANTIFIER`：那个正则还被 shape-1 用来问"组体里有没有
// 量词"，把 `?` 加进去会让 `(?:true|false)+` 因为 `?:` 被当成量词而误杀（实测：从 regex
// 变成 substring，一条常用规则直接失效）。所以只在实测兜底的闸门里单独判一次，让
// "只用 `?` 拼出来的炸弹"至少能走到实测那一步。
const QUESTION_QUANTIFIER = /\?(?![:=!<])/;
// 外层重复到这个次数以上就一律拒绝（README 记录的"外层重复 ≥4 次且组内有任意量词"）。
const BOUNDED_GROUP_SPLIT_MAX = 4;
// Only the flags whose *shape* can be a regex tail; anything else means "this was not a /regex/".
const VALID_REGEX_FLAGS = /^[dgimsuvy]*$/;

/**
 * Every unbounded quantifier in `body`, with the atom it repeats.
 *
 * A hand-written scan instead of a regex, because the classification has to know what the
 * quantifier applies to: an escape (`\d`), a character class (`[a-z]`) or a literal is one
 * character wide, a group `(...)` is not. Classes and escapes are skipped as units, so a `+`
 * inside `[a+]` or a `)` inside `\(` is never mistaken for structure.
 *
 * @returns {Array<{kind: 'single'|'group', atomStart: number, quantEnd: number, groupBody?: string}>}
 */
function collectUnboundedQuantifiers(body) {
  const sites = [];
  const groupStarts = [];
  let atom = null;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === '\\') {
      atom = { kind: 'single', atomStart: i };
      i += 2;
      continue;
    }
    if (ch === '[') {
      // A leading `]` (or `^]`) is a literal member, not the end of the class.
      let j = i + 1;
      if (body[j] === '^') j += 1;
      if (body[j] === ']') j += 1;
      while (j < body.length && body[j] !== ']') j += body[j] === '\\' ? 2 : 1;
      atom = { kind: 'single', atomStart: i };
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      groupStarts.push(i);
      atom = { kind: 'group', atomStart: i };
      i += 1;
      continue;
    }
    if (ch === ')') {
      const start = groupStarts.pop();
      atom = {
        kind: 'group',
        atomStart: start === undefined ? i : start,
        groupBody: start === undefined ? '' : body.slice(start + 1, i),
      };
      i += 1;
      continue;
    }
    if (ch === '+' || ch === '*') {
      if (atom) sites.push({ ...atom, quantEnd: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '{') {
      const brace = UNBOUNDED_BRACE.exec(body.slice(i));
      if (brace) {
        if (atom) sites.push({ ...atom, quantEnd: i + brace[0].length });
        i += brace[0].length;
        continue;
      }
      // A wide bounded brace is a variable-length repeat for the flat-run test: it can consume
      // anything from its minimum to its maximum, which is exactly what lets a run be split. It
      // is deliberately *not* tagged `unbounded` — shape 1 (an unbounded outer repeat of a body
      // that quantifies) must keep treating `{n,m}` as bounded, or `(\d+\.){3}\d+` and the
      // builtin tag rule would be refused.
      const wide = WIDE_BOUNDED_BRACE.exec(body.slice(i));
      if (wide && Number(wide[2]) >= WIDE_BOUNDED_MAX) {
        if (atom) sites.push({ ...atom, quantEnd: i + wide[0].length });
        i += wide[0].length;
        continue;
      }
      // A bounded brace is ordinary text for this scan: its digits are counted as required
      // characters, which is exactly what a `{2,4}` between two quantifiers is.
      i += 1;
      continue;
    }
    if (ch === '|' || ch === '^' || ch === '$') {
      // An alternation or an anchor breaks the atom chain: the next quantifier cannot repeat
      // the same run of characters.
      atom = null;
      i += 1;
      continue;
    }
    atom = { kind: 'single', atomStart: i };
    i += 1;
  }

  return sites;
}

/**
 * Run the pattern briefly and report whether it already shows catastrophic backtracking.
 *
 * This is the guard's last line of defence, and the only one that measures instead of guessing.
 * Every structural test above is an approximation, and each review round found a shape the
 * approximations missed; the question "does this actually blow up?" cannot be approximated wrong.
 *
 * The one thing it must not do is become the freeze it exists to prevent. `re.test()` cannot be
 * interrupted, so the *sizes* it is allowed to try are the budget: samples start at 16 characters
 * and only double while the cost stays flat, and the whole probe gives up after
 * `PROBE_DEADLINE_MS`. See the constants above for the measurements this ladder is calibrated on.
 *
 *  - haystacks are single-character runs (`a`, space, digit, `a…b…a`, `a…b…c…a`), the shapes that
 *    make a backtracker re-explore;
 *  - every haystack ends in a sentinel the pattern cannot match, which is the only state in which
 *    a backtracker has to exhaust every split;
 *  - the probe is skipped when the pattern has no variable-length repeat at all (nothing to
 *    backtrack over) and when it is too long to be a plausible user rule;
 *  - the measured time is the *minimum* of two runs, so a scheduler hiccup cannot condemn a rule.
 *
 * @param {string} body regex source, without delimiters or flags
 * @param {string} [flags] the flags the user actually declared (already stripped of `g`/`d`/`v`/`y`)
 * @returns {boolean}
 */
function regexShowsBacktracking(body, flags = '') {
  // Nothing to backtrack over without a variable-length repeat.
  //
  // `?` is deliberately checked separately: `ANY_QUANTIFIER` must not contain it (it is also the
  // "does this group body quantify" test, where `?:` would false-positive), but a run of bare
  // `?` is exactly the `a?`×30 family that no other gate sees, and it has to reach the probe.
  if (!ANY_QUANTIFIER.test(body) && !QUESTION_QUANTIFIER.test(body)) return false;
  if (body.length > 500) return true; // no plausible user rule; refuse rather than measure
  // Compile the pattern the engine is going to run, not a different one.
  //
  // This used to try `'i'` and fall back to `'iu'` *only if that threw* — and `\p{…}` without `u`
  // does not throw, it silently becomes the literal text `p{L}`. So the probe measured a
  // completely different regex from the one the reader would run: on `/\p{L}+\p{L}+z/u` it
  // measured 0.079 ms while the real pattern took 2 590 ms on the same haystack, a factor of
  // 32 000, and the whole five-layer guard passed the rule. `\u{…}` is the same story.
  //
  // `i` is added unless the user asked for it: the guard's job is to bound the cost of a pattern,
  // and case-insensitivity can only widen what an atom matches (the structural tests assume it
  // already — see `withCaseFold`). `m`/`s` do not change the cost of these single-line haystacks.
  const probeFlags = flags.includes('i') ? flags : `${flags}i`;
  let re;
  try {
    re = new RegExp(body, probeFlags);
  } catch (_) {
    try {
      // Still not compilable: try it with `u` as well, because a pattern that is only valid with
      // `u` must still be measured. The structural tests run first and this is the last line, so
      // an extra attempt here costs nothing on the ordinary path.
      re = new RegExp(body, probeFlags.includes('u') ? probeFlags : `${probeFlags}u`);
    } catch (_2) {
      // Not a regex this engine accepts: the caller reports it as a syntax problem, not as unsafe.
      return false;
    }
  }
  const run = (hay) => {
    // Warm-up, then the minimum of two.
    //
    // The *first* call to `test()` on a freshly compiled regex pays for lazy compilation and for
    // the JIT compiling the pattern — a few hundred microseconds that have nothing to do with
    // backtracking, and which condemned ordinary bounded patterns such as `.{0,4}.{0,4}x` (0.8 ms
    // at the 911-character cap, i.e. harmless). Warm-up plus a min-of-two measures the steady
    // state, which is what a reader actually pays per article.
    timeTest(re, hay);
    return Math.min(timeTest(re, hay), timeTest(re, hay));
  };
  // One rung: the worst haystack at this length.
  const rung = (n) => {
    let worst = 0;
    for (const make of PROBE_HAYSTACKS) worst = Math.max(worst, run(make(n)));
    return worst;
  };

  // Each rung costs `5 haystacks × 3 runs`; the estimate is only used to stop early, so it is
  // allowed to be rough.
  const RUNS_PER_RUNG = PROBE_HAYSTACKS.length * 3;
  let spent = 0;
  let previous = 0;
  for (let i = 0; i < PROBE_RUNGS.length; i += 1) {
    if (spent > PROBE_DEADLINE_MS) return true;
    const current = rung(PROBE_RUNGS[i]);
    spent += current * RUNS_PER_RUNG;
    // A rung that already costs milliseconds on a 128-character sample is a bomb: every ordinary
    // rule measured here is under 0.02 ms, and the title cap is 512 characters, i.e. four times
    // longer, so a linear pattern would still be microseconds.
    if (current >= PROBE_CEILING_MS) return true;
    // Super-linear growth between two rungs of *doubled* length. Ignored below the noise floor:
    // at 0.02 ms a 1.6× reading is scheduler jitter, not a trend.
    if (previous > PROBE_NOISE_MS && current > previous * PROBE_GROWTH) return true;
    previous = current;
  }
  return false;
}

/** Time one `test()` call, in milliseconds. */
function timeTest(re, hay) {
  const started = performance.now();
  try {
    re.lastIndex = 0;
    re.test(hay);
  } catch (_) {
    // A pattern that throws at runtime (a bad backreference) is a syntax problem, not a bomb.
    return 0;
  }
  return performance.now() - started;
}

/**
 * Is this pattern body one of the shapes that backtrack catastrophically?
 * The reasoning, the measurements and the threshold live above `UNSAFE_FLAT_RUN`.
 *
 * `flags` are the flags the user declared. They are only consulted by the measured backstop, and
 * only because a pattern can mean something different under them: the structural tests reason
 * about the *shape* of the body and are flag-agnostic by construction.
 *
 * @param {string} body
 * @param {string} [flags]
 */
function hasUnsafeQuantifiers(body, flags = '') {
  const sites = collectUnboundedQuantifiers(body);

  for (const site of sites) {
    if (site.kind !== 'group' || !site.groupBody) continue;
    // Shapes 1 and 2: a group repeated without bound that itself contains a repeat or a choice.
    //
    // The choice test is *branch aware*, not "contains a bar anywhere".
    //
    // `|` used to be searched for as raw text, so `([a|b])+` (safe — the bar is a class member)
    // was refused along with every genuinely ambiguous shape. The conservative answer was
    // justified as "one literal search instead of a frozen page", but it also disabled patterns
    // that provably cannot backtrack: `/(foo|bar)+baz/i` became a literal search for
    // `/(foo|bar)+baz/i`, which occurs in no title, so the rule was a permanent silent no-op.
    // Only overlapping branches are dangerous — `(a|aa)+`, `([a|b])+`, `(.+)+` — because the
    // engine cannot tell which branch consumed the input. Disjoint branches are deterministic.
    const branches = splitTopLevelAlternation(site.groupBody);
    if (branches) {
      for (let a = 0; a < branches.length; a += 1) {
        for (let b = a + 1; b < branches.length; b += 1) {
          if (rangesOverlap(firstAtomRanges(branches[a]), firstAtomRanges(branches[b]))) {
            return true;
          }
        }
      }
      // Disjoint branches are safe *as alternatives*, but a branch that itself contains a
      // quantifier can still split a run inside the repeat: `(ab+|cd+)+` is the shape-2 bomb
      // with a disjoint first character.
      if (branches.some((branch) => ANY_QUANTIFIER.test(branch))) return true;
    }
    // *Any* quantifier inside an **unbounded** outer repeat, not only an unbounded inner one:
    // `(a{1,3})+` has no `+`/`*`/`{n,}` in its body, yet the bounded inner repeat can still split
    // a run, and it cost 926 ms on a 30-character title.
    //
    // A *bounded* outer repeat must not be refused by this crude test any more. It fired on
    // "the group body contains some quantifier", which is not the same question as "the group can
    // split one run of characters", and the difference is the whole `{m,n}` family of ordinary
    // user rules: `\d+(\.\d+){1,3}`, `\bv(\d+\.){1,3}\d+`, `(\w+\s+){2,4}` were all downgraded to
    // dead literal searches, while their fixed-count twins `{3}` / `{2}` / `{4}` — which are
    // semantically equivalent at this size and measured at 0.08 ms on a 512-character title —
    // stayed regexes. The version-string spelling `v1.2.3` is exactly the kind of rule a user
    // writes, and a downgraded rule never matches anything.
    //
    // `collectUnboundedQuantifiers` only records `{m,n}` as a site when its maximum is wide
    // (`WIDE_BOUNDED_MAX`), so a bounded site here means "a repeat that *could* split"; whether it
    // actually does is `hasSplittableRepeat`'s question, and that test already answers it exactly
    // for every one of these shapes (`(a+){2}` and `(a+){0,2}` are refused there, `(\d+\.){1,3}`
    // and `(\w+\s+){2,4}` are not). Keeping the crude test as well only re-added the false
    // positives the precise test had just avoided.
    if (ANY_QUANTIFIER.test(site.groupBody) && isUnboundedSite(body, site)) return true;
  }

  // Shape 4: several variable-length repeats that can split one run between them, even when every
  // single repeat is small. `collectUnboundedQuantifiers` only records `+`, `*` and `{n,}`, so
  // bounded repeats were invisible to it — `/(a+){10}b/` compiled and ran at 868 ms for 30
  // characters, and chained small repeats multiply (see `SPLIT_REPEAT_BUDGET`).
  if (hasSplittableRepeat(body)) return true;

  // The product test runs over *every* site (groups included); the run test only over singles.
  if (hasUnsafeSplitProduct(body, sites)) return true;

  // Any *two* variable-length repeats that can consume the same characters, with only nullable
  // atoms between them, are a split — regardless of what else the pattern contains.
  //
  // The run test above is adjacency-ordered and the product test counts bounded repeats; neither
  // notices `/(a)+[a-z][a-z](a*)?z/`, where the two overlapping repeats are separated by two
  // *required* atoms and therefore break both chains — yet it cost 3.7 s on a 911-character title.
  // `(a|b){0,9}(a|b)*[^x]{2}(a)*z` was 26 s. Two is enough: the backtracker explores every place
  // to split one run between them, and that is quadratic per pair.
  if (hasUnsafeOverlapPair(body, sites)) return true;

  if (hasUnsafeFlatRun(body, sites)) return true;

  // Chain: three or more variable-length atoms that can all be handed the same characters.
  //
  // This is the generalisation of the three tests above, and it runs before the probe on
  // purpose: the probe *measures*, and a pattern that is already cubic at its 128-character
  // sample blocks inside its own validation (`/(?:.*\d){3}z/i` took 9.4 s to be reported unsafe,
  // `{4}` never returned). With the chain refused up front, the probe only ever sees patterns
  // whose cost it can actually bound.
  if (hasCubicChain(body)) return true;

  // Final backstop: actually run the pattern, briefly.
  //
  // Every test above is a structural approximation, and each round of this guard has found a shape
  // the approximations missed — `(a|a){20}` inside a bounded repeat, `.*.*.*`, `(?:a|a)`, the
  // product of narrow bounds, group modifiers, wildcard gaps. Rather than add a seventh
  // approximation, the last question is the only one that cannot be argued with: does this regex,
  // on a short hostile input, already show super-linear cost?
  //
  // The probe is deliberately *tiny* and bounded: it runs the pattern against 128- and 512-char
  // single-character haystacks and gives up after `REGEX_PROBE_BUDGET_MS`. A legitimate pattern
  // measures under 0.1 ms at those lengths (measured across the whole built-in pack and a corpus
  // of ordinary rules); a catastrophic one measures hundreds of milliseconds to seconds, because
  // that is exactly what "catastrophic backtracking" means. Anything between is treated as unsafe
  // — the cost of a false positive is one literal search, the cost of a false negative is a frozen
  // reader and a blocked service worker.
  // The probe measures the pattern the user will actually run, so it gets the declared flags: a
  // body whose meaning depends on `u` is a *different regex* without it, and measuring the wrong
  // one is how `/\p{L}+\p{L}+z/u` passed every layer at once.
  return regexShowsBacktracking(body, flags);
}

/**
 * Does the pattern let one run of characters be split among several variable-length repeats?
 *
 * The backtracker's cost is the number of distinct ways it can hand one run of input to the
 * repeats that could all consume it. That number is a *product* over the repeats, so testing each
 * repeat on its own — which is what this guard used to do — misses every chained and nested
 * shape: `/(a+){3}(a+){3}b/` has two individually-acceptable `{3}` repeats and cost 768 ms on a
 * 40-character title, `/((a+){3}){2}b/` cost 1.06 s, and on a real 512-character title
 * `/(a+){2}(a+){1}b/` took 25 s and `/(a+){2}(a+){2}b/` 115 s.
 *
 * Only repeats whose body can *end* in a variable-length atom contribute: the split point between
 * two consecutive repetitions is only unconstrained when the group can stop anywhere. That is why
 * `(\d+\.){3}\d+` (1.4 ms), `(\w+\s+){2}` (0.9 ms) and `(a+b){2}` (1.2 ms) stay regexes while
 * `(a+){2}` (600 ms) does not. The budget is a product for the same reason the cost is.
 */
function hasSplittableRepeat(body) {
  const stack = [];
  let splitBudget = 1;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      // A character class is one atom wide: it cannot split a run, and its contents are not
      // structure (`[)]`, `[+]`).
      let j = i + 1;
      if (body[j] === '^') j += 1;
      if (body[j] === ']') j += 1;
      while (j < body.length && body[j] !== ']') j += body[j] === '\\' ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      stack.push(i);
      i += 1;
      continue;
    }
    if (ch === ')') {
      const start = stack.pop();
      i += 1;
      if (start === undefined) continue;
      // How many times this group repeats. `{n,m}` keeps the *maximum*: the backtracker explores
      // every count up to it. A `+`/`*` outer repeat of a body that quantifies is already refused
      // by shape 1 above, so only bounded repeats reach the budget below.
      const brace = BOUNDED_BRACE.exec(body.slice(i));
      let repeat = 1;
      if (brace && !brace[0].endsWith(',')) {
        const min = Number(brace[1]);
        const max = brace[2] === undefined || brace[2] === '' ? min : Number(brace[2]);
        repeat = Math.max(min, max, 1);
      }
      if (repeat <= 1) continue;
      // Only a body that can *stop anywhere* contributes a split: `(a+){2}` does, `(a+b){2}` and
      // `(\d+\.){3}` do not, and that distinction is what keeps ordinary patterns as regexes.
      //
      // An alternation body has to be judged *branch by branch*, not skipped.
      //
      // `if (inner.includes('|')) continue;` answered "an alternation body is left to shape 1,
      // and a bounded `(a|b){3}` is cheap" — true for disjoint branches, false for every branch
      // pair that can match the same characters. `(a|a){20}c` cost 679 ms at 30 characters and
      // 18.7 s at 26 repetitions, `(a|aa){30}c` never returned, and `(x|b+){12}z` was killed at
      // 25 s — all of them compiling as real regexes with no problem reported, while the
      // *unbounded* spellings (`(a|a)+`, `(b+){12}`) were correctly refused. The bar in the
      // group body is what silenced the whole split test.
      // The group modifier (`?:`, `?=`, `?<name>`…) is syntax, not the body's first atom.
      // Leaving it in made `firstAtomRanges` read `?` as the first character, which overlaps
      // nothing — so the non-capturing spelling of every split shape (`(?:a+){2}z`, `(?:.+,){2}z`)
      // reported "no shared character" and skipped the test its capturing twin is refused by.
      const rawInner = body.slice(start + 1, i - 1);
      const modifier = /^\?(?::|<[=!]|<[A-Za-z_$][\w$]*>|[=!])/.exec(rawInner);
      const inner = modifier ? rawInner.slice(modifier[0].length) : rawInner;
      const branches = splitTopLevelAlternation(inner);
      if (branches) {
        // Two branches that can start with the same character are the `(a|a)` / `(a|aa)` shape:
        // the backtracker cannot tell which branch consumed the input, and that choice multiplies
        // per repetition. Disjoint branches (`(a|b)`, `(foo|bar)`) are deterministic and stay
        // regexes — the guard must not disable patterns that provably cannot backtrack.
        let ambiguous = false;
        for (let a = 0; a < branches.length && !ambiguous; a += 1) {
          for (let b = a + 1; b < branches.length; b += 1) {
            if (rangesOverlap(firstAtomRanges(branches[a]), firstAtomRanges(branches[b]))) {
              ambiguous = true;
              break;
            }
          }
        }
        if (!ambiguous) {
          // Disjoint alternatives: the split test still applies to any branch that itself ends in
          // a variable atom and can hand characters to the next repetition (`(x|b+){12}`).
          const variable = branches.filter(
            (branch) => (endsWithVariableAtom(branch) || handsOverToTail(branch)) && canSplitRun(branch)
          );
          if (variable.length === 0) continue;
        }
      } else if (!endsWithVariableAtom(inner) && !handsOverToTail(inner)) {
        continue;
      }
      // A repeat can only hand a run to the next repetition if its first and last atoms can
      // match the *same* character — that shared character is the split point. `(a+){2}` shares
      // `a` and costs 600 ms on a 512-character title; `(\w+\s+){2}` (word then space) and
      // `(a+b){2}` (a then b) share nothing and measure 0.1 ms / 1.2 ms. `(a+a+){2}z`, which
      // shares `a` internally, is the 115 s case, so the test is on the body's own edges.
      if (!branches && !canSplitRun(inner)) continue;
      splitBudget *= repeat;
      if (splitBudget >= SPLIT_REPEAT_BUDGET) return true;
      continue;
    }
    i += 1;
  }
  return false;
}

// --- character-set approximation for the split test ------------------------
// Ranges are `[lo, hi]` code units. Only what a *feed title* can contain matters, so the
// approximation is deliberately coarse: an atom this cannot parse is assumed to overlap
// everything, which keeps the guard on the safe side.
const DIGIT_RANGES = [[0x30, 0x39]];
const WORD_RANGES = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
const SPACE_RANGES = [[0x09, 0x0d], [0x20, 0x20]];
const ANY_RANGES = [[0x00, 0x10ffff]];

/**
 * The body of a `\p{…}` / `\P{…}` property escape starting at `i` (the `{`), or null.
 *
 * There is exactly one reader for this so the four places that have to step over a property
 * cannot drift apart again — they already had: the measured backstop decided "does this body need
 * `u`?" by trying to compile it, the character-set approximation answered `null` (= unknown), and
 * the flattener answered "consume the braces, push an atom with unknown ranges". Three answers to
 * one question, and the disagreement between the first and the other two is what let
 * `/\p{L}+\p{L}+z/u` through every gate at once (see `regexShowsBacktracking`).
 *
 * @param {string} body
 * @param {number} i index of the `{`
 * @returns {string|null} the property name, or null when this is not a property escape
 */
function propertyEscapeName(body, i) {
  if (body[i] !== '{') return null;
  const close = body.indexOf('}', i + 1);
  if (close === -1) return null;
  return body.slice(i + 1, close);
}

/**
 * Is this escape one whose meaning depends on the `u` flag?
 *
 * `\p{…}`, `\P{…}` and `\u{…}` are *syntax* under `u` and plain text without it:
 * `new RegExp('\\p{L}', 'i')` does not throw, it matches the literal `p{L}` — and `\u{61}` matches
 * the literal `u` followed by the literal `{61}`. Every consumer of an escape therefore has to ask
 * this instead of testing "did compiling throw", which is the question that produced the round-15
 * bypass.
 *
 * `\k<name>` is deliberately *not* in this set: it is a backreference under `u` and a literal `k`
 * without it, but a pattern containing one is not a pattern whose *cost* the probe can get wrong —
 * both readings are cheap — and the compile fallback already covers the syntax side.
 *
 * @param {string} code the character after the backslash
 */
function escapeNeedsUnicodeFlag(code) {
  return code === 'p' || code === 'P';
}

/** Everything outside `ranges`. */
function complementRanges(ranges) {
  const sorted = ranges.map(([lo, hi]) => [lo, hi]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let next = 0;
  for (const [lo, hi] of sorted) {
    if (lo > next) out.push([next, lo - 1]);
    if (hi + 1 > next) next = hi + 1;
  }
  if (next <= 0x10ffff) out.push([next, 0x10ffff]);
  return out;
}

/**
 * The same set plus the other case of every ASCII letter it covers.
 *
 * A rule may carry the `i` flag and the guard has to assume it does: `/[a-z]+x[A-Z]+x[a-z]+z/i`
 * measured 2.4 s on a 512-character title, and with case-sensitive ranges the two letter runs
 * look disjoint, so every structural test passed it.
 */
function withCaseFold(ranges) {
  const out = [];
  for (const [lo, hi] of ranges) {
    out.push([lo, hi]);
    const upperLo = Math.max(lo, 0x41);
    const upperHi = Math.min(hi, 0x5a);
    if (upperLo <= upperHi) out.push([upperLo + 32, upperHi + 32]);
    const lowerLo = Math.max(lo, 0x61);
    const lowerHi = Math.min(hi, 0x7a);
    if (lowerLo <= lowerHi) out.push([lowerLo - 32, lowerHi - 32]);
  }
  return out;
}

// The negated escapes are the *complement* of their class, not "anything". Approximating `\S`
// as everything made `\S+` and `\s+` look like one run, so `/\S+\s+\S+\s+\S+/` — the shape of
// every "three words in a row" rule — was downgraded to a literal search that can never match.
const NON_DIGIT_RANGES = complementRanges(DIGIT_RANGES);
const NON_WORD_RANGES = complementRanges(WORD_RANGES);
const NON_SPACE_RANGES = complementRanges(SPACE_RANGES);

/** Character ranges for one escape sequence (`\d`, `\w`, `\s`, `\.`), or null if unknown. */
function escapeRanges(code) {
  if (code === 'd') return DIGIT_RANGES;
  if (code === 'D') return NON_DIGIT_RANGES;
  if (code === 'w') return WORD_RANGES;
  if (code === 'W') return NON_WORD_RANGES;
  if (code === 's') return SPACE_RANGES;
  if (code === 'S') return NON_SPACE_RANGES;
  if (code === 'b' || code === 'B') return [];
  // `\p{…}` / `\P{…}`: which characters a Unicode property covers cannot be approximated here.
  // "Unknown" is read as "overlaps everything", which is the safe answer — and it is the *only*
  // answer that is safe, because the property only means anything under `u`. Without it the
  // escape is the literal text `p{L}`, which is a different character set entirely, so guessing
  // "letters" from the name would be a guess about a regex the engine is not going to run.
  if (escapeNeedsUnicodeFlag(code)) return null;
  return [[code.charCodeAt(0), code.charCodeAt(0)]];
}

/** Character ranges for a `[...]` class body, or null when it is too complex to approximate. */
function classRanges(body) {
  const ranges = [];
  let i = 0;
  const negated = body[0] === '^';
  if (negated) i = 1;
  while (i < body.length) {
    if (body[i] === '\\') {
      const inner = escapeRanges(body[i + 1] || '');
      if (!inner) return null;
      ranges.push(...inner);
      i += 2;
      continue;
    }
    const lo = body.charCodeAt(i);
    if (body[i + 1] === '-' && i + 2 < body.length) {
      ranges.push([lo, body.charCodeAt(i + 2)]);
      i += 3;
      continue;
    }
    ranges.push([lo, lo]);
    i += 1;
  }
  // A negated class is the complement of its members. "Everything" was the safe-but-wrong
  // answer: it made `[^,]+,[^,]+` look like two overlapping runs separated by a character they
  // can both match. The complement is folded first, so `[^x]` excludes `X` under `i` too.
  return negated ? complementRanges(withCaseFold(ranges)) : ranges;
}

/**
 * The character ranges the first atom of `body` can match.
 * @returns {Array<[number, number]>|null} null when it cannot be determined
 */
function firstAtomRanges(body) {
  // Skip leading group/modifier syntax *as a unit*, then look at the real first atom.
  //
  // The old loop consumed `^`, `(` and `?` one character at a time, so `(?:a|b)` stopped on the
  // `:` and reported its ranges as `:` — which overlaps no `a`. Two adjacent `(a|b)+` /
  // `(?:a|b)+` repeats therefore looked disjoint, `/(a|b)+(?:a|b)+z/` compiled as a regex, and it
  // cost 2.3 s on a 911-character title.
  let i = 0;
  for (;;) {
    if (body[i] === '^') {
      i += 1;
      continue;
    }
    if (body[i] !== '(') break;
    // `(` may open a modifier (`?:`, `?=`, `?!`, `?<=`, `?<!`, `?<name>`) or a plain group.
    const modifier = /^\((?:\?:|\?=|\?!|\?<=|\?<!|\?<[A-Za-z_$][\w$]*>)/.exec(body.slice(i));
    if (!modifier) break;
    i += modifier[0].length;
  }
  // A plain `(` is just the group's opening bracket: step over it once.
  if (body[i] === '(') i += 1;
  if (i >= body.length) return null;
  const ch = body[i];
  if (ch === '\\') return escapeRanges(body[i + 1] || '');
  if (ch === '[') {
    const end = body.indexOf(']', i + 1);
    if (end === -1) return null;
    return classRanges(body.slice(i + 1, end));
  }
  if (ch === '.') return ANY_RANGES;
  if ('|)$*+{'.includes(ch)) return null;
  return [[ch.charCodeAt(0), ch.charCodeAt(0)]];
}

/**
 * The character ranges the last atom of `body` can match, ignoring its trailing quantifier.
 * @returns {Array<[number, number]>|null} null when it cannot be determined
 */
function lastAtomRanges(body) {
  let end = body.length;
  // A *nullable* trailing atom means the group can stop before it, so the split point is not
  // the atom's own character set at all: the repeat can hand over wherever it likes.
  //
  // This reported the ranges of the atom the quantifier was attached to, so `[A-Za-z]+\s?`
  // looked like "letters" and `(?:[A-Za-z]+\s?){10}z` was accepted as a regex because `\s`
  // does not overlap letters. With the optional space *absent* from the title every repetition
  // can stop anywhere in one unbroken letter run, which is exactly the ambiguity the split test
  // exists to find. Measured on a title of one letter repeated: 278 ms at 24 characters,
  // 1 197 ms at 32, 16 197 ms at 40 — i.e. never returning at the parser's 512-character cap.
  // "Everything" is the conservative answer, and it is the correct one: an atom that can match
  // nothing imposes no constraint on where the previous repetition ends.
  if (isNullableTail(body)) return ANY_RANGES;
  // Strip the trailing quantifier (`+`, `*`, `?`, `{n,m}`) and a lazy marker.
  if (end > 0 && body[end - 1] === '?') end -= 1;
  const brace = /\{(\d+)(?:,(\d*))?\}$/.exec(body.slice(0, end));
  if (brace) end -= brace[0].length;
  else if (end > 0 && (body[end - 1] === '+' || body[end - 1] === '*')) end -= 1;
  if (end <= 0) return null;
  const last = end - 1;
  if (body[last] === ']') {
    const open = body.lastIndexOf('[', last);
    if (open === -1) return null;
    return classRanges(body.slice(open + 1, last));
  }
  // A body that ends in `)` is a *group*, and a quantifier on it repeats whatever the group
  // matches — so the split point is decided by the group's own edges, not by "unknown".
  //
  // Returning null here (which `rangesOverlap` reads as "overlaps everything", so it looked
  // conservative) only helped when `canSplitRun` was reached at all. It was not: the caller
  // first asks `endsWithVariableAtom`, which looks at the last *character* and saw `)`, so
  // `((a+)){10}z` skipped the whole split test and compiled as a regex — 373 ms at 24
  // characters, 1 156 ms at 32, 15 393 ms at 40, while the unwrapped `(a+){10}z` is correctly
  // refused. One extra pair of parentheses was enough to get a catastrophic rule into the store.
  if (body[last] === ')') {
    const open = matchingGroupStart(body, last);
    if (open === -1) return null;
    return lastAtomRanges(body.slice(open + 1, last));
  }
  if (last > 0 && body[last - 1] === '\\') return escapeRanges(body[last]);
  const ch = body[last];
  if ('.*+?{|^$'.includes(ch)) return null;
  return [[ch.charCodeAt(0), ch.charCodeAt(0)]];
}

/**
 * Is the last atom of `body` optional, i.e. can the body stop before consuming it?
 *
 * `a?`, `a*`, `a{0,3}` and `(a)?` are; `a+`, `a{2,3}`, `ab` are not. `{0,}` is the `*` case.
 * @param {string} body
 */
function isNullableTail(body) {
  if (!body) return false;
  let tail = body;
  // A lazy marker does not change how much is consumed.
  if (tail.endsWith('?') && /[+*}]/.test(tail[tail.length - 2] || '')) tail = tail.slice(0, -1);
  if (tail.endsWith('*')) return true;
  // `{0}` and `{0,n}` are nullable; `{1}` and `{2,3}` are not. The minimum is what decides.
  const brace = /\{(\d+)(?:,(\d*))?\}$/.exec(tail);
  if (brace) return Number(brace[1]) === 0;
  return tail.endsWith('?');
}

/**
 * Index of the `(` that opens the group closed by the `)` at `closeIndex`, or -1.
 * Scans backwards, skipping escapes and character classes, so `[)]` and `\)` are not counted.
 * @param {string} body
 * @param {number} closeIndex
 */
function matchingGroupStart(body, closeIndex) {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i -= 1) {
    const ch = body[i];
    // A character class is opaque: its brackets and parens are members, not structure.
    if (ch === ']') {
      let open = i - 1;
      while (open > 0 && body[open] !== '[') {
        open -= body[open] === '\\' ? 2 : 1;
      }
      if (open >= 0 && body[open] === '[') i = open;
      continue;
    }
    if (ch === '\\') {
      i -= 1;
      continue;
    }
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Do two range lists share at least one character? Unknown input counts as "yes". */
function rangesOverlap(a, b) {
  if (!a || !b) return true;
  const left = withCaseFold(a);
  const right = withCaseFold(b);
  for (const [alo, ahi] of left) {
    for (const [blo, bhi] of right) {
      if (alo <= bhi && blo <= ahi) return true;
    }
  }
  return false;
}

/**
 * Can one run of characters be split between two repetitions of this group?
 *
 * True only when the group can stop anywhere *and* its first and last atoms can match the same
 * character. That shared character is what makes the split ambiguous: `(a+){2}` can divide any
 * run of `a` in two ways, `(\w+\s+){2}` cannot (a word ends where a space begins).
 */
function canSplitRun(inner) {
  if (!inner) return false;
  return rangesOverlap(firstAtomRanges(inner), lastAtomRanges(inner));
}

/**
 * Split a group body on its *top-level* `|`, or `null` when it has none.
 *
 * A nested group's bars belong to that group, and a class's `|` is a member, so both are skipped
 * as units — the same walk `gapRequiresChar` already does. `(a|b)` yields `['a', 'b']`;
 * `([a|b])` yields `null` (the bar is a class member); `(x(y|z))` yields `null`.
 *
 * @param {string} inner group body, without the surrounding parentheses
 * @returns {string[]|null}
 */
function splitTopLevelAlternation(inner) {
  let body = String(inner || '');
  // Drop a leading group modifier before scanning.
  //
  // `extractTags`-style walks aside, the *body* of `(?:a|a)` is `?:a|a`, so the first branch read
  // as `?:a` and its first atom as `?` — which overlaps nothing. `/(?:a|a){20}c/` therefore
  // passed every check and ran for 42 s on a 911-character title, while the capturing spelling
  // `/(a|a){20}c/` was correctly refused. The modifier is syntax, not a branch.
  const modifier = /^\?(?::|<[=!]|<[A-Za-z_$][\w$]*>|[=!])/.exec(body);
  if (modifier) body = body.slice(modifier[0].length);
  const branches = [];
  let depth = 0;
  let start = 0;
  let sawBar = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (body[j] === '^') j += 1;
      if (body[j] === ']') j += 1;
      while (j < body.length && body[j] !== ']') j += body[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      continue;
    }
    if (ch === '|' && depth === 0) {
      branches.push(body.slice(start, i));
      start = i + 1;
      sawBar = true;
    }
  }
  if (!sawBar) return null;
  branches.push(body.slice(start));
  return branches;
}

/**
 * Can `inner` stop at more than one place inside a run of one character, i.e. does its body end
 * in a variable-length atom?
 *
 * `a+`, `a*`, `a{2,3}`, `a?`, `\w+` and `[ab]+` can; `ab`, `\d`, `\.`, `[ab]`, `a+b` and `a{2}`
 * cannot. This is the whole reason the guard can keep `(\d+\.){3}` (1.4 ms) and `(a+b){2}`
 * (1.2 ms) as regexes while refusing `(a+){2}` (600 ms on a 512-character title).
 */
function endsWithVariableAtom(inner) {
  let body = String(inner || '');
  if (!body) return false;
  // A body that ends in a group is decided by that group's own last atom.
  //
  // This looked only at the final *character*, so `((a+)){10}z` ended in `)` and was answered
  // "no variable atom" — which skipped the split test entirely and let the pattern compile as a
  // regex (373 ms at 24 characters, 15 393 ms at 40), while the unwrapped `(a+){10}z` is refused.
  // One redundant pair of parentheses was all it took.
  if (body.endsWith(')')) {
    const open = matchingGroupStart(body, body.length - 1);
    if (open === -1) return false;
    return endsWithVariableAtom(body.slice(open + 1, -1));
  }
  // A lazy marker (`+?`, `*?`, `{2,3}?`) does not change how much the quantifier consumes.
  if (body.endsWith('?') && /[+*}]/.test(body[body.length - 2] || '')) {
    body = body.slice(0, -1);
  }
  if (body.endsWith('*') || body.endsWith('+')) return true;
  const brace = /\{(\d+)(?:,(\d*))?\}$/.exec(body);
  if (brace) {
    // `{n}` is a fixed count; `{n,}` and `{n,m}` are not.
    if (brace[2] === undefined) return false;
    const min = Number(brace[1]);
    const max = brace[2] === '' ? Infinity : Number(brace[2]);
    return max > min;
  }
  // A bare trailing `?` is the optional quantifier, which is variable too.
  return body.endsWith('?');
}

/** Shape 3: three or more unbounded quantifiers in a row with nothing required between them. */
function hasUnsafeFlatRun(body, sites) {
  // The gap is measured with `gapRequiresChar`, not by its raw length. Group syntax is
  // *not* text: `(?:)` and `(?i)` are zero-width, so `a+(?:)a+(?:)a+b` has no required character
  // between the three quantifiers — but a raw length count read `(?:)` as three of them and let
  // the pattern compile as a regex. Measured on a 200-character title that pattern took 586 ms,
  // and the four-group spelling took 23 s: the guard's own worst case, reachable from one stored
  // rule, which is exactly what this function exists to prevent.
  // Single-atom quantifiers drive the *run* test; every site (groups included) drives the
  // *product* test below.
  //
  // The run test asks "can these repeats all split one run of one character", and for that a
  // group's own internal structure matters more than its first atom: `(\w+\s+){2}` and
  // `\s*#?\s*\d+` both look like overlaps at the edges but are provably cheap, and folding groups
  // into the run chain refused them. The product test asks a different question — "how many ways
  // can the input be divided among consecutive bounded repeats" — and there a group counts like
  // anything else: dropping group sites from it is what let
  // `/(a*)\w{0,50}(?:a|b){2}[ab][a-z]{3,}z/` run for 53 s on a 911-character title.
  const singles = sites.filter((site) => site.kind === 'single');
  // Every quantifier stays in the chain, including the nullable ones (`\s*`, `.*`, `x{0,2}`).
  //
  // Filtering nullable sites out was wrong in the one direction that matters: it deleted the
  // *whole family* of bombs built from `*`. `isNullableSite()` is true for `*` by definition, so
  // `/.*.*.*x/` left the chain empty, compiled as a real regex with no problem reported, and
  // cost 352 ms on a 200-character title — exponential, i.e. minutes at the 911-character cap,
  // and the same rule runs in the worker on ingestion. `/a*a*a*b/` was the same shape.
  //
  // The separator problem the filter was meant to solve (`a+\s*a+\s*a+b` must stay a bomb even
  // though `a` and `\s` do not overlap) is handled below by keeping the *previous* site when a
  // nullable site cannot extend the run, instead of dropping it and resetting.
  const chain = singles;
  if (chain.length === 0) return false;
  let run = 1;
  // The site the run is currently anchored on. It is *not* simply `chain[i - 1]`: a nullable
  // separator that cannot consume the run's characters is skipped over, and the run keeps its
  // anchor so the next real repeat is compared against the right predecessor.
  let anchor = chain[0];
  for (let i = 1; i < chain.length; i += 1) {
    const site = chain[i];
    const gap = body.slice(anchor.quantEnd, site.atomStart);
    if (gapRequiresChar(gap)) {
      run = 1;
      anchor = site;
      continue;
    }
    // A zero-width gap only extends the run when the two quantifiers can consume the *same*
    // characters. That is the difference between the shipped digest rule and a bomb:
    // `\s*#?\s*\d+` has the same zero-width `#?` gap as `[a-z]+[0-9]?[a-z]+…`, but its chain
    // stops at `\d+` because a digit is not whitespace. Counting gaps alone made the digest
    // rule look like a three-deep run (it is two, and that is why it is safe), while
    // `/[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+[0-9]?[a-z]+z/` — four overlapping repeats separated by
    // nullable atoms — compiled as a real regex and cost 260 ms at 80 characters, 894 ms at
    // 160 and 23 s at 320, i.e. never returning at the parser's 512-character title cap.
    const prev = firstAtomRanges(body.slice(anchor.atomStart, anchor.quantEnd));
    const next = firstAtomRanges(body.slice(site.atomStart, site.quantEnd));
    if (rangesOverlap(prev, next)) {
      run += 1;
      anchor = site;
    } else if (isNullableSite(body, site)) {
      // A nullable site that cannot consume what the run consumes is a *separator*: it neither
      // extends the run nor breaks it. `a+\s*a+\s*a+b` is three `a+` with `\s*` between them, so
      // the run has to keep counting across the `\s*` — resetting here is what let that pattern
      // (and the shipped digest rule's cousin) come back as a regex. The anchor stays put so the
      // next `a+` is still compared against the previous `a+`.
      continue;
    } else {
      run = 1;
      anchor = site;
    }
    // Two adjacent repeats that consume the *same* characters are already a bomb: the backtracker
    // has to try every place to split one run between them, which is quadratic per pair and
    // compounds with a trailing required character. Measured on a 911-character title:
    // `/[a-z]+[a-z]+z/` 1.1 s, `/\s*\s*z/` 1.1 s, `/#*#*z/` 1.1 s — all of them single-pair
    // patterns that the three-repeat threshold left alone.
    //
    // The digest rule the threshold was pinned to (`\s*#?\s*\d+`) is unaffected because its
    // chain stops at `\d+`: a digit is not whitespace, so the second `\s*` never *overlaps* the
    // previous site. That is the distinction — not the repeat count — and it is why this is
    // `overlaps && run >= 2` rather than a lower global threshold.
    // Two *unbounded* overlapping repeats are already a bomb; a bounded pair is not — `{0,4}`
    // twice costs 0.8 ms at the 911-character cap, and the product test above is the right place
    // for bounded widths. Without the unbounded qualifier this refused `.{0,4}.{0,4}x`.
    const bothUnbounded = isUnboundedSite(body, anchor) && isUnboundedSite(body, site);
    if (run >= UNSAFE_FLAT_RUN || (run >= 2 && bothUnbounded && rangesOverlap(prev, next))) {
      return true;
    }
  }

  return false;
}

/**
 * Are there two variable-length repeats that can consume the same characters?
 *
 * Deliberately *not* adjacency-based. `/(a)+[a-z][a-z](a*)?z/` separates its two overlapping
 * repeats with two required atoms, so both the run chain and the product chain reset between
 * them — and the pattern still cost 3.7 s on a 911-character title, because the engine must try
 * every place to hand one run of `a`s to the first repeat and every place to hand what is left to
 * the third. `(a|b){0,9}(a|b)*[^x]{2}(a)*z` was 26 s.
 *
 * Two overlapping repeats anywhere in the pattern is therefore enough. This is a coarser test
 * than the run and product chains, so it runs last: the chains still decide the shapes they can
 * decide precisely, and this only catches what falls between them.
 *
 * Only *variable-length* repeats count (`+`, `*`, `{n,}`, `{m,n}` with m > n). A fixed `{3}` or a
 * `?` consumes a bounded amount and cannot be handed an arbitrary share of a run, which is what
 * keeps ordinary patterns such as `(\d+\.){3}\d+` and `(a+b){2}` regexes.
 *
 * @param {string} body
 * @param {Array<{kind: string, atomStart: number, quantEnd: number}>} sites
 * @returns {boolean}
 */
function hasUnsafeOverlapPair(body, sites) {
  // Only *unbounded* repeats count here (`+`, `*`, `{n,}`) — a bounded `{0,50}` is already the
  // product test's job, and treating it as unbounded refused `(\d+\.){3}\d+` and `\w+@\w+\.\w+`,
  // both of which are measurably cheap.
  // Wide bounded repeats count too: `{0,50}` has no ceiling that matters at the 911-character
  // cap, and `/(a|b){0,9}(a|b)*[^x]{2}(a)*z/` (26 s) needs three of them to be caught. The
  // narrow ones are still excluded — see `isWideEnoughToSplit`.
  const variable = sites.filter((site) => isUnboundedSite(body, site) || isWideEnoughToSplit(body, site));
  for (let i = 0; i < variable.length; i += 1) {
    for (let j = i + 1; j < variable.length; j += 1) {
      const a = firstAtomRanges(body.slice(variable[i].atomStart, variable[i].quantEnd));
      const b = firstAtomRanges(body.slice(variable[j].atomStart, variable[j].quantEnd));
      if (!rangesOverlap(a, b)) continue;
      // A gap only separates the two repeats when it requires a character that *cannot* be part
      // of the runs. That is what keeps `(\d+\.){3}\d+` (a literal `.` between digit runs),
      // `\w+@\w+\.\w+` (an `@`, then a `.`) and the shipped digest rule as regexes, while
      // `/(a)+[a-z][a-z](a*)?z/` is refused: its `[a-z]` gap requires characters, but they
      // overlap the `a` runs, so the engine can still hand one run of `a`s across it.
      const gap = body.slice(variable[i].quantEnd, variable[j].atomStart);
      if (!gapRequiresChar(gap)) return true;
      if (gapOverlapsRuns(gap, a, b)) return true;
    }
  }
  return false;
}

/**
 * Is this a bounded repeat wide enough to be handed a meaningful share of a run?
 *
 * `{0,50}` and `{1,100}` are; `{0,4}` and `{3}` are not. The floor matches
 * `WIDE_BOUNDED_MAX`, so this test and the flat-run collector agree about what counts as wide.
 *
 * @param {string} body
 * @param {{atomStart: number, quantEnd: number}} site
 * @returns {boolean}
 */
function isWideEnoughToSplit(body, site) {
  const open = body.lastIndexOf('{', site.quantEnd);
  if (open < site.atomStart) return false;
  const brace = WIDE_BOUNDED_BRACE.exec(body.slice(open, site.quantEnd));
  // A higher floor than the flat-run collector's: a `{0,4}` pair costs 0.02 ms at the cap, and
  // the shipped tag rule is built from exactly those, so the pair test must not see them. The
  // shapes it exists for use `{0,50}`-scale bounds.
  return Boolean(brace) && Number(brace[2]) >= PAIR_WIDE_BOUNDED_MAX;
}

/**
 * Does a gap between two repeats consist only of atoms that can consume what the runs consume?
 *
 * `(a)+[a-z][a-z](a*)?z` has a gap that *requires* two characters, so `gapRequiresChar()` says
 * "separated" — but `[a-z]` matches `a`, so those two characters are just more of the same run and
 * the engine still has to try every split (3.7 s at 911 characters). `(\d+\.){3}\d+` has a `.`
 * gap, which no digit can satisfy, so the run genuinely stops there.
 *
 * @param {string} gap
 * @param {Array<[number, number]>} a ranges of the run before the gap
 * @param {Array<[number, number]>} b ranges of the run after the gap
 * @returns {boolean} true when every required atom in the gap overlaps both runs
 */
function gapOverlapsRuns(gap, a, b) {
  let i = 0;
  let sawRequired = false;
  while (i < gap.length) {
    const ch = gap[i];
    if (ch === '\\') {
      // `\b`/`\B` are zero-width; anything else is one consuming atom.
      const code = gap[i + 1] || '';
      if (code === 'b' || code === 'B') {
        i += 2;
        continue;
      }
      if (!rangesOverlap(escapeRanges(code), a) || !rangesOverlap(escapeRanges(code), b)) return false;
      sawRequired = true;
      i += 2;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (gap[j] === '^') j += 1;
      if (gap[j] === ']') j += 1;
      while (j < gap.length && gap[j] !== ']') j += gap[j] === '\\' ? 2 : 1;
      const ranges = classRanges(gap.slice(i + 1, j));
      // A class separates the runs only when it cannot match what they match. `[^x]` covers `a`,
      // so `\w+.[^x]{0,9}(a|b)*z` keeps overlapping (31 s at the cap); `[0-9]` between two letter
      // runs does separate them.
      if (!ranges || !rangesOverlap(ranges, a) || !rangesOverlap(ranges, b)) return false;
      sawRequired = true;
      i = j + 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '?' || ch === ':' || ch === '|' || ch === '^' || ch === '$') {
      i += 1;
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{' || ch === '}') {
      // A quantified gap atom can match nothing, so it separates nothing.
      return false;
    }
    // `.` is the broadest wildcard: it can match anything either run matches, so it does not
    // separate them. `\w+.[^x]{0,9}(a|b)*z` — a `.` gap between three overlapping repeats — cost
    // 31 s at the cap.
    if (ch === '.') {
      sawRequired = true;
      i += 1;
      continue;
    }
    // Any other bare atom is a *literal*: the engine must match that exact character before the
    // second repeat can start, so it cannot hand one run straight across. `a.*b.*c` and
    // `\s*#\s*\d+` are the canonical shapes — the literal `b`/`c`/`#` pins the match.
    return false;
  }
  return sawRequired;
}

// --- chain analysis ---------------------------------------------------------
//
// The chain test flattens a pattern into the atoms one execution path visits and asks how many
// of them are variable-length *and* can be handed the same characters. Two such atoms are
// quadratic in the title length, which the existing pair test already refuses for unbounded
// repeats; three are cubic, and that is what this adds — plus the shapes the pair test cannot
// see at all: `?` chains (`a?a?a?…`, 2^n), bounded repeats inside a group that is itself
// repeated (`(?:.+,){3}`), and literal gaps the runs can consume (`.*x.*x.*x`).
//
// A gap between two variable atoms does not separate them when every atom in it is either
// nullable or can match what both runs match: `a.*b.*c` stays a regex because `b` and `c` are
// consumed by the `.*`s, but there are only two of those. `\s*#?\s*\d+` stays a regex because a
// digit is not whitespace. `(\d+\.){3}\d+` stays a regex because a dot is not a digit.
const ZERO_WIDTH_ATOM = Object.freeze({
  ranges: [],
  variable: false,
  nullable: true,
  zeroWidth: true,
});
const UNKNOWN_ATOM = Object.freeze({
  ranges: null,
  variable: true,
  nullable: true,
  zeroWidth: false,
});

/**
 * The quantifier starting at `i`, or null when there is none.
 * @returns {{end: number, min: number, max: number, variable: boolean, nullable: boolean}|null}
 */
function readQuantifier(body, i) {
  const ch = body[i];
  let min;
  let max;
  let end;
  if (ch === '*') {
    min = 0;
    max = Infinity;
    end = i + 1;
  } else if (ch === '+') {
    min = 1;
    max = Infinity;
    end = i + 1;
  } else if (ch === '?') {
    min = 0;
    max = 1;
    end = i + 1;
  } else if (ch === '{') {
    const brace = /^\{(\d+)(,(\d*))?\}/.exec(body.slice(i));
    if (!brace) return null;
    min = Number(brace[1]);
    max = brace[2] === undefined ? min : (brace[3] === '' ? Infinity : Number(brace[3]));
    end = i + brace[0].length;
  } else {
    return null;
  }
  // A lazy marker changes which match is preferred, never how many there are.
  if (body[end] === '?') end += 1;
  return { end, min, max, variable: max > min, nullable: min === 0 };
}

/** Index of the `)` that closes the group opened at `openIndex`, or -1. */
function matchingGroupEnd(body, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (body[j] === '^') j += 1;
      if (body[j] === ']') j += 1;
      while (j < body.length && body[j] !== ']') j += body[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Flatten `body` into the atoms an execution path visits, in order.
 *
 * Groups are expanded by their repetition count (capped at `CHAIN_REPEAT_CAP`) so that a chain
 * running across the boundary between two repetitions is visible; an alternation contributes
 * its branches one after another, which can only make the answer more conservative. Anything
 * this walk cannot read becomes `UNKNOWN_ATOM` — variable, and overlapping everything.
 *
 * Lookarounds are *transparent* here: they consume nothing, so the atoms on either side of one
 * still compete for the same characters. Their own bodies are handed back through
 * `lookarounds` so the caller can judge each assertion separately (see `hasCubicChain`).
 *
 * `budget` carries *two* counters and both are needed. `count` bounds what the walk produces (the
 * atoms, and so the size of the chain it hands to `hasChainOf`); `work` bounds what the walk
 * *does*. They are not the same thing: a lookaround body pushes no atom, so a pattern built only
 * from nested assertions drove `count` to zero while expanding 3^depth group bodies. See
 * `CHAIN_WORK_BUDGET`.
 *
 * @param {string} body
 * @param {Array<object>} out
 * @param {{count: number, work: number}} budget shared by every pass over one pattern
 * @param {string[]} [lookarounds] collects the bodies of every assertion encountered
 */
function flattenAtoms(body, out, budget, lookarounds = null) {
  let i = 0;
  const push = (ranges, quant, forcedVariable = false) => {
    budget.count += 1;
    out.push({
      ranges,
      variable: forcedVariable || Boolean(quant && quant.variable),
      nullable: forcedVariable || Boolean(quant && quant.nullable),
      zeroWidth: false,
    });
  };
  while (i < body.length) {
    if (budget.count >= CHAIN_ATOM_BUDGET) {
      out.push(UNKNOWN_ATOM);
      return;
    }
    const ch = body[i];
    if (ch === '\\') {
      const code = body[i + 1] || '';
      i += 2;
      if (code === 'b' || code === 'B') {
        out.push(ZERO_WIDTH_ATOM);
        continue;
      }
      let ranges = null;
      let forcedVariable = false;
      if (code >= '1' && code <= '9') {
        // A backreference matches whatever its group matched: any length, any characters.
        forcedVariable = true;
      } else if (code === 'k') {
        const named = /^<[^>]*>/.exec(body.slice(i));
        if (named) i += named[0].length;
        forcedVariable = true;
      } else if (code === 'p' || code === 'P') {
        // `\p{…}` / `\P{…}`: the ranges are "unknown, matches anything".
        //
        // `ranges` is already `null` here, so this assignment is a statement of intent rather than
        // a fix — but it is the intent that matters, and it was nowhere written down: the only
        // thing that made the old code right was that no earlier branch had set `ranges` in this
        // iteration. The property name is now read through the shared `propertyEscapeName` so this
        // cannot drift from `escapeRanges` and the measured backstop, which are the other two
        // readers of the same syntax.
        const property = propertyEscapeName(body, i);
        if (property !== null) i += property.length + 2;
        ranges = null;
      } else if (code === 'x') {
        const hex = /^[0-9a-fA-F]{2}/.exec(body.slice(i));
        if (hex) {
          ranges = [[parseInt(hex[0], 16), parseInt(hex[0], 16)]];
          i += 2;
        }
      } else if (code === 'u') {
        const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(body.slice(i));
        const plain = /^[0-9a-fA-F]{4}/.exec(body.slice(i));
        if (braced) {
          const cp = parseInt(braced[1], 16);
          ranges = cp <= 0x10ffff ? [[cp, cp]] : null;
          i += braced[0].length;
        } else if (plain) {
          ranges = [[parseInt(plain[0], 16), parseInt(plain[0], 16)]];
          i += 4;
        }
      } else if (code === 'c') {
        // Control escape (`\cA`): one more letter follows; the character is not worth resolving.
        i += 1;
      } else {
        ranges = escapeRanges(code);
      }
      const quant = readQuantifier(body, i);
      if (quant) i = quant.end;
      push(ranges, quant, forcedVariable);
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (body[j] === '^') j += 1;
      if (body[j] === ']') j += 1;
      while (j < body.length && body[j] !== ']') j += body[j] === '\\' ? 2 : 1;
      if (j >= body.length) {
        out.push(UNKNOWN_ATOM);
        return;
      }
      const ranges = classRanges(body.slice(i + 1, j));
      i = j + 1;
      const quant = readQuantifier(body, i);
      if (quant) i = quant.end;
      push(ranges, quant);
      continue;
    }
    if (ch === '(') {
      // Charge the expansion *before* doing it, and stop when the pattern has asked for more than
      // one pattern may cost. The unit is "one group body expanded once", which is the thing that
      // multiplies: a `{3}` around a group triples the work of everything inside it, so nesting
      // is 3^depth. Charging the atom count instead (the old `CHAIN_ATOM_BUDGET`) missed every
      // pattern whose groups contain only assertions, because an assertion pushes no atom.
      //
      // Running out is answered with `UNKNOWN_ATOM` — "variable, matches anything" — the same
      // conservative answer the atom budget gives, and it makes the chain test refuse the pattern.
      // A rule that needs this many expansions is not a rule whose cost can be reasoned about, and
      // refusing it costs the user one literal search; letting it through costs the reader a
      // frozen page.
      budget.work += 1;
      if (budget.work > CHAIN_WORK_BUDGET) {
        out.push(UNKNOWN_ATOM);
        return;
      }
      const close = matchingGroupEnd(body, i);
      if (close === -1) {
        // Unbalanced: the pattern does not compile, and the caller's own syntax check says so.
        out.push(UNKNOWN_ATOM);
        return;
      }
      const inner = body.slice(i + 1, close);
      i = close + 1;
      const quant = readQuantifier(body, i);
      if (quant) i = quant.end;
      const modifier = /^\?(?::|<[=!]|<[A-Za-z_$][\w$]*>|[=!])/.exec(inner);
      const isLookaround = Boolean(modifier) && /^\?(?:=!?|<[=!])/.test(modifier[0]);
      const innerBody = modifier ? inner.slice(modifier[0].length) : inner;
      const branches = splitTopLevelAlternation(innerBody) || [innerBody];
      const max = quant ? quant.max : 1;
      const reps = max === 0 ? 0 : Math.min(Math.max(max, 1), CHAIN_REPEAT_CAP);
      // A lookaround consumes nothing, so it must not cut the chain of the atoms around it.
      //
      // It used to be flattened between two `BARRIER_ATOM`s, which put the barrier exactly where
      // the danger is: `a*(?=a)a*(?=a)a*(?=a)z` is three unbounded repeats over one run of `a`s —
      // each assertion only requires that an `a` follows — and it cost 12.5 ms at 128 characters
      // and 2 194 ms at 512. Worse, the guard's own measured backstop then had to *run* it:
      // `compileFilterRules` took 10 340 ms on those 24 characters and k=4 did not return in 60 s.
      // Compilation happens on every rule reload in the reader, the worker, the storage layer and
      // the popup, so the guard itself had become the freeze.
      //
      // Its body still has to be judged, because three variable atoms inside *one* assertion do
      // multiply with each other — that is the shape round 13 pinned as `(?=.*x.*y.*z)q`. So the
      // body goes to `lookarounds` for a separate chain test instead of into this chain.
      if (isLookaround) {
        const inner = branches.length === 1 ? branches[0] : branches.join('|');
        // The list itself is a cost: one entry per expansion, and the caller re-flattens each one.
        // `CHAIN_WORK_BUDGET` is what keeps this bounded — without it, 3^16 assertions were
        // collected here and then walked again, which is the 13.9 s (and the `RangeError` at depth
        // 18: an array cannot hold 3^18 entries).
        if (lookarounds) lookarounds.push(inner);
        // `(?=…)` is not quantifiable in JS, so `quant` is always null here; the modifier itself
        // is the only syntax.
        continue;
      }
      const mark = out.length;
      for (let r = 0; r < reps; r += 1) {
        for (const branch of branches) flattenAtoms(branch, out, budget, lookarounds);
      }
      // Propagate the group's own quantifier onto what the expansion produced.
      //
      // `readQuantifier` was called here and the result thrown away, so every quantified group was
      // flattened as if it were required: `(?:a)?` became a *required* `a` atom with
      // `variable: false`. Sixteen of them therefore looked like sixteen literals, the chain saw no
      // variable atoms at all, and the measured backstop's gate (`ANY_QUANTIFIER`) has no `?` in it
      // — so nothing ran. Measured on one 512-character title: 14 groups 144 ms, 16 groups 622 ms,
      // 18 groups 2 558 ms, and `(?:a|aa)?`×16 96 935 ms. `a?`×16 without the parentheses is
      // correctly refused; one pair of brackets was the whole bypass.
      //
      // The quantifier repeats the *whole* group, so it makes the group nullable (the whole thing
      // can be skipped) and hands the "how much does this group consume" question to its last
      // atom — which is exactly where a chain's split point lives.
      if (quant && out.length > mark) {
        if (quant.nullable) out[mark] = { ...out[mark], nullable: true };
        if (quant.variable) out[out.length - 1] = { ...out[out.length - 1], variable: true };
      }
      continue;
    }
    if (ch === '^' || ch === '$') {
      out.push(ZERO_WIDTH_ATOM);
      i += 1;
      continue;
    }
    if (ch === ')' || ch === '|' || ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      // Stray punctuation: a quantifier with nothing to repeat, or structure this walk already
      // consumed. It constrains nothing, so it neither joins nor separates a chain.
      i += 1;
      continue;
    }
    const ranges = ch === '.' ? ANY_RANGES : [[ch.charCodeAt(0), ch.charCodeAt(0)]];
    const quant = readQuantifier(body, i + 1);
    i = quant ? quant.end : i + 1;
    push(ranges, quant);
  }
}

/** Can the atoms between `i` and `j` be satisfied by the characters both of them consume? */
function atomsLinked(atoms, i, j) {
  const a = atoms[i].ranges;
  const b = atoms[j].ranges;
  if (!rangesOverlap(a, b)) return false;
  for (let k = i + 1; k < j; k += 1) {
    const gap = atoms[k];
    if (gap.zeroWidth || gap.nullable) continue;
    if (!rangesOverlap(gap.ranges, a) || !rangesOverlap(gap.ranges, b)) return false;
  }
  return true;
}

/** Is there a chain of `minLength` linked variable atoms in `atoms`? */
function hasChainOf(atoms, minLength) {
  const variable = [];
  for (let i = 0; i < atoms.length; i += 1) {
    if (atoms[i].variable) variable.push(i);
  }
  const longest = new Map();
  for (const i of variable) {
    let best = 1;
    for (const j of variable) {
      if (j >= i) break;
      if (!atomsLinked(atoms, j, i)) continue;
      best = Math.max(best, (longest.get(j) || 1) + 1);
    }
    if (best >= minLength) return true;
    longest.set(i, best);
  }
  return false;
}

/**
 * Shape 5: three or more variable-length atoms that can all be handed the same characters.
 *
 * Measured on 512-character titles (the parser's cap): `/(?:.+,){3}z/i` 2.3 s, `/.*x.*x.*xz/`
 * 14.5 s, `/(?:.+x){8}z/` never returned, and thirty `a?` in a row never returned — every one of
 * them compiling as a real regex, because each structural test above looks at a different
 * shape and none of them asks how many repeats can share one run. `a.*b.*c` (two), `(\d+\.){3}\d+`
 * and `\s*#?\s*\d+` are unaffected: their gaps require characters the runs cannot consume.
 *
 * A lookaround is judged in two places, and the split is what keeps both halves honest:
 *
 *  - the *consuming* path skips assertions entirely (`flattenAtoms`), so `a*(?=a)a*(?=a)a*(?=a)z`
 *    flattens to `a* a* a* z` and is refused as the three-repeat chain it is. A lookaround is
 *    zero-width: it says nothing about how many characters the `a*`s around it consume;
 *  - each assertion's own body is flattened on its own, so `(?=.*x.*y.*z)q` is refused for the
 *    three `.*` *inside* it, while `(?=.*x)(?=.*y).*z` is not: two separate assertions hold one
 *    `.*` each, and the consuming path has only one. They are evaluated independently by the
 *    engine, so they do not multiply — that distinction is what round 13 pinned as a regex.
 */
function hasCubicChain(body) {
  // One budget for the whole pattern, and an explicit work list instead of recursion.
  //
  // The recursion was the freeze. Each assertion body was pushed onto `lookarounds` and then
  // `hasCubicChain` was called on it, which flattened it again — and since `flattenAtoms` expands a
  // repeated group by its repetition count, a group nesting `{3}` deep around an assertion produced
  // 3^depth bodies at every level. `((((…(?=a){3}…)…){3}){3}a` at depth 16 (85 characters, inside
  // the 200-character cap) built 43 046 721 entries and took 13.9 s; depth 18 threw `RangeError:
  // Invalid array length` from a rule a user can type. Five call sites compile rules and none of
  // them catches, so the throw took the whole reader path down with it.
  //
  // The work list keeps the same order of questions — a pattern is still judged branch by branch
  // and assertion by assertion — it just cannot recurse. `CHAIN_WORK_BUDGET` is what bounds it.
  const budget = { count: 0, work: 0 };
  const pending = [body];
  while (pending.length > 0) {
    const current = pending.pop();
    const branches = splitTopLevelAlternation(current) || [current];
    for (const branch of branches) {
      const atoms = [];
      const lookarounds = [];
      flattenAtoms(branch, atoms, budget, lookarounds);
      if (hasChainOf(atoms, UNSAFE_CHAIN)) return true;
      // Each assertion body is its own chain — `(?=.*x.*y.*z)q` is refused for the three `.*`
      // inside it while `(?=.*x)(?=.*y).*z` is not — so they are queued, not merged.
      for (const inner of lookarounds) pending.push(inner);
    }
  }
  return false;
}

/**
 * Can a variable atom *inside* `inner` hand characters to the atom the body ends with?
 *
 * `endsWithVariableAtom` only sees a quantifier on the last atom, so `(?:.+,)` — which ends in
 * a required comma that its own `.+` can consume — looked pinned and skipped the split test
 * entirely: `/(?:.+,){3}z/i` cost 2.3 s on 512 commas. A required atom between the two that
 * cannot match the tail's character pins it again (`a+ba`, `(\d+\.){3}`).
 */
function handsOverToTail(inner) {
  const tail = lastAtomRanges(inner);
  if (!tail || tail.length === 0) return false;
  const atoms = [];
  flattenAtoms(inner, atoms, { count: 0, work: 0 });
  let handed = false;
  for (const atom of atoms) {
    if (atom.zeroWidth) continue;
    if (atom.variable && rangesOverlap(atom.ranges, tail)) handed = true;
    else if (handed && !atom.nullable && !rangesOverlap(atom.ranges, tail)) handed = false;
  }
  return handed;
}

/**
 * Can this quantifier consume an *unbounded* number of characters?
 *
 * `+`, `*` and `{n,}` can; `{n}`, `{m,n}` and a bare atom cannot. The distinction matters:
 * two overlapping `+`/`*` repeats cost ~1 s at the 911-character cap, while a bounded `{0,50}`
 * pair is handled by the product test and stays cheap.
 *
 * @param {string} body
 * @param {{atomStart: number, quantEnd: number}} site
 * @returns {boolean}
 */
function isUnboundedSite(body, site) {
  const quant = body.slice(site.quantEnd - 1, site.quantEnd);
  if (quant === '+' || quant === '*') return true;
  const open = body.lastIndexOf('{', site.quantEnd);
  if (open < site.atomStart) return false;
  // `{n,}` has no ceiling; `{n}` and `{n,m}` do.
  return /^\{\d+,\}/.test(body.slice(open, site.quantEnd));
}

/**
 * Can one run of characters be divided among consecutive variable-length repeats too many ways?
 *
 * This is the *product* test, and it is deliberately a separate pass from the run test above.
 *
 * The run test asks "can these repeats all split one run of one character", which is a question
 * about atoms and their edges; a quantified group's edges say almost nothing about its cost, and
 * folding groups into that chain wrongly refused `(\w+\s+){2}` and `\s*#?\s*\d+`.
 *
 * The product test asks "how many ways can the input be divided among consecutive repeats",
 * which is a question about *counts* — and there a quantified group counts like anything else.
 * Dropping groups from it is what let `/(a*)\w{0,50}(?:a|b){2}[ab][a-z]{3,}z/` run for 53 s on a
 * 911-character title while every individual repeat looked small.
 *
 * `UNSAFE_FLAT_PRODUCT` documents the ladder the threshold comes from.
 *
 * @param {string} body
 * @param {Array<{kind: string, atomStart: number, quantEnd: number}>} sites
 * @returns {boolean}
 */
function hasUnsafeSplitProduct(body, sites) {
  if (sites.length === 0) return false;
  let product = maxRepeatOf(body, sites[0]);
  for (let i = 1; i < sites.length; i += 1) {
    // A required character between two repeats breaks the chain: the run cannot flow across it,
    // so the products do not multiply.
    if (gapRequiresChar(body.slice(sites[i - 1].quantEnd, sites[i].atomStart))) {
      product = maxRepeatOf(body, sites[i]);
      continue;
    }
    product *= maxRepeatOf(body, sites[i]);
    if (product >= UNSAFE_FLAT_PRODUCT) return true;
  }
  return false;
}

/**
 * The largest number of times this site's quantifier may repeat (1 when it is fixed).
 *
 * `+`/`*`/`{n,}` are unbounded, and an unbounded repeat is already handled by the run count, so
 * they report 1 here to keep the product meaningful.
 *
 * @param {string} body
 * @param {{quantEnd: number}} site
 * @returns {number}
 */
function maxRepeatOf(body, site) {
  const tail = body.slice(Math.max(0, site.quantEnd - 12), site.quantEnd);
  const brace = /\{(\d+),?(\d*)\}$/.exec(tail);
  if (brace) {
    // `{n,}` has no ceiling, so its count is unbounded — reporting `n` (its minimum) made
    // `[a-z]{3,}` look like a three-way split and let `/(a)+(a*)?z/` through at 3.7 s.
    if (brace[2] === '') return 1;
    const max = Number(brace[2]);
    return Number.isFinite(max) && max > 0 ? max : 1;
  }
  // An unbounded `+`/`*` contributes 1, not Infinity.
  //
  // The product test is about *bounded* repeats: an unbounded repeat is already the run test's
  // job (three overlapping ones are refused there, and one or two are cheap). Reporting Infinity
  // here made `\s*#?\s*\d+` — the shipped digest rule — trip the product on its second term, and
  // `(\w+\s+){2}` on its first.
  return 1;
}

/**
 * Can this quantifier match nothing at all?
 * `*`, `{0,}`, `{0,3}` and `?`-style zero counts can; `+` and `{n,}` with n > 0 cannot.
 * @param {string} body
 * @param {{atomStart: number, quantEnd: number}} site
 */
function isNullableSite(body, site) {
  const quant = body.slice(site.quantEnd - 1, site.quantEnd);
  if (quant === '*') return true;
  const open = body.lastIndexOf('{', site.quantEnd);
  if (open >= site.atomStart) {
    const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(body.slice(open, site.quantEnd));
    if (brace) return Number(brace[1]) === 0;
  }
  return false;
}

/**
 * Does this gap between two quantifiers force the input to contain at least one character?
 *
 * Walks atoms rather than characters: `[0-9]?`, `\d*` and `(?:x)?` are *nullable*, so they
 * impose no constraint on where the neighbouring repeats can split a run — but the previous
 * implementation stripped the `?` as "structure" and then counted the atom's own text as
 * required, which is why four `[a-z]+` separated by `[0-9]?` looked safe.
 *
 * `\b` counts as required (it is a real boundary and ordinary patterns rely on it); `\B` is
 * zero-width and was already handled by the caller's strip.
 *
 * @param {string} gap
 * @returns {boolean}
 */
function gapRequiresChar(gap) {
  let i = 0;
  while (i < gap.length) {
    const ch = gap[i];
    // A class is a single atom and must be read as one: treating its `[` as structure (the
    // first version of this walk did) left its members to be scanned as literals, so `[0-9]?`
    // read as "0 is required" and the nullable separator counted as a real one again.
    if (ch === '[') {
      let j = i + 1;
      if (gap[j] === '^') j += 1;
      if (gap[j] === ']') j += 1;
      while (j < gap.length && gap[j] !== ']') j += gap[j] === '\\' ? 2 : 1;
      if (j >= gap.length) return true;
      const rest = gap.slice(j + 1);
      if (rest.startsWith('?') || rest.startsWith('*')) {
        i = j + 2;
        continue;
      }
      const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
      if (brace && Number(brace[1]) === 0) {
        i = j + 1 + brace[0].length;
        continue;
      }
      return true;
    }
    // Group punctuation, quantifier modifiers, alternation, anchors and whitespace never
    // require a character of their own.
    if ('(){}}?:|^$*+'.includes(ch)) {
      i += 1;
      continue;
    }
    let atomEnd = i + 1;
    if (ch === '\\') {
      const code = gap[i + 1] || '';
      atomEnd = i + 2;
      // `\B` is a zero-width non-boundary: it constrains nothing.
      if (code === 'B') {
        i = atomEnd;
        continue;
      }
      // `\b` is a real boundary; every other escape is one consuming atom.
      if (code === 'b') return true;
    } else if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // What follows the atom decides whether it is nullable.
    const rest = gap.slice(atomEnd);
    if (rest.startsWith('?') || rest.startsWith('*')) {
      i = atomEnd + 1;
      continue;
    }
    const brace = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
    if (brace) {
      const min = Number(brace[1]);
      i = atomEnd + brace[0].length;
      if (min === 0) continue;
      return true;
    }
    return true;
  }
  return false;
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
 * `settings.builtinRuleState` holds per-rule overrides (`{ builtinAd: false }`); the pack
 * itself is always active.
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
    //
    // The bracket family used to be spelled `\[ads?|adv|advert(?:isement)?|paid|promoted|promo|sponsored\]`
    // — a group that was never opened, so five bare words (`adv`, `advertisement`, `paid`,
    // `promoted`, `promo`) sat at the top level of a *hide* rule that is on by default. A fresh
    // install silently hid "Advanced TypeScript patterns", "Unpaid internships and the law",
    // "Promote your open-source project" and every other headline containing one of them.
    // `advert\w*` keeps the family ("advert", "advertisement", "advertising") inside the
    // brackets without pushing the whole pattern past the 200-character rule cap — a built-in
    // longer than that is silently truncated the moment a user saves it unchanged.
    pattern: '/【广告】|\\[广告\\]|（广告）|\\(广告\\)|赞助内容|软文推广|商业推广'
      + '|\\[(?:ads?|adv|advert\\w*|paid|promoted|promo|sponsored)\\]'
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
    // `newsletter\s*#?\s*\d+` used to sit in this alternation, and two adjacent `\s*` that can
    // consume the same characters are a quadratic split: on a 911-space title the rule took 1.1 s
    // (measured). The `#` is what a newsletter issue number always has, so requiring it makes the
    // separator deterministic — `\s*#\s*\d+` — and the rule is unchanged for every real title
    // ("newsletter #12", "newsletter#12", "newsletter # 12").
    pattern: '/每周回顾|本周回顾|一周回顾|每周简报|周报精选|weekly (?:roundup|digest|recap)'
      + '|week in review|monthly (?:roundup|recap|digest)|newsletter\\s*#\\s*\\d+|\\bissue\\s*#\\d+/i',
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

let lowerFieldCache = new WeakMap();

/**
 * Drop the per-article derived text (lower-cased title/author, the folded haystack).
 *
 * The cache is a WeakMap keyed on the article object, so an entry lives as long as that object —
 * and the reader keeps the whole library in memory until the next full reload. The haystack is
 * built lazily on the first search keystroke and costs about 830 B per row at 20 000 rows: a
 * search added **18–30 MB** and kept it for the rest of the session (indefinitely with
 * `refreshInterval: 0`, where nothing ever reloads). Releasing it when the query goes back to
 * empty returns that memory; the next search pays the same 30 ms to rebuild.
 *
 * The hidden-verdict cache is deliberately left alone: it only holds rule conclusions and at most
 * four rule-set references, and clearing it costs a full cold re-scan for nothing.
 */
export function releaseDerivedText() {
  lowerFieldCache = new WeakMap();
}
// Hidden verdict per article for one compiled rule set. `compileFilterRules()` returns a
// fresh object per state reload, so the identity check invalidates automatically while
// still letting the sidebar, the article list and incremental count updates share one
// evaluation per article instead of three.
const hiddenCache = new WeakMap();
/** Rule-sets whose verdict is remembered per article: the main set plus the panel's probes. */
const HIDDEN_CACHE_PER_ARTICLE = 4;
/**
 * The replacement pass. Global, so it folds every whitespace run in one go.
 *
 * There used to be a non-global detector in front of this (`/\s\s|[\t\n\r\f\v]/`) so the rewrite
 * could be skipped when it would be a no-op. It never was one: the haystack is
 * `title\nexcerpt\nauthor`, so it always contains two separators and the detector always said
 * "fold". The guard cost a full scan of the largest string the engine holds and bought nothing.
 * (It would also have been wrong if it ever had returned false: a lone U+00A0 or U+3000 is not in
 * `[\t\n\r\f\v]` and would have survived unfolded.)
 */
const WHITESPACE_FOLD_RE = /\s+/g;

function getCachedFields(article) {
  let cached = lowerFieldCache.get(article);
  if (!cached) {
    const title = article.title || '';
    const author = article.author || '';
    cached = {
      rawTitle: title,
      rawAuthor: author,
      // Reference only, never copied.
      excerpt: article.excerpt || '',
      // Title+excerpt+author is by far the largest string we could hold per article. The
      // built-in pack (and most user rules) only look at the title, so this haystack is
      // materialised on demand instead of for every stored row up front.
      //
      // `rawAll` keeps the text exactly as stored (a regex rule relies on real newlines for
      // `^`/`$` with the `m` flag). `foldedAll` folds every whitespace run to one space, which
      // is what the list *renders*: a title wrapped across lines shows as one line, so a user
      // typing what they see has to find it. Substring search uses `foldedAll`.
      //
      // There used to be a third copy, `all` = rawAll.toLowerCase(). Nothing ever read it —
      // `foldedAll` covers both the substring search and the regex fallback — so it was a
      // second full lowercase pass over every article's haystack on the first search
      // keystroke. Dropping it together with the guarded fold below cuts that pass from
      // 32.9 ms to 24.9 ms at 20 000 articles (24%).
      rawAll: '',
      foldedAll: '',
      combined: false,
      // Field-scoped substring search needs the same fold as `foldedAll`, but only for the one
      // field the rule actually names — so the two are built independently and on demand.
      //
      // `title` / `author` used to be stored here as plain lower-cased copies and nothing ever
      // read them: `matchesRule` reaches for `rawTitle`/`rawAuthor` for regex rules and for the
      // folded pair for keywords, and the only mention of `fields.title` in the repository was a
      // comment. They were still built for every article — two `toLowerCase()` calls per stored row
      // for no reader at all. Measured here at 20 000 articles, a `field: 'title'` scan went from
      // 33.9 ms to 8.7 ms (best of three, cold cache) and stopped retaining a lower-cased copy of
      // every title and every author.
      //
      // `null`, not `''`: an empty title folds to `''`, which is falsy, so a `''` sentinel would
      // re-fold the empty field on every rule that asked for it.
      foldedTitle: null,
      foldedAuthor: null,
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
    // Unconditional: see `WHITESPACE_FOLD_RE` for why the "is there anything to fold?" detector
    // was removed rather than fixed.
    fields.foldedAll = rawAll.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();
    fields.combined = true;
  }
  return fields;
}

/**
 * Lower-cased, whitespace-folded `title` or `author`, for field-scoped substring rules.
 *
 * The `all` scope and the search box already compare against `foldedAll`; without this the
 * narrower scopes compared against the unfolded field, so a keyword that matched under "all"
 * matched nothing under "仅标题" whenever the feed wrapped its title across lines.
 *
 * One field per call, because one field is all a rule can ask for. Both used to be folded
 * unconditionally the first time *either* was wanted, so a rule set made entirely of `field:
 * 'title'` rules still paid for `author.toLowerCase()` on every article — and vice versa. The
 * repository already states the rule this was breaking ("Built on demand for the same reason as
 * `foldedAll`: most rules and most articles never need them"). `fieldsFolded` / `foldedTitle` /
 * `foldedAuthor` were a single flag and a pair of strings, so "one of them was wanted" could not
 * be recorded separately from "both were".
 *
 * @param {object} fields entry from `getCachedFields`
 * @param {'title'|'author'} which
 * @returns {string}
 */
function foldedField(fields, which) {
  if (which === 'title') {
    if (fields.foldedTitle === null) {
      fields.foldedTitle = fields.rawTitle.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();
    }
    return fields.foldedTitle;
  }
  if (fields.foldedAuthor === null) {
    fields.foldedAuthor = fields.rawAuthor.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();
  }
  return fields.foldedAuthor;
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
  return `rule_${fnv1a(`${pattern}\u0001${field}\u0001${action}\u0001${feedId}`)}`;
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
    // `ruleText`, not `String(r.pattern || '')`: a finite number is legitimate text (the compiler
    // documents `pattern: 0` as the keyword "0"), but `0 || ''` is `''`, so sanitising dropped
    // that rule entirely while compiling the raw object kept it. Sanitising is what reaches the
    // store, so the dropped rule is what the user actually got.
    const pattern = ruleText(r.pattern).trim().slice(0, MAX_PATTERN_LEN);
    if (!pattern) continue;

    const field = VALID_FILTER_FIELDS.has(r.field) ? r.field : 'all';
    const action = VALID_FILTER_ACTIONS.has(r.action) ? r.action : 'hide';
    // Same reason: `feedId: 0` is the feed whose id is the string "0". Coercing it to '' widened a
    // per-feed rule into one that hides matching articles on *every* feed — a rule the user never
    // wrote, applied to a library they did not ask about.
    const feedId = ruleText(r.feedId).trim();

    let id = ruleText(r.id).trim();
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
 *
 * There is no master switch any more: the pack is always active, and the per-rule switches in
 * `settings.builtinRuleState` are the only way to turn individual rules off. A global on/off was
 * a second, redundant layer over the same decision — turning the pack off hid five rows whose
 * own switches then did nothing, and the panel had to explain why.
 */
export function getBuiltinFilterRules(settings) {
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
      enabled: typeof switches[rule.id] === 'boolean' ? switches[rule.id] : rule.defaultEnabled,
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

  for (const rule of getBuiltinFilterRules(settings)) {
    const entry = { count: 0, samples: [] };
    counts.set(rule.id, entry);

    // Uncached on purpose: one throwaway set per built-in rule would otherwise push the reader's
    // own set (and every verdict cached against it) out of the shared LRU.
    const compiled = compileFilterRules([{ ...rule, enabled: true }], null, { cache: false });
    const actionRules = compiled.byAction[rule.action] || [];
    for (const article of list) {
      if (!article) continue;
      // `applyIngestionRules` is the wrong question here: it only mutates an article that is
      // not already read/starred, so an already-read match counted 0 — 3 matching digest
      // titles with 2 of them read showed "已命中 1 篇". Counting asks "does this rule apply to
      // this stored article", i.e. the pure predicate. A kept (filter-exempt) article is never
      // hidden, so it must not be counted either.
      //
      // Deliberately *not* `isArticleHidden()`: that memoises a verdict per (article, rule-set),
      // and these throwaway one-rule sets have a fresh identity on every call, so probing the
      // panel filled every article's small LRU with verdicts nobody would ever ask for again —
      // evicting the reader's own set and forcing a full re-scan of the library on the next
      // render. `ruleMatchesArticle` is the same test without the cache.
      const hit = (rule.action === 'hide' && article.filterExempt)
        ? false
        : actionRules.some((actionRule) => ruleMatchesArticle(article, actionRule));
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
const KEY_RULE_SEP = '\u0002';

/**
 * Text value of one rule field.
 *
 * The cache key and the compiler used to normalise differently — `r.feedId ?? ''` in the key,
 * `r.feedId || ''` in the compiled object — so `feedId: 0` and `feedId: '0'` produced the *same*
 * key while compiling to a global rule (`0 || ''`) and a scoped one: whichever caller ran first
 * decided what the other got, and a per-feed rule started applying to every feed. A finite
 * number is legitimate text (`pattern: 0` means the keyword "0"); anything else is not.
 */
function ruleText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** The canonical form of one rule: both the cache key and the compiled object use it. */
function normalizeRule(raw) {
  return {
    id: ruleText(raw.id),
    pattern: ruleText(raw.pattern),
    field: VALID_FILTER_FIELDS.has(raw.field) ? raw.field : 'all',
    feedId: ruleText(raw.feedId),
    action: VALID_FILTER_ACTIONS.has(raw.action) ? raw.action : 'hide',
    nameKey: ruleText(raw.nameKey),
    builtin: Boolean(raw.builtin),
    enabled: raw.enabled !== false,
  };
}

/**
 * Content fingerprint of a resolved rule list; everything that reaches the compiled object.
 *
 * `JSON.stringify` of the normalised rules instead of hand-joined fields: no separator can occur
 * inside a value, and the key is derived from the very same values the compiler uses, so the two
 * cannot drift apart again.
 */
function compileKey(source) {
  if (!Array.isArray(source) || source.length === 0) return '';
  return source
    .map((raw) => (raw && typeof raw === 'object' ? JSON.stringify(normalizeRule(raw)) : '-'))
    .join(KEY_RULE_SEP);
}

/**
 * Parse a pattern string into a matcher descriptor.
 *
 *  - `/body/flags` -> `{ type: 'regex', re }`
 *  - anything else -> `{ type: 'substring', needle }`: a plain, case-insensitive keyword
 *  - `/body/flags` that cannot run as written -> a literal search carrying `problem`
 *    ('unsafe' | 'syntax'), or `{ type: 'invalid', problem: 'flags' }` when a flag cannot be
 *    honoured at all.
 *
 * The reason is the fix for the silent version: the fallback needle used to be the whole
 * `/…/flags` text, which never occurs in a title, so a rule that had been downgraded looked
 * exactly like a rule with no hits ("0 命中", nothing explained).
 */
function compilePattern(pattern) {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return null;

  // A keyword is compared against a *whitespace-folded* haystack (`foldedAll`, `foldedTitle`,
  // `foldedAuthor`), so the needle has to be folded the same way or the rule silently never
  // matches. It was only lower-cased, which made the rule and the search box disagree about the
  // identical string: typing `foo  bar` in the search box found a title rendered as `foo  bar`
  // (the query is folded in `view.js`), while a hide rule with the same text matched nothing —
  // and the panel reported no problem, because nothing was wrong with the syntax. Folding both
  // sides also makes the rule agree with what the user *sees*: a title wrapped across lines
  // renders single-spaced, so the single-spaced keyword must match it.
  //
  // Regex bodies deliberately keep the raw text (real `\n` for `^`/`$` with `m`), so only the
  // literal needle is folded.
  const literalNeedle = trimmed.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();

  if (trimmed.length >= 2 && trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const rawFlags = trimmed.slice(lastSlash + 1);
      // Everything after the closing slash has to *look* like flags. A path such as
      // `/r/programming` used to be read as "pattern r, flags rogramming" — the unknown flags
      // were dropped and the rule became `/r/i`, hiding every title with an "r" in it. Such a
      // pattern is a plain keyword, not a broken regex, so it falls through to the bottom.
      if (VALID_REGEX_FLAGS.test(rawFlags)) {
        // `v` and `y` cannot be honoured, and dropping them does not preserve the rule: dropping
        // `v` reinterprets character classes (`/[a&&b]/v` starts matching "a" and "&"), dropping
        // `y` turns "anchored at lastIndex" into "anywhere in the title". Refusing the rule is
        // honest; applying a different rule than the one the user wrote is not.
        if (/[vy]/.test(rawFlags)) return { type: 'invalid', problem: 'flags' };
        // `//` and `//i` are regex literals with nothing in them. They used to fall through to
        // the keyword branch below as the two-character needle `//i`, so the rule was dead and
        // no problem was reported — the one shape a user is most likely to mistype.
        if (!body) return { type: 'substring', needle: literalNeedle, problem: 'syntax' };
        // `g` and `d` do not change what a single `test()` returns (`d` only adds
        // `match.indices`; `g` only carries `lastIndex`, which is dropped so it cannot leak from
        // one article to the next). `i`/`m`/`s`/`u` change matching and are kept — and `i` is
        // *not* added when the user did not ask for it, so `/ABC/` stays case-sensitive.
        //
        // Computed before the guard runs because the guard needs it: the measured backstop has to
        // compile the pattern with the flags the reader will use, or it measures a different regex
        // (`\p{…}` without `u` is literal text, not a property escape).
        const flags = rawFlags.replace(/[^imsu]/g, '');
        if (hasUnsafeQuantifiers(body, flags)) {
          return { type: 'substring', needle: literalNeedle, problem: 'unsafe' };
        }
        try {
          return { type: 'regex', re: new RegExp(body, flags) };
        } catch (_) {
          // Not a regex this engine accepts: search for the text literally, but record why.
          return { type: 'substring', needle: literalNeedle, problem: 'syntax' };
        }
      }
    }
  }

  return { type: 'substring', needle: literalNeedle };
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
export function compileFilterRules(rules, settings = null, { cache = true } = {}) {
  const source = settings ? resolveFilterRules(rules, settings) : rules;
  const key = compileKey(source);
  const cached = cache ? compileCache.get(key) : null;
  if (cached) {
    // Re-insert to keep the most recently requested set at the back of the queue.
    compileCache.delete(key);
    compileCache.set(key, cached);
    return cached;
  }

  const compiled = [];
  // Rules whose pattern cannot run as written. They are reported instead of vanishing: a rule
  // that silently matches nothing is indistinguishable from a rule with no hits.
  // `applied: 'literal'` means the pattern is still searched as plain text (the documented
  // fallback for an unsafe or unparsable regex); `applied: 'none'` means the rule does nothing.
  const problems = [];
  if (Array.isArray(source)) {
    for (const raw of source) {
      if (!raw || typeof raw !== 'object') continue;
      const rule = normalizeRule(raw);
      if (!rule.enabled) continue;
      const matcher = compilePattern(rule.pattern);
      if (!matcher) continue;
      if (matcher.type === 'invalid') {
        problems.push({ ...rule, reason: matcher.problem, applied: 'none' });
        continue;
      }
      if (matcher.problem) problems.push({ ...rule, reason: matcher.problem, applied: 'literal' });
      compiled.push({
        id: rule.id,
        field: rule.field,
        feedId: rule.feedId,
        action: rule.action,
        // Kept for display: the hidden-article view has to name the rule that hid a post.
        pattern: rule.pattern,
        nameKey: rule.nameKey,
        builtin: rule.builtin,
        // The UI-facing reason stays on `problems`; the matcher keeps the shape matchers use.
        matcher: matcher.type === 'regex' ? matcher : { type: 'substring', needle: matcher.needle },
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
    problems,
    hasHide: byAction.hide.length > 0,
    hasHighlight: byAction.highlight.length > 0,
    hasIngestionRules: byAction.markRead.length > 0 || byAction.star.length > 0,
  };

  if (cache) {
    if (compileCache.size >= COMPILE_CACHE_LIMIT) {
      compileCache.delete(compileCache.keys().next().value);
    }
    compileCache.set(key, result);
  }
  return result;
}

function matchesRule(rule, article) {
  if (rule.feedId && article.feedId !== rule.feedId) return false;
  const fields = getCachedFields(article);
  const { matcher } = rule;

  if (matcher.type === 'substring') {
    // Every substring scope is searched folded, so a keyword rule also matches a title that wraps
    // across lines (which the list shows as one line). The narrower scopes used to compare the
    // unfolded field, so `that wraps` matched under "all" and not under "仅标题" for the same
    // article. A *regex* rule still sees the raw text, so `^…$` with the `m` flag keeps working
    // on real line boundaries.
    // One field per call: a rule names exactly one, so the other is never folded.
    const target = rule.field === 'title'
      ? foldedField(fields, 'title')
      : rule.field === 'author'
        ? foldedField(fields, 'author')
        : combinedFields(fields).foldedAll;
    return target.includes(matcher.needle);
  }

  const rawTarget = rule.field === 'title'
    ? fields.rawTitle
    : rule.field === 'author'
      ? fields.rawAuthor
      : combinedFields(fields).rawAll;
  // No silent truncation. Slicing the haystack at 1200 characters changed what the pattern
  // meant: `/广告$/` matched a title that does not end there, and missed one that does (and the
  // same for `\b`). The parser's own caps keep a real haystack at 911 characters at most, and
  // the safety guard is what keeps catastrophic patterns out, so the whole text is tested.
  return matcher.re.test(rawTarget);
}

/**
 * Pure "does this rule match this article" test, for callers that only need the verdict.
 *
 * `applyIngestionRules` answers a different question — it mutates an article that is not already
 * read/starred — so counting hits through it undercounted every already-read article.
 */
export function ruleMatchesArticle(article, compiledRule) {
  if (!article || !compiledRule || !compiledRule.matcher) return false;
  return matchesRule(compiledRule, article);
}

export function isArticleHidden(article, compiledRules) {
  // "Keep this one" wins over every rule, including the built-in pack.
  if (article && article.filterExempt) return false;
  if (!compiledRules || !compiledRules.hasHide) return false;
  // Keyed by rule-set identity, with room for more than one set.
  //
  // The rule panel compiles one set per built-in rule to count its hits, and those went through
  // the same 8-entry LRU the reader's main set lives in. Once the main set was evicted, the next
  // compile produced a *new* object identity, so every cached verdict missed at once — a full
  // re-scan of the whole library on the next render. A small per-article map keeps the main set
  // warm through a panel refresh, and an alternating pair cannot thrash a single slot.
  let cached = hiddenCache.get(article);
  if (!cached) {
    cached = new Map();
    hiddenCache.set(article, cached);
  }
  if (cached.has(compiledRules)) return cached.get(compiledRules);
  let hidden = false;
  for (const rule of compiledRules.byAction.hide) {
    if (matchesRule(rule, article)) {
      hidden = true;
      break;
    }
  }
  // Bounded: the oldest entry goes once a third rule-set has been seen for this article.
  if (cached.size >= HIDDEN_CACHE_PER_ARTICLE) {
    cached.delete(cached.keys().next().value);
  }
  cached.set(compiledRules, hidden);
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
 *
 * `hidden` is a *getter*, not a value. All four callers (the three ingestion passes in
 * `background.js` and the rule re-apply path) read only `readChanged`/`starredChanged`, so
 * computing the hide verdict eagerly ran every hide rule against every article on every
 * ingestion pass — 5.2 ms per 20 000-article library measured, in the worker — and then
 * memoised those verdicts in a per-article cache nobody would consult again, evicting the
 * reader's own. A caller that does want the verdict still gets it, once, on demand.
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
    get hidden() {
      return isArticleHidden(article, compiledRules);
    },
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
