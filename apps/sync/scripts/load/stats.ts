/** The few statistics a load report needs. */

export interface Summary {
  count: number
  min: number
  mean: number
  p50: number
  p95: number
  p99: number
  max: number
}

/**
 * The "nearest rank" percentile of an ASCENDING list: the smallest sample that at least p% of the
 * samples are at or below. It always returns a number that really was measured (no averaging between
 * two samples), which is what you want when the claim is "95% of updates arrived within X ms".
 */
export function percentile(sortedAscending: ArrayLike<number>, p: number): number {
  if (sortedAscending.length === 0) throw new RangeError('there are no samples')
  if (!(p > 0 && p <= 100)) throw new RangeError('p must be above 0 and at most 100')
  const rank = Math.ceil((p / 100) * sortedAscending.length)
  return sortedAscending[rank - 1] as number
}

export function summarize(samples: readonly number[]): Summary | null {
  if (samples.length === 0) return null
  const sorted = Float64Array.from(samples).sort() // typed arrays sort numerically
  let total = 0
  for (const value of sorted) total += value
  return {
    count: sorted.length,
    min: sorted[0] as number,
    mean: total / sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] as number,
  }
}

export function describeSummary(summary: Summary | null, unit = 'ms'): string {
  if (summary === null) return 'no samples'
  const f = (n: number): string => (n >= 100 ? n.toFixed(0) : n.toFixed(1))
  return `p50 ${f(summary.p50)}${unit}  p95 ${f(summary.p95)}${unit}  p99 ${f(summary.p99)}${unit}  max ${f(summary.max)}${unit}  (${summary.count} samples)`
}
