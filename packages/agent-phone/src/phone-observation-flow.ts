import { performance } from 'node:perf_hooks';

type ScreenTarget = { x: number; y: number };
type ScreenAction =
  | { action: 'tap'; x: number; y: number; isQuery?: boolean }
  | { action: 'input' | 'swipe'; x: number; y: number }
  | { action: 'back' | 'wait' };

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

/** Shared observation lifecycle; screenshots, app readiness and result formatting belong to the host. */
export function createPhoneObservationFlow(options: {
  capture(): Promise<string>;
  assertActive(): Promise<void>;
  identify(dataUrl: string): Promise<number | undefined>;
  targetUnchanged(before: number, after: number, target: ScreenTarget): boolean;
  liveFrames?: boolean;
  isLoading?(dataUrl: string): Promise<boolean>;
}) {
  let observed = false;
  let loadingRechecks = 0;

  return {
    hasObservation: () => observed,
    markObserved: () => { observed = true; },
    invalidate: () => { observed = false; },
    async captureStable(initial?: string, recheckLoading = false) {
      let data = initial || await options.capture();
      let loadingRechecked = false;
      let previous = options.liveFrames ? await options.identify(data) : undefined;
      if (previous !== undefined && options.liveFrames) {
        const deadline = performance.now() + 1500;
        let stableSince = performance.now();
        while (performance.now() < deadline && performance.now() - stableSince < 300) {
          await sleep(150);
          await options.assertActive();
          data = await options.capture();
          const current = await options.identify(data);
          if (current !== previous) stableSince = performance.now();
          previous = current;
        }
      } else if (recheckLoading && loadingRechecks < 3 && await options.isLoading?.(data)) {
        loadingRechecks++;
        loadingRechecked = true;
        await sleep(500);
        await options.assertActive();
        data = await options.capture().catch(() => data);
        await options.assertActive();
      }
      return { data, loadingRechecked };
    },
    async changedBeforeAction(before: number | undefined, action: ScreenAction) {
      if (!options.liveFrames || before === undefined || action.action === 'back' || action.action === 'wait')
        return undefined;
      const data = await options.capture();
      await options.assertActive();
      const current = await options.identify(data);
      if (current === undefined || current === before) return undefined;
      if ((action.action === 'input' || (action.action === 'tap' && !action.isQuery)) &&
          'x' in action && options.targetUnchanged(before, current, action))
        return undefined;
      return data;
    },
    async observeAfterAction<Result>(startedAt: number, waitMs: number, observe: () => Promise<Result>) {
      if (waitMs > 0) await sleep(waitMs);
      const settleMs = performance.now() - startedAt;
      return { result: await observe(), settleMs };
    },
    async observeUnchangedInput<Result>(before: number | undefined, after: number | undefined, observe: () => Promise<Result>) {
      if (before === undefined || after !== before) return undefined;
      await sleep(500);
      await options.assertActive();
      return observe();
    },
  };
}
