import { setImmediate } from 'node:timers/promises';

export function imageStepsSync(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function imageStepsAsync(steps, { signal } = {}) {
  try {
    for (;;) {
      await setImmediate(undefined, { signal });
      signal?.throwIfAborted();
      const step = steps.next();
      if (step.done) return step.value;
    }
  } finally {
    steps.return();
  }
}
