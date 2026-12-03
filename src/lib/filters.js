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
const UNSAFE_FLAT_RUN = 3;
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
// A bounded brace with its repetition count, for the group-repetition rule above.
const BOUNDED_BRACE = /^\{(\d+)(?:,(\d*))?\}/;
// Any quantifier at all — used to decide whether a group's body can split a run.
const ANY_QUANTIFIER = /[+*]|\{\d+(?:,\d*)?\}/;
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
 * Is this pattern body one of the shapes that backtrack catastrophically?
 * The reasoning, the measurements and the threshold live above `UNSAFE_FLAT_RUN`.
 */
function hasUnsafeQuantifiers(body) {
  const sites = collectUnboundedQuantifiers(body);

  for (const site of sites) {
    if (site.kind !== 'group' || !site.groupBody) continue;
    // Shapes 1 and 2: a group repeated without bound that itself contains a repeat or a choice.
    // `|` is searched for anywhere inside the group, so `([a|b])+` — safe, because the bar is a
    // class member — is rejected too. That is deliberate: this is the same conservative answer
    // the previous guard gave, and the cost of being wrong here is one literal search against a
    // frozen page. Inside a class the scan cannot tell the two apart without parsing further.
    if (site.groupBody.includes('|')) return true;
    // *Any* quantifier inside, not only an unbounded one: `(a{1,3})+` has no `+`/`*`/`{n,}` in
    // its body, yet the bounded inner repeat can still split a run, and it cost 926 ms on a
    // 30-character title.
    if (ANY_QUANTIFIER.test(site.groupBody)) return true;
  }

  // Shape 4: several variable-length repeats that can split one run between them, even when every
  // single repeat is small. `collectUnboundedQuantifiers` only records `+`, `*` and `{n,}`, so
  // bounded repeats were invisible to it — `/(a+){10}b/` compiled and ran at 868 ms for 30
  // characters, and chained small repeats multiply (see `SPLIT_REPEAT_BUDGET`).
  if (hasSplittableRepeat(body)) return true;

  return hasUnsafeFlatRun(body, sites);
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
      // An alternation body is left to shape 1 (unbounded) — a bounded `(a|b){3}` is cheap.
      if (body.slice(start + 1, i - 1).includes('|')) continue;
      if (!endsWithVariableAtom(body.slice(start + 1, i - 1))) continue;
      // A repeat can only hand a run to the next repetition if its first and last atoms can
      // match the *same* character — that shared character is the split point. `(a+){2}` shares
      // `a` and costs 600 ms on a 512-character title; `(\w+\s+){2}` (word then space) and
      // `(a+b){2}` (a then b) share nothing and measure 0.1 ms / 1.2 ms. `(a+a+){2}z`, which
      // shares `a` internally, is the 115 s case, so the test is on the body's own edges.
      if (!canSplitRun(body.slice(start + 1, i - 1))) continue;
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

/** Character ranges for one escape sequence (`\d`, `\w`, `\s`, `\.`), or null if unknown. */
function escapeRanges(code) {
  if (code === 'd') return DIGIT_RANGES;
  if (code === 'D') return ANY_RANGES;
  if (code === 'w') return WORD_RANGES;
  if (code === 'W') return ANY_RANGES;
  if (code === 's') return SPACE_RANGES;
  if (code === 'S') return ANY_RANGES;
  if (code === 'b' || code === 'B') return [];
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
  // A negated class overlaps almost anything; treating it as "everything" is the safe answer.
  return negated ? ANY_RANGES : ranges;
}

/**
 * The character ranges the first atom of `body` can match.
 * @returns {Array<[number, number]>|null} null when it cannot be determined
 */
function firstAtomRanges(body) {
  let i = 0;
  while (i < body.length && (body[i] === '^' || body[i] === '(' || body[i] === '?')) i += 1;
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
  for (const [alo, ahi] of a) {
    for (const [blo, bhi] of b) {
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
  // The gap is measured with `requiredCharsBetween`, not by its raw length. Group syntax is
  // *not* text: `(?:)` and `(?i)` are zero-width, so `a+(?:)a+(?:)a+b` has no required character
  // between the three quantifiers — but a raw length count read `(?:)` as three of them and let
  // the pattern compile as a regex. Measured on a 200-character title that pattern took 586 ms,
  // and the four-group spelling took 23 s: the guard's own worst case, reachable from one stored
  // rule, which is exactly what this function exists to prevent.
  const singles = sites.filter((site) => site.kind === 'single');
  // A quantifier that can match nothing (`\s*`, `#?`, `x{0,2}`) is not a split point of its
  // own: it belongs to the gap between the repeats that really consume. Leaving it in the chain
  // made the run reset at every one of them — `a+\s*a+\s*a+b` has three unbounded `a+` repeats
  // with only whitespace between them (the documented 586 ms shape) and it came back as a
  // regex, because `a` and `\s` do not overlap.
  const chain = singles.filter((site) => !isNullableSite(body, site));
  let run = 1;
  for (let i = 1; i < chain.length; i += 1) {
    const gap = body.slice(chain[i - 1].quantEnd, chain[i].atomStart);
    if (gapRequiresChar(gap)) {
      run = 1;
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
    const prev = firstAtomRanges(body.slice(chain[i - 1].atomStart, chain[i - 1].quantEnd));
    const next = firstAtomRanges(body.slice(chain[i].atomStart, chain[i].quantEnd));
    run = rangesOverlap(prev, next) ? run + 1 : 1;
    if (run >= UNSAFE_FLAT_RUN) return true;
  }

  return false;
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

// Group syntax that consumes nothing: `(?:)`, `()` and the `(?i:` prefix of an inline-flag
// group. Stripped before anything else, so a parenthesised group cannot look like required text.
const ZERO_WIDTH_GROUP = /\(\?[^()]*[):]|\(\)/g;
// Every character that is regex structure rather than text: group and class punctuation,
// quantifiers, the lazy modifier, alternation, anchors, escapes' backslash, and whitespace.
// Whatever survives is a literal the pattern requires the input to contain.
const STRUCTURAL_CHAR = /[()[\]{}?:|^$*+\\\s]/g;

/**
 * How many characters the gap between two quantifiers *requires* the input to contain.
 *
 * Only consuming literals count. `(?:)` and `(?i:` are group syntax (zero width), `?` is a
 * modifier, and whitespace / `|` / `^` / `$` never force a character to be matched. Escape
 * sequences (`\d`, `\.`) and character classes (`[ab]`) are one required character each, which
 * is why only the punctuation is stripped and their contents are kept.
 *
 * Measuring raw length instead let `a+(?:)a+(?:)a+b` compile as a regex — `(?:)` contributed
 * three "required" characters — and that pattern takes 586 ms on a 200-character title.
 */
function requiredCharsBetween(gap) {
  return gap
    .replace(ZERO_WIDTH_GROUP, '')
    // `\b` and `\B` are zero-width assertions. `\b` genuinely requires a word boundary, which is
    // why ordinary patterns use it — but `\B` requires a *non*-boundary between word characters,
    // which constrains nothing at all. Leaving its `B` in place made it count as one required
    // character, so `/\w+\B\w+\B\w+\Bz/` looked like a safe flat pattern and compiled: 3.8 s on a
    // 512-character title. (The built-in pack's `\b`-separated rules still pass — measured safe,
    // and `\b` is a *real* separator, so only `\B` is stripped here.)
    .replace(/\\B/g, '')
    .replace(STRUCTURAL_CHAR, '').length;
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
      title: title.toLowerCase(),
      author: author.toLowerCase(),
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
      // Field-scoped substring search needs the same fold as `foldedAll`.
      //
      // A rule limited to 仅标题 compared `fields.title` — lower-cased but *not* folded — against
      // the needle. A feed title wrapped across lines (`A title that\nwraps`) is rendered as one
      // line, so `that wraps` hid nothing while the very same keyword with scope "all", and the
      // search box, found it. Built on demand for the same reason as `foldedAll`: most rules and
      // most articles never need them.
      foldedTitle: '',
      foldedAuthor: '',
      fieldsFolded: false,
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
 * Lower-cased, whitespace-folded `title` and `author`, for field-scoped substring rules.
 *
 * The `all` scope and the search box already compare against `foldedAll`; without this the
 * narrower scopes compared against the unfolded field, so a keyword that matched under "all"
 * matched nothing under "仅标题" whenever the feed wrapped its title across lines.
 */
function foldedFieldText(fields) {
  if (!fields.fieldsFolded) {
    fields.foldedTitle = fields.rawTitle.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();
    fields.foldedAuthor = fields.rawAuthor.replace(WHITESPACE_FOLD_RE, ' ').toLowerCase();
    fields.fieldsFolded = true;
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

  if (trimmed.length >= 2 && trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = trimmed.slice(1, lastSlash);
      const rawFlags = trimmed.slice(lastSlash + 1);
      // Everything after the closing slash has to *look* like flags. A path such as
      // `/r/programming` used to be read as "pattern r, flags rogramming" — the unknown flags
      // were dropped and the rule became `/r/i`, hiding every title with an "r" in it. Such a
      // pattern is a plain keyword, not a broken regex, so it falls through to the bottom.
      if (body && VALID_REGEX_FLAGS.test(rawFlags)) {
        // `v` and `y` cannot be honoured, and dropping them does not preserve the rule: dropping
        // `v` reinterprets character classes (`/[a&&b]/v` starts matching "a" and "&"), dropping
        // `y` turns "anchored at lastIndex" into "anywhere in the title". Refusing the rule is
        // honest; applying a different rule than the one the user wrote is not.
        if (/[vy]/.test(rawFlags)) return { type: 'invalid', problem: 'flags' };
        if (hasUnsafeQuantifiers(body)) {
          return { type: 'substring', needle: trimmed.toLowerCase(), problem: 'unsafe' };
        }
        // `g` and `d` do not change what a single `test()` returns (`d` only adds
        // `match.indices`; `g` only carries `lastIndex`, which is dropped so it cannot leak from
        // one article to the next). `i`/`m`/`s`/`u` change matching and are kept — and `i` is
        // *not* added when the user did not ask for it, so `/ABC/` stays case-sensitive.
        const flags = rawFlags.replace(/[^imsu]/g, '');
        try {
          return { type: 'regex', re: new RegExp(body, flags) };
        } catch (_) {
          // Not a regex this engine accepts: search for the text literally, but record why.
          return { type: 'substring', needle: trimmed.toLowerCase(), problem: 'syntax' };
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
    const target = rule.field === 'title'
      ? foldedFieldText(fields).foldedTitle
      : rule.field === 'author'
        ? foldedFieldText(fields).foldedAuthor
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
