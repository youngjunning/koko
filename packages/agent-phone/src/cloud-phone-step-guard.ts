/** 云真机单个业务步骤的执行边界；不判断任何 App 的业务结果。 */
export class CloudPhoneStepGuard {
  private controller = new AbortController();
  private active = false;
  private latest?: Buffer;
  private previous?: Buffer;
  private unchangedActions = 0;
  private waitMs = 0;
  private pending = new Set<Promise<unknown>>();
  private blankSince: number | undefined;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  begin(): AbortSignal {
    this.check();
    this.controller = new AbortController();
    this.active = true;
    this.latest = this.previous = undefined;
    this.unchangedActions = this.waitMs = 0;
    this.blankSince = undefined;
    return this.signal;
  }

  finish(): void {
    this.active = false;
  }

  observe(frame: Buffer): void {
    if (this.active) this.latest = frame;
  }

  observeBlankContent(blank: boolean): void {
    if (!this.active) return;
    if (!blank) this.blankSince = undefined;
    else this.blankSince ??= Date.now();
  }

  check(): void {
    if (this.signal.aborted) throw this.signal.reason;
  }

  beforeAction(name: string, param: any): void {
    this.check();
    if (!this.active) return;
    if (this.blankSince !== undefined && Date.now() - this.blankSince >= 1500) {
      this.stop(new Error('页面内容持续空白，停止当前步骤并保留现场'));
      this.check();
    }
    if (name === 'Sleep') {
      const duration = Number(param?.timeMs ?? 1000);
      if (
        !Number.isFinite(duration) ||
        duration < 0 ||
        this.waitMs + duration > 8000
      ) {
        this.stop(new Error('当前步骤主动等待累计将超过 8 秒，停止执行'));
        this.check();
      }
      this.waitMs += duration;
    }
    if (
      this.latest &&
      this.previous &&
      this.latest.length === this.previous.length
    ) {
      let difference = 0;
      // 忽略缩略图顶端状态栏，避免时钟变化被误认为业务进展。
      for (let i = 256; i < this.latest.length; i++) {
        difference += Math.abs(this.latest[i] - this.previous[i]);
      }
      this.unchangedActions =
        difference / (this.latest.length - 256) < 1.5
          ? this.unchangedActions + 1
          : 0;
      if (this.unchangedActions >= 4) {
        this.stop(
          new Error('连续 4 次操作后画面仍无变化，当前步骤未完成，停止执行')
        );
        this.check();
      }
    }
    this.previous = this.latest;
  }

  stop(reason: Error): void {
    if (!this.signal.aborted) this.controller.abort(reason);
  }

  /** 每次 SDK 调用前再次检查，覆盖模型迟到及单个 Input 内的多次调用。 */
  wrapSession<T>(session: T): T {
    const wrap = (target: any) =>
      target &&
      new Proxy(target, {
        get: (object, key) => {
          const value = Reflect.get(object, key);
          if (typeof value !== 'function') return value;
          return async (...args: any[]) => {
            // 包括截图：迟到的模型也不能读取已释放或重新分配的设备。
            this.check();
            const promise = Promise.resolve(value.apply(object, args));
            this.pending.add(promise);
            try {
              return await promise;
            } finally {
              this.pending.delete(promise);
            }
          };
        },
      });
    const original = session as any;
    const mobile = wrap(original.mobile);
    const command = wrap(original.command);
    return new Proxy(original, {
      get: (object, key) =>
        key === 'mobile'
          ? mobile
          : key === 'command'
          ? command
          : Reflect.get(object, key),
    });
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }
}
