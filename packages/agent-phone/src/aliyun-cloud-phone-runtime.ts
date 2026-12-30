import { createWyaDeviceProvider, type WyaPhoneHandle } from '@joyally/aliyun-cloud-phone';
import { createVisualPhoneRuntime } from './visual-phone-runtime';

/** Use an existing Wuying session without taking ownership of its lease. */
export function createAliyunCloudPhoneRuntime(session: WyaPhoneHandle) {
  return createVisualPhoneRuntime({ provider: createWyaDeviceProvider(session) });
}
