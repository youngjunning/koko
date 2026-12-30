import type { VisualPhoneDeviceProvider } from '../../packages/agent-phone/dist/index';
import type { WyaPhoneLease } from '../../packages/agent-aliyun-cloud-phone/dist/index';

export function asVisualPhoneProvider(lease: WyaPhoneLease): VisualPhoneDeviceProvider {
  return lease.device;
}
