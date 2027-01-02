import { createAdbPhoneProvider } from './adb-phone-provider.mjs';

/**
 * Adapt the lease-bound ADB host to @joyally/agent-phone's visual runtime.
 * This is a host adapter for custom-rendered screens. It does not add a second
 * model loop or bypass the lease used by the hierarchy provider.
 */
export async function createAdbVisualPhoneProvider(options = {}) {
  const lease = options.lease;
  if (!lease?.leaseId || !lease.deviceId || !lease.providerId)
    throw new Error('ADB visual Phone Provider requires a Phone Agent lease.');
  const provider = createAdbPhoneProvider(options);
  if (lease.providerId !== provider.id || lease.deviceId !== options.deviceId)
    throw new Error('Phone Agent lease does not match the ADB visual provider.');
  const screenSize = await provider.getScreenSize({ lease, step: 0 });
  const context = signal => ({ lease, signal, step: 0 });
  return Object.freeze({
    id: provider.id,
    screenSize,
    async screenshot(visualContext = {}) {
      const shot = await provider.screenshot({}, context(visualContext.signal));
      return {
        mimeType: shot.mimeType,
        dataUrl: `data:${shot.mimeType};base64,${shot.dataBase64}`,
      };
    },
    async tap(input, visualContext = {}) {
      await provider.tapAt(input, context(visualContext.signal));
    },
    async typeText(input, visualContext = {}) {
      await provider.typeAt(input, context(visualContext.signal));
    },
    async swipe(input, visualContext = {}) {
      await provider.swipeAt(input, context(visualContext.signal));
    },
    async back(visualContext = {}) {
      await provider.back(context(visualContext.signal));
    },
  });
}
