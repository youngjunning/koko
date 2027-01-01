# @joyally/aliyun-cloud-phone

## 0.3.1

### Patch Changes

- Revalidate the device lease before opening a Stream connection. Discard screenshots if the lease expires or the transport closes while capture is in flight.

## 0.3.0

### Minor Changes

- Provide standalone Wuying device primitives, managed leases, and an OpenAPI handle for hosts that manage their own leases.
- Add Stream sessions, command routing, diagnostics, and OpenAPI fallback during connection setup.
- Launch Chromium with host-provided browser and Linux runtime assets. Support optional UI hierarchy reads and host-provided recording and keyboard hooks.
