/**
 * Refresh scheduling: decide which subscriptions are due this round and which are
 * cooling down after repeated failures.
 *
 * Kept pure so the back-off rules can be unit tested without a browser (the rest of the
 * refresh pipeline needs fetch + storage).
 */

/** Consecutive failures before a feed is retried less often. */
export const FAIL_COOLDOWN_THRESHOLD = 5;

const MIN_COOLDOWN_MINUTES = 30;
const COOLDOWN_CYCLES = 3;
// Manual mode (interval 0) has no alarm period to scale from.
const MANUAL_BASE_MINUTES = 30;
/**
 * 冷却期的绝对上限（分钟）。
 *
 * 「三个周期」只对短间隔是合理的：30 分钟间隔给出 90 分钟，正好止住打点；而 `refreshInterval`
 * 的合法上限是 20160 分钟（两周，`REFRESH_INTERVAL_LIMITS.max`，设置界面也提供这个选项），
 * 三个周期就是 **60480 分钟 = 42 天**——一个源连续失败 5 次后要从 2 周的刷新节奏里消失一个
 * 半月，而它可能只是那天站点挂了。上限取 24 小时：足够让死源每轮不再被重试（一天的轮次已经
 * 远多于阈值），又不会把恢复的源藏几周。
 *
 * 否决过的方案：按「最多几个周期」再夹一层（例如 `min(3 周期, 6 周期)`）没有意义；改成
 * 「固定 90 分钟」则丢掉了长间隔下"别在同一批里反复打"的意图——30 分钟间隔的 90 分钟冷却
 * 与 24 小时上限都保留，只有超过上限的长间隔被削平。
 */
export const COOLDOWN_MAX_MINUTES = 24 * 60;

/**
 * How long a repeatedly failing feed stays out of the rotation.
 * Scales with the configured refresh interval so the back-off is always "a few cycles".
 */
export function cooldownMsFor(intervalMinutes) {
  const raw = Number(intervalMinutes);
  const base = Number.isFinite(raw) && raw >= 5 ? raw : MANUAL_BASE_MINUTES;
  return Math.min(
    COOLDOWN_MAX_MINUTES,
    Math.max(MIN_COOLDOWN_MINUTES, base * COOLDOWN_CYCLES)
  ) * 60_000;
}

/** Stalest first, so a run cut short by the time budget still rotates fairly. */
export function stalestFirst(feeds) {
  // A stamp in the future is not evidence of a recent fetch, it is a stamp we cannot interpret:
  // `lastFetched` is written with `Date.now()`, so a clock that was set forward and corrected
  // (NTP, a manual change, a dual-boot timezone accident) leaves one behind. Ranking it by its
  // raw value parks that feed at the *tail* of every queue — the run's time budget stops before
  // it, so a feed that keeps trying to refresh looks permanently stale to the rotation.
  //
  // Treated as 0 ("never fetched") rather than clamped to `now`, so this agrees with
  // `selectFeedsForRefresh`, which retries a feed whose stamp is in the future: a feed the
  // schedule has decided to retry must not simultaneously be ranked as the freshest one. Either
  // value is safe — 0 only reorders feeds whose stamp is unusable, and the next write replaces it
  // with a trustworthy one — but they must not disagree.
  //
  // `now` is read once per call, not per comparison, so a long list is not sorted against a
  // moving clock (that would make the comparator inconsistent and the order arbitrary).
  const now = Date.now();
  const stamp = (feed) => {
    const value = Number(feed?.lastFetched) || 0;
    return value > now ? 0 : value;
  };
  return [...feeds].sort((a, b) => stamp(a) - stamp(b));
}

/**
 * Split the subscription list into "due now" and "cooling down".
 *
 * An explicit single-feed refresh (the user pressed ↻ on that row) always runs — the
 * back-off only applies to whole-list refreshes.
 *
 * @param {Array<object>} feeds stored feed records
 * @param {{targetFeedId?: string|null, now?: number, cooldownMs: number,
 *   userInitiated?: boolean}} options
 *   `userInitiated` is true for a button press: the cool-down only throttles scheduled runs,
 *   because silently fetching nothing on an explicit "refresh all" makes the button look dead.
 * @returns {{due: Array<object>, cooling: number}}
 */
export function selectFeedsForRefresh(
  feeds,
  { targetFeedId = null, now = Date.now(), cooldownMs, userInitiated = false }
) {
  if (!Array.isArray(feeds)) return { due: [], cooling: 0 };
  if (targetFeedId) {
    return { due: feeds.filter((feed) => feed.id === targetFeedId), cooling: 0 };
  }

  const due = [];
  let cooling = 0;
  for (const feed of stalestFirst(feeds)) {
    const failures = Number(feed.failCount) || 0;
    const lastFetched = Number(feed.lastFetched) || 0;
    // The back-off exists to stop a *scheduled* run from hammering a dead feed every cycle.
    // It must not override the user: pressing "refresh all" on a feed that failed five times
    // used to fetch nothing at all and answer `{ ok: true, newCount: 0 }`, so the button looked
    // broken and clicking it again never helped. A single-feed ↻ is exempt for the same reason.
    //
    // `elapsed >= 0` is not redundant: `lastFetched` is stamped with `Date.now()`, so a clock that
    // was set forward and then corrected leaves it in the future, `now - lastFetched` goes
    // negative, and the comparison below was true for ever — a feed that had long served its
    // cooldown stayed "cooling" until the skew was smaller than the cooldown itself (bounded, but
    // up to hours of a feed that visibly never updates). A stamp we cannot interpret is not
    // evidence that the feed was tried recently, so it is retried: the next attempt writes a
    // trustworthy stamp, and one extra request is cheaper than a subscription that looks dead.
    const elapsed = now - lastFetched;
    if (!userInitiated && failures >= FAIL_COOLDOWN_THRESHOLD && elapsed >= 0 && elapsed < cooldownMs) {
      cooling += 1;
      continue;
    }
    due.push(feed);
  }
  return { due, cooling };
}
