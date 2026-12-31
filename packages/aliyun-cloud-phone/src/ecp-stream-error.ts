export type EcpStreamFailureReason =
  | 'TIMEOUT'
  | 'DISCONNECTED'
  | 'REPLY_ROUTER_UNAVAILABLE'
  | 'SEND_FAILED'
  | 'REPLY_INVALID'
  | 'OUTPUT_LIMIT'
  | 'TRANSPORT_FAILED';

/** Public diagnostics contain fixed codes only; raw transport errors remain a private cause. */
export class EcpStreamCommandError extends Error {
  constructor(readonly reason: EcpStreamFailureReason, cause: unknown) {
    super(`ALIYUN_CLOUD_PHONE_STREAM_COMMAND_UNKNOWN_NOT_RETRIED:${reason}`);
    this.name = 'EcpStreamCommandError';
    Object.defineProperty(this, 'cause', { value: cause });
  }
}

export function isTerminalEcpStreamError(error: unknown): error is Error {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (/^ALIYUN_CLOUD_PHONE_STREAM_(COMMAND_UNKNOWN_NOT_RETRIED|UNAVAILABLE|CONNECT_FAILED|CAPTURE_FAILED)(:|$)/.test(error.message))
      return true;
    error = (error as Error & { cause?: unknown }).cause;
  }
  return false;
}
