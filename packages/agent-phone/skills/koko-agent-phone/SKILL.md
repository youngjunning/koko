---
name: koko-agent-phone
description: Inspect or integrate Koko Phone Agent tasks, its device-provider boundary, and current execution readiness for local phones or cloud-phone.
---

# Koko Agent Phone

Inspect the host's `PhoneDeviceProvider` and active `PhoneDeviceLease` before planning phone execution. The package's model-tool loop is available; require a named, connected provider before attempting a device action.

For an available provider, bind device discovery, app lifecycle, fresh UI observation, touch/text actions, screenshots, cancellation, and result readback through the package tool contract. Keep credentials and device leases in the host/provider boundary. Report local-device and `cloud-phone` readiness separately.

When execution is unavailable, return the missing provider or lease as the blocking condition. A package build, package API response, or mocked task-loop test does not establish a connected device or completed phone task.
