/**
 * A test-only check that an operation on external input scans it in linear
 * time, so a regex with nested or ambiguous quantifiers, or a quadratic loop,
 * fails the test. It compares how the time grows with the input instead of
 * comparing against a fixed number of milliseconds, so a slow machine slows
 * both sizes alike and the check holds. It times the CPU the test's thread
 * uses, so time spent waiting while other processes run doesn't count: on a
 * busy machine a long run gets interrupted more often than a short one, which
 * would inflate the ratio of wall-clock times.
 *
 * Not exported from the package barrel. Tests in other workspaces import it by
 * relative path, as they do the other `*.testing.ts` modules.
 */

/** The large input is this many times the small one. */
export const GROWTH_FACTOR = 8;

/**
 * Linear work grows about 8× from the small input to the large one and
 * quadratic work about 64×. 24× sits between the two on a log scale (√(8·64)
 * is about 23), so cache misses and timer noise that double a linear time
 * still pass, while quadratic work fails by a wide margin.
 */
export const MAX_LINEAR_RATIO = 3 * GROWTH_FACTOR;

/**
 * The small input grows, and then runs back to back, until one sample takes
 * this many milliseconds of CPU time, so timer resolution and jitter stay
 * small next to the timing. The small time never counts for less.
 */
export const MIN_SAMPLE_MS = 5;

/**
 * The wall-clock limit for a test that calls expectLinearTime. The check runs
 * until it has a few milliseconds of CPU time per sample, so on a busy machine
 * it can take several times longer than its CPU time without affecting the
 * result, and Vitest's 5-second default would fail it.
 */
export const LINEAR_TIME_TEST_TIMEOUT_MS = 30_000;

// Timed runs of the large input stop after two once they've taken this long.
const LARGE_BUDGET_MS = 1_000;

export type LinearTimeCheck<T> = {
  /** Builds the input for a size. Building it isn't timed. */
  input: (size: number) => T;
  /** The operation under test. */
  run: (input: T) => unknown;
  /** The size to start growing from. Defaults to 1,000. */
  startSize?: number;
  /**
   * The largest small size to try. Defaults to 4,096. A fast operation reaches
   * MIN_SAMPLE_MS by running several times on an input this size instead of
   * on a longer input: once an operation allocates strings of a megabyte or
   * so, garbage collection alone grows faster than linearly. Repeating the
   * runs multiplies both sizes alike, so quadratic work still grows about 64×.
   */
  maxSize?: number;
  /** Timed runs per size, after one warm-up run each. The fastest counts. Defaults to 5. */
  samples?: number;
};

export type Growth = { size: number; runs: number; smallMs: number; largeMs: number; ratio: number };

// Keeps each result reachable so the engine can't drop a call as dead code.
let sink: unknown;

// Milliseconds of CPU time this thread has used.
function cpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

function time<T>(run: (input: T) => unknown, input: T, runs = 1): number {
  const started = cpuMs();
  for (let index = 0; index < runs; index += 1) sink = run(input);
  return cpuMs() - started;
}

/**
 * Measures how much longer `run` takes on an input GROWTH_FACTOR times larger.
 * Each sample runs the operation the same number of times on either input.
 */
export function measureGrowth<T>(check: LinearTimeCheck<T>): Growth {
  const { input, run, startSize = 1_000, maxSize = 1 << 12, samples = 5 } = check;
  let size = startSize;
  let small = input(size);
  time(run, small);
  // Growing by half at a time keeps quadratic work from overshooting the target by much.
  while (size < maxSize && Math.min(time(run, small), time(run, small)) < MIN_SAMPLE_MS) {
    size = Math.min(Math.ceil(size * 1.5), maxSize);
    small = input(size);
    time(run, small);
  }
  let runs = 1;
  while (runs < 1 << 16 && Math.min(time(run, small, runs), time(run, small, runs)) < MIN_SAMPLE_MS) runs *= 2;
  const large = input(size * GROWTH_FACTOR);
  time(run, large, runs);
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  let largeTotalMs = 0;
  // Alternating the sizes exposes both to the same load on the machine.
  for (let sample = 0; sample < samples; sample += 1) {
    smallMs = Math.min(smallMs, time(run, small, runs));
    const took = time(run, large, runs);
    largeMs = Math.min(largeMs, took);
    largeTotalMs += took;
    // The small time counts for at least MIN_SAMPLE_MS, so once the large run is
    // this fast no later run can push the ratio over the limit.
    if (largeMs <= MAX_LINEAR_RATIO * MIN_SAMPLE_MS) break;
    // Linear work stays far under the budget. It only cuts short work that grows too fast.
    if (sample >= 1 && largeTotalMs > LARGE_BUDGET_MS) break;
  }
  void sink;
  return { size, runs, smallMs, largeMs, ratio: largeMs / Math.max(smallMs, MIN_SAMPLE_MS) };
}

/**
 * Throws when `run` grows faster than linearly with its input. A ratio just
 * over the limit is measured once more before it fails, so one noisy
 * measurement can't fail the test on its own. Quadratic work lands near 64×,
 * past twice the limit, and fails without the second measurement.
 */
export function expectLinearTime<T>(check: LinearTimeCheck<T>): Growth {
  let growth = measureGrowth(check);
  if (growth.ratio > MAX_LINEAR_RATIO && growth.ratio <= 2 * MAX_LINEAR_RATIO) growth = measureGrowth(check);
  if (growth.ratio > MAX_LINEAR_RATIO) {
    const { size, runs, smallMs, largeMs, ratio } = growth;
    throw new Error(`Expected linear time: ${GROWTH_FACTOR}× the input took ${ratio.toFixed(1)}× as long (${runs} run${runs === 1 ? "" : "s"} at size ${size}: ${smallMs.toFixed(2)} ms of CPU, at size ${size * GROWTH_FACTOR}: ${largeMs.toFixed(2)} ms). Linear work grows about ${GROWTH_FACTOR}×, quadratic about ${GROWTH_FACTOR * GROWTH_FACTOR}×, and the limit is ${MAX_LINEAR_RATIO}×.`);
  }
  return growth;
}
