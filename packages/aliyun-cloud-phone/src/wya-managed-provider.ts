import { randomUUID } from 'node:crypto';
import Credential, { Config as CredentialConfig } from '@alicloud/credentials';
import Client, { DescribeAndroidInstancesRequest } from '@alicloud/eds-aic20230930';
import { $OpenApiUtil } from '@alicloud/openapi-core';
import { createWyaDeviceProvider, type WyaDeviceProvider, type WyaPhoneHandle } from './wya-phone-provider';
import { createWyaOpenApiHandle } from './wya-openapi-session';

export interface WyaAccessKeyCredential {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken?: string;
}

export interface WyaLeaseStore {
  claim(instanceId: string, leaseId: string, expiresAt: number): Promise<boolean>;
  renew(instanceId: string, leaseId: string, expiresAt: number): Promise<boolean>;
  release(instanceId: string, leaseId: string, disposition: 'idle' | 'quarantined', retryAt?: number): Promise<void>;
}

type MemoryRecord = { leaseId?: string; expiresAt?: number; retryAt?: number };

/** Single-process default. Multi-process hosts must provide a shared atomic WyaLeaseStore. */
export class MemoryWyaLeaseStore implements WyaLeaseStore {
  private readonly records = new Map<string, MemoryRecord>();
  async claim(instanceId: string, leaseId: string, expiresAt: number): Promise<boolean> {
    const now = Date.now();
    const current = this.records.get(instanceId);
    if ((current?.expiresAt ?? 0) > now || (current?.retryAt ?? 0) > now) return false;
    this.records.set(instanceId, { leaseId, expiresAt });
    return true;
  }
  async renew(instanceId: string, leaseId: string, expiresAt: number): Promise<boolean> {
    const current = this.records.get(instanceId);
    if (!current || current.leaseId !== leaseId || (current.expiresAt ?? 0) <= Date.now()) return false;
    this.records.set(instanceId, { leaseId, expiresAt });
    return true;
  }
  async release(instanceId: string, leaseId: string, disposition: 'idle' | 'quarantined', retryAt?: number): Promise<void> {
    const current = this.records.get(instanceId);
    if (!current || current.leaseId !== leaseId) return;
    if (disposition === 'quarantined') this.records.set(instanceId, { retryAt });
    else this.records.delete(instanceId);
  }
}

export interface WyaPhoneProviderOptions {
  /** Explicit access key, an official rotating Credential object, or omitted for the official default credential chain. */
  credential?: WyaAccessKeyCredential | Credential;
  /** Safe default: provide explicit instance IDs. */
  instanceIds?: string[];
  /** Explicit opt-in for account/group-wide discovery. */
  discoverAll?: boolean;
  instanceGroupIds?: string[];
  regionId?: string;
  bizRegionId?: string;
  endpoint?: string;
  /** Enables Unicode input through a pre-installed and active ADBKeyboard IME. */
  unicodeInput?: boolean;
  leaseStore?: WyaLeaseStore;
  leaseTtlMs?: number;
  quarantineMs?: number;
  pollMs?: number;
  client?: Client;
  connect?: (client: Client, instanceId: string) => Promise<WyaPhoneHandle>;
  now?: () => number;
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface WyaAcquireOptions {
  waitMs?: number;
  signal?: AbortSignal;
  instanceId?: string;
}

export interface WyaPhoneLease {
  readonly leaseId: string;
  readonly instanceId: string;
  readonly device: WyaDeviceProvider;
  readonly expiresAt: number;
  renew(): Promise<number>;
  release(): Promise<void>;
  quarantine(reason?: string): Promise<void>;
}

export interface WyaPhoneProvider {
  acquire(options?: WyaAcquireOptions): Promise<WyaPhoneLease>;
  close(): Promise<void>;
}

function isHandle(value: WyaPhoneHandle | WyaPhoneProviderOptions): value is WyaPhoneHandle {
  return !!value && typeof value === 'object' && 'mobile' in value;
}

function validateInstanceIds(ids: string[] | undefined, label: string): string[] {
  const values = [...new Set((ids ?? []).map(value => value.trim()).filter(Boolean))];
  if (values.some(value => !/^acp-[A-Za-z0-9]+$/.test(value)))
    throw new Error(`WYA_${label}_INVALID`);
  return values;
}

function createClient(options: WyaPhoneProviderOptions): Client {
  if (options.client) return options.client;
  let credential: Credential;
  if (options.credential instanceof Credential) credential = options.credential;
  else if (options.credential) {
    const input = options.credential;
    if (!input.accessKeyId || !input.accessKeySecret) throw new Error('WYA_CREDENTIAL_INCOMPLETE');
    credential = new Credential(new CredentialConfig({
      type: input.securityToken ? 'sts' : 'access_key',
      accessKeyId: input.accessKeyId,
      accessKeySecret: input.accessKeySecret,
      securityToken: input.securityToken,
    }));
  } else credential = new Credential();
  return new Client(new $OpenApiUtil.Config({
    credential,
    regionId: options.regionId ?? 'cn-shanghai',
    endpoint: options.endpoint ?? 'eds-aic.cn-shanghai.aliyuncs.com',
    readTimeout: 20_000,
    connectTimeout: 10_000,
  }));
}

function abortablePause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(done, ms);
    function done() { signal?.removeEventListener('abort', aborted); resolve(); }
    function aborted() { clearTimeout(timer); reject(signal?.reason ?? new Error('WYA_ACQUIRE_ABORTED')); }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

class ManagedWyaPhoneProvider implements WyaPhoneProvider {
  private readonly client: Client;
  private readonly store: WyaLeaseStore;
  private readonly instanceIds: string[];
  private readonly groupIds: string[];
  private readonly leaseTtlMs: number;
  private readonly quarantineMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly pause: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly connect: (client: Client, instanceId: string) => Promise<WyaPhoneHandle>;
  private readonly leases = new Set<{ close(): Promise<void> }>();
  private closed = false;

  constructor(private readonly options: WyaPhoneProviderOptions) {
    this.instanceIds = validateInstanceIds(options.instanceIds, 'INSTANCE_ID');
    this.groupIds = [...new Set(options.instanceGroupIds ?? [])];
    if (!this.instanceIds.length && !this.groupIds.length && options.discoverAll !== true)
      throw new Error('WYA_DISCOVERY_SCOPE_REQUIRED');
    this.client = createClient(options);
    this.store = options.leaseStore ?? new MemoryWyaLeaseStore();
    this.leaseTtlMs = Math.max(15_000, options.leaseTtlMs ?? 90_000);
    this.quarantineMs = Math.max(1_000, options.quarantineMs ?? 60_000);
    this.pollMs = Math.max(100, options.pollMs ?? 1_000);
    this.now = options.now ?? Date.now;
    this.pause = options.pause ?? abortablePause;
    this.connect = options.connect ?? ((client, instanceId) =>
      createWyaOpenApiHandle(client, instanceId, { unicodeInput: options.unicodeInput }));
  }

  private async discover(requested?: string): Promise<string[]> {
    if (requested && this.instanceIds.length && !this.instanceIds.includes(requested))
      throw new Error('WYA_REQUESTED_INSTANCE_OUTSIDE_SCOPE');
    const requestedIds = requested ? [requested] : this.instanceIds;
    const discovered: Array<{ androidInstanceId?: string; androidInstanceStatus?: string }> = [];
    let nextToken: string | undefined;
    try {
      do {
        const result = await this.client.describeAndroidInstances(new DescribeAndroidInstancesRequest({
          bizRegionId: this.options.bizRegionId ?? 'cn-hangzhou',
          ...(requestedIds.length ? { androidInstanceIds: requestedIds } : {}),
          ...(this.groupIds.length ? { instanceGroupIds: this.groupIds } : {}),
          ...(nextToken ? { nextToken } : {}),
          maxResults: 100,
        }));
        discovered.push(...(result.body?.instanceModel ?? []));
        nextToken = result.body?.nextToken || undefined;
      } while (nextToken && discovered.length < 2_000);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error &&
        /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(String(error.code))
        ? String(error.code) : 'TransportError';
      throw new Error(`WYA_DISCOVERY_FAILED:${code}`);
    }
    return discovered
      .filter(item => item.androidInstanceStatus === 'RUNNING' && item.androidInstanceId)
      .map(item => item.androidInstanceId!)
      .filter(id => !requestedIds.length || requestedIds.includes(id))
      .sort();
  }

  async acquire(options: WyaAcquireOptions = {}): Promise<WyaPhoneLease> {
    if (this.closed) throw new Error('WYA_PROVIDER_CLOSED');
    const waitMs = Math.max(0, Math.min(options.waitMs ?? 0, 480_000));
    const deadline = this.now() + waitMs;
    do {
      options.signal?.throwIfAborted();
      const candidates = await this.discover(options.instanceId);
      for (const instanceId of candidates) {
        const leaseId = randomUUID();
        const claimedExpiresAt = this.now() + this.leaseTtlMs;
        const claimed = await this.store.claim(instanceId, leaseId, claimedExpiresAt);
        if (!claimed) continue;
        try {
          const handle = await this.connect(this.client, instanceId);
          const device = createWyaDeviceProvider(handle);
          let expiresAt = claimedExpiresAt;
          let closed = false;
          const renew = async () => {
            if (closed) throw new Error('WYA_LEASE_CLOSED');
            const next = this.now() + this.leaseTtlMs;
            if (!await this.store.renew(instanceId, leaseId, next)) {
              closed = true;
              clearInterval(timer);
              throw new Error('WYA_LEASE_LOST');
            }
            expiresAt = next;
            return expiresAt;
          };
          const finish = async (disposition: 'idle' | 'quarantined') => {
            if (closed) return;
            closed = true;
            clearInterval(timer);
            await this.store.release(instanceId, leaseId, disposition,
              disposition === 'quarantined' ? this.now() + this.quarantineMs : undefined);
            this.leases.delete(entry);
          };
          const timer = setInterval(() => { void renew().catch(() => undefined); }, Math.max(5_000, Math.floor(this.leaseTtlMs / 3)));
          timer.unref?.();
          const entry = { close: () => finish('idle') };
          this.leases.add(entry);
          const guardedDevice: WyaDeviceProvider = {
            id: device.id,
            screenSize: device.screenSize,
            screenshot: async context => { await renew(); return device.screenshot(context); },
            tap: async (input, context) => { await renew(); return device.tap(input, context); },
            typeText: async (input, context) => { await renew(); return device.typeText(input, context); },
            swipe: async (input, context) => { await renew(); return device.swipe(input, context); },
            back: async context => { await renew(); return device.back(context); },
          };
          Object.freeze(guardedDevice);
          return Object.freeze({
            leaseId, instanceId, device: guardedDevice,
            get expiresAt() { return expiresAt; },
            renew,
            release: () => finish('idle'),
            quarantine: () => finish('quarantined'),
          });
        } catch (error) {
          await this.store.release(instanceId, leaseId, 'quarantined', this.now() + this.quarantineMs);
          if (options.instanceId) throw error;
        }
      }
      if (this.now() >= deadline) break;
      await this.pause(Math.min(this.pollMs, Math.max(1, deadline - this.now())), options.signal);
    } while (this.now() <= deadline);
    throw new Error('WYA_ACQUIRE_TIMEOUT');
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.leases].map(lease => lease.close()));
  }
}

export function createWyaPhoneProvider(options: WyaPhoneProviderOptions): WyaPhoneProvider;
/** @deprecated Pass credentials and a discovery scope instead; use createWyaDeviceProvider for an existing handle. */
export function createWyaPhoneProvider(handle: WyaPhoneHandle): WyaDeviceProvider;
export function createWyaPhoneProvider(value: WyaPhoneProviderOptions | WyaPhoneHandle): WyaPhoneProvider | WyaDeviceProvider {
  return isHandle(value) ? createWyaDeviceProvider(value) : new ManagedWyaPhoneProvider(value);
}
