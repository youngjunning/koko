/** 复用已有截图识别重复跳转；不依赖 App 名称、坐标或模型的动作描述。 */
export class CloudPhoneNavigationProgress {
  constructor(private readonly readGrayscaleFrame: (dataUrl: string, size: { width: number; height: number }) => Promise<Buffer>) {}

  private screens: Buffer[] = [];
  private step?: number;
  private transitions = new Map<string, Set<string>>();
  private lastTap?: { origin: number; point: { x: number; y: number } };
  private returns: { origin: number; point: { x: number; y: number }; count: number }[] = [];

  private samePageBody(first: number, second: number): boolean {
    if (first === second) return true;
    const a = this.screens[first], b = this.screens[second];
    // Ignore the rotating header when comparing where Android Back landed.
    const start = 96 * 42;
    let changed = 0;
    for (let i = start; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 16) changed++;
    }
    return changed / (a.length - start) < 0.015;
  }

  targetUnchanged(
    before: number,
    after: number,
    point: { x: number; y: number }
  ): boolean {
    const previous = this.screens[before],
      current = this.screens[after];
    if (!previous || !current) return false;
    const x = Math.round((point.x * 96) / 1000);
    const y = Math.round((point.y * 192) / 1000) - 10;
    let difference = 0,
      changed = 0,
      count = 0;
    for (let row = Math.max(0, y - 8); row < Math.min(167, y + 9); row++) {
      for (
        let column = Math.max(0, x - 6);
        column < Math.min(96, x + 7);
        column++
      ) {
        const offset = row * 96 + column;
        const delta = Math.abs(previous[offset] - current[offset]);
        difference += delta;
        if (delta > 16) changed++;
        count++;
      }
    }
    return count >= 25 && difference / count < 1 && changed / count < 0.02;
  }

  async observe(dataUrl: string): Promise<number | undefined> {
    let pixels: Buffer;
    try {
      const full = await this.readGrayscaleFrame(dataUrl, { width: 96, height: 192 });
      if (full.length !== 96 * 192) return undefined;
      // 状态栏时钟和系统导航栏变化不代表业务页面变化。
      pixels = full.subarray(96 * 10, 96 * 177);
    } catch {
      // 图片格式异常沿用截图/模型链路的错误处理，不能误判为重复页面。
      return undefined;
    }
    const existing = this.screens.findIndex(screen => {
      let difference = 0;
      let changed = 0;
      for (let i = 0; i < pixels.length; i++) {
        const delta = Math.abs(screen[i] - pixels[i]);
        difference += delta;
        if (delta > 16) changed++;
      }
      return difference / pixels.length < 0.5 && changed / pixels.length < 0.01;
    });
    if (existing >= 0) return existing;
    this.screens.push(pixels);
    return this.screens.length - 1;
  }

  record(
    step: number, action: string, before?: number, after?: number, target = action,
    point?: { x: number; y: number }
  ): string | undefined {
    if (step !== this.step) {
      this.step = step;
      this.transitions.clear();
      this.returns = [];
      this.lastTap = undefined;
    }
    if (before === undefined || after === undefined) {
      this.lastTap = undefined;
      return;
    }
    if (action === 'back' && this.lastTap) {
      const { origin, point } = this.lastTap;
      this.lastTap = undefined;
      if (!this.samePageBody(origin, after)) return;
      const repeated = this.returns.find(item =>
        this.samePageBody(item.origin, origin) &&
        Math.hypot(item.point.x - point.x, item.point.y - point.y) <= 45
      );
      if (!repeated) this.returns.push({ origin, point, count: 1 });
      else if (++repeated.count >= 3) {
        return `第 ${step} 步已三次从相同入口进入后返回，停止重复导航并保留当前截图`;
      }
      return;
    }
    if (action === 'wait') return;
    this.lastTap = action === 'tap' && point && before !== after ? { origin: before, point } : undefined;
    if (!['tap', 'swipe', 'input'].includes(action)) return;
    const transition = `${action}:${before}:${after}`;
    const targets = this.transitions.get(transition) || new Set<string>();
    if (targets.has(target)) {
      return `第 ${step} 步对同一操作目标重复执行 ${action} 后仍进入相同页面，停止执行并保留当前截图`;
    }
    targets.add(target);
    this.transitions.set(transition, targets);
    if (targets.size >= 3) {
      return `第 ${step} 步尝试了 3 个操作目标仍进入相同页面，停止执行并保留当前截图`;
    }
  }
}
