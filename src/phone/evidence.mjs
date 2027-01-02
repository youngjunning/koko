export const PHONE_DEVICE_KINDS = Object.freeze([
  'real-device',
  'emulator',
  'cloud-phone',
  'fixture',
  'unknown',
]);

export function resolvePhoneDeviceKind(value) {
  const kind = value?.trim() || 'unknown';
  if (!PHONE_DEVICE_KINDS.includes(kind))
    throw new Error(`KOKO_PHONE_DEVICE_KIND must be one of ${PHONE_DEVICE_KINDS.join(', ')}.`);
  return kind;
}

export function phoneEvidenceSource(deviceKind) {
  if (deviceKind === 'fixture') return 'fixture';
  if (deviceKind === 'unknown') return 'unclassified';
  return 'device';
}

export function packageNameFromHierarchy(hierarchy) {
  return hierarchy.match(/package="([^"]+)"/)?.[1] || undefined;
}

