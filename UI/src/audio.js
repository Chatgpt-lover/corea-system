export class AlertSound {
  constructor(cfg) {
    this.cfg = cfg;
    this.lastPlayed = -1e9;
    this.ctx = null;
  }

  async unlock() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: this.cfg.sampleRate });
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
  }

  maybePlay(event, now, logFn) {
    if (!this.cfg.soundEnabled) return;
    if (!this.cfg.alertOn.some((trigger) => event.includes(trigger))) return;
    if (now - this.lastPlayed < this.cfg.soundCooldown) return;
    this.lastPlayed = now;
    this.playSiren().catch(() => {});
    logFn(now, `alert_sound_played (trigger=${event})`);
  }

  async playSiren() {
    await this.unlock();
    const { cfg, ctx } = this;
    const n = Math.floor(cfg.sampleRate * cfg.sirenDuration);
    const buffer = ctx.createBuffer(1, n, cfg.sampleRate);
    const data = buffer.getChannelData(0);
    const fade = Math.floor(0.03 * cfg.sampleRate);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
      const t = i / cfg.sampleRate;
      const freq =
        cfg.sirenLowHz +
        (cfg.sirenHighHz - cfg.sirenLowHz) *
          (0.5 + 0.5 * Math.sin(2 * Math.PI * cfg.sirenSweepHz * t));
      phase += (2 * Math.PI * freq) / cfg.sampleRate;
      let env = 1;
      if (i < fade) env = i / fade;
      else if (i > n - fade) env = (n - i) / fade;
      data[i] = Math.sin(phase) * env * cfg.sirenVolume;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start();
  }
}
