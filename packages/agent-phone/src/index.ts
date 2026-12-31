export { createPhoneAgentRuntime, PHONE_TOOL_DEFINITIONS } from './phone-agent-runtime';
export type { PhoneAgentToolCall, PhoneAgentMessage, PhoneAgentCompletion,
  PhoneAgentRequest, PhoneAgentRuntimeOptions, PhoneDeviceLease, PhoneProviderContext,
  PhoneSnapshot, PhoneActionResult, PhoneScreenshot, PhoneDeviceProvider } from './phone-agent-runtime';
export { createVisualPhoneRuntime } from './visual-phone-runtime';
export type { PhoneScreenSize, VisualPhoneScreenshot, VisualPhoneProviderContext,
  VisualPhoneDeviceProvider, VisualPhoneOperation, VisualPhoneRuntimeOptions } from './visual-phone-runtime';
export { createAliyunCloudPhoneRuntime } from './aliyun-cloud-phone-runtime';
export { CloudPhoneNavigationProgress } from './navigation-progress';

const manifest = require('../package.json') as { name: string; version: string };

export function describePhoneAgent() {
  return Object.freeze({
    package: manifest.name,
    version: manifest.version,
    surface: 'phone',
    status: 'agent-provider-contract',
    agentRuntimeAvailable: true,
    visualPhoneRuntimeAvailable: true,
    bundledProviderAvailable: false,
    executionAvailable: false,
    providerKinds: ['local-device', 'cloud-phone'],
  });
}

export { createPhoneObservationFlow } from './phone-observation-flow';
