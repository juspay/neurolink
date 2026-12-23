import { assert } from "./harness.js";

/**
 * Assert that a call takes time in proportion to the length of its input.
 *
 * `run` builds an input of the given size, makes the call and says whether the
 * result is the expected one, so a call that skips the work cannot pass. The
 * input four times as long may take less than eight times as long: linear work
 * takes about four times, quadratic about sixteen. A time under 100 ms counts
 * as 100 ms so that timer noise cannot decide a case, so pick a size at which
 * quadratic work passes 800 ms several times over.
 */
export async function assertLinearGrowth(
  size: number,
  run: (size: number) => Promise<boolean>,
): Promise<void> {
  const time = async (length: number) => {
    const started = performance.now();
    const ok = await run(length);
    return { ok, ms: performance.now() - started };
  };
  // Untimed: a first call also loads what it goes through.
  await run(64);
  const short = await time(size);
  const long = await time(size * 4);
  assert(
    short.ok && long.ok,
    `unexpected result at ${short.ok ? size * 4 : size} characters`,
  );
  assert(
    long.ms < Math.max(short.ms, 100) * 8,
    `${Math.round(short.ms)} ms at ${size} characters, ${Math.round(long.ms)} ms at ${size * 4}`,
  );
}
