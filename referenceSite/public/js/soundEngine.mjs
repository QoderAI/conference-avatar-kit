// 大会现场音效与气泡音引擎（支持 3 款像素入场音效预设、清脆气泡音、互动彩蛋音、氛围 BGM 及外部音频即插即用）

export const SPAWN_PRESET_LABELS = {
  'arcade-up': '清脆像素登场音 (8-Bit Up)',
  'teleport-chime': '科幻光束传送音 (Sci-Fi Beam)',
  'fanfare-coin': '嘉年华庆典金币音 (Festive Coin)'
};

export class ConferenceSoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.unlocked = false;
    this.config = {
      enabled: true,
      spawnPreset: 'arcade-up',
      bubbleSound: true,
      bgmEnabled: false,
      volume: 0.72,
      customFiles: {}
    };
    this._lastBubbleTs = 0;
    this._lastSpawnTs = 0;
    this._lastStepTs = 0;
    this._bgmAudio = null;
    this._bgmTimer = null;
    this._bgmStep = 0;
    this._audioCache = new Map();
    this._onStateChange = null;

    this._bindLifecycle();
  }

  onStateChange(fn) {
    this._onStateChange = fn;
  }

  _notify() {
    this._onStateChange?.({
      muted: this.muted,
      unlocked: this.unlocked,
      config: this.config
    });
  }

  _bindLifecycle() {
    if (typeof window === 'undefined') return;
    const unlockOnce = () => {
      this.unlock();
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('keydown', unlockOnce, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.ctx?.suspend?.().catch(() => {});
        if (this._bgmAudio && !this._bgmAudio.paused) {
          this._bgmAudio.pause();
        }
        this._stopSynthBgm();
      } else {
        if (this.unlocked && !this.muted && this.config.enabled) {
          this.ctx?.resume?.().catch(() => {});
          this._syncBgmPlayback();
        }
      }
    });
  }

  _ensureContext() {
    if (this.ctx) return this.ctx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    this.ctx = new AudioCtx();
    return this.ctx;
  }

  async unlock() {
    const ctx = this._ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    this.unlocked = ctx.state === 'running';
    this._syncBgmPlayback();
    this._notify();
    return this.unlocked;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (!this.muted) {
      this.unlock();
    } else {
      if (this._bgmAudio) this._bgmAudio.pause();
      this._stopSynthBgm();
    }
    this._syncBgmPlayback();
    this._notify();
  }

  toggleMute() {
    this.setMuted(!this.muted);
    return !this.muted;
  }

  applyServerConfig(nextConfig = {}) {
    const prevBgmUrl = this.config.customFiles?.bgm;
    this.config = {
      ...this.config,
      ...nextConfig,
      customFiles: { ...(nextConfig.customFiles || {}) }
    };
    if (prevBgmUrl !== this.config.customFiles?.bgm && this._bgmAudio) {
      this._bgmAudio.pause();
      this._bgmAudio = null;
    }
    this._syncBgmPlayback();
    this._notify();
  }

  _canPlay() {
    if (this.muted || !this.config.enabled || document.hidden) return false;
    const ctx = this._ensureContext();
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      ctx.resume().then(() => {
        this.unlocked = ctx.state === 'running';
        this._notify();
      }).catch(() => {});
      return false;
    }
    this.unlocked = true;
    return true;
  }

  _gainValue(base) {
    return Math.max(0.001, Math.min(0.95, base * (this.config.volume ?? 0.72)));
  }

  _tryPlayCustomFile(slot, volumeScale = 0.85) {
    const url = this.config.customFiles?.[slot];
    if (!url || this.muted || !this.config.enabled || document.hidden) return false;
    try {
      let template = this._audioCache.get(url);
      if (!template) {
        template = new Audio(url);
        template.preload = 'auto';
        this._audioCache.set(url, template);
      }
      const inst = template.cloneNode();
      inst.volume = Math.max(0.05, Math.min(1, (this.config.volume ?? 0.72) * volumeScale));
      inst.play().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  // ================= 1. 像素小人出现音效（支持外部音频或 3 款内置精选预设） =================
  playEntrance(routeType = 'front-runway', overridePreset = null) {
    const nowMs = performance.now();
    if (nowMs - this._lastSpawnTs < 110) return;
    this._lastSpawnTs = nowMs;

    if (!overridePreset && this._tryPlayCustomFile('spawn', 0.9)) return;
    if (!this._canPlay()) return;

    const preset =
      overridePreset ||
      (routeType === 'sky-beam' && this.config.spawnPreset === 'arcade-up'
        ? 'teleport-chime'
        : this.config.spawnPreset || 'arcade-up');

    const ctx = this.ctx;
    const t0 = ctx.currentTime;

    if (preset === 'teleport-chime') {
      // 光束科幻空降音：高频泛音滑落 + 清亮五度锁定音
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1180, t0);
      osc.frequency.exponentialRampToValueAtTime(440, t0 + 0.16);
      osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.30);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.linearRampToValueAtTime(this._gainValue(0.22), t0 + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.34);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.35);
    } else if (preset === 'fanfare-coin') {
      // 嘉年华金币欢呼音：经典双音金币 + 温暖三和弦尾音
      this._playNote(987.77, t0, 0.075, 'square', 0.14); // B5
      this._playNote(1318.51, t0 + 0.075, 0.24, 'triangle', 0.22); // E6
      this._playNote(659.25, t0 + 0.08, 0.22, 'sine', 0.12); // E5
    } else {
      // 默认 arcade-up：清脆阳光 C5-E5-G5-C6 像素上行琶音
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((freq, idx) => {
        this._playNote(freq, t0 + idx * 0.052, 0.11, idx === 3 ? 'triangle' : 'square', idx === 3 ? 0.20 : 0.12);
      });
    }
  }

  // ================= 2. 气泡音（头顶发言口号、戳一戳、偶遇对话时触发的圆润水滴啵啵音） =================
  playBubblePop(pitchScale = 1) {
    if (!this.config.bubbleSound) return;
    const nowMs = performance.now();
    if (nowMs - this._lastBubbleTs < 135) return;
    this._lastBubbleTs = nowMs;

    if (this._tryPlayCustomFile('bubble', 0.8)) return;
    if (!this._canPlay()) return;

    const ctx = this.ctx;
    const t0 = ctx.currentTime;
    const jitter = (0.94 + Math.random() * 0.14) * pitchScale;

    // 圆润水滴「啵~」主音（正弦波快速上滑）
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(340 * jitter, t0);
    osc.frequency.exponentialRampToValueAtTime(790 * jitter, t0 + 0.068);

    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.linearRampToValueAtTime(this._gainValue(0.24), t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.085);

    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.09);

    // 极轻木琴泛音点缀，提升大屏音响清透度
    this._playNote(1180 * jitter, t0 + 0.025, 0.045, 'triangle', 0.08);
  }

  // ================= 3. 动作与小人彩蛋音效 =================
  playJump(isBackflip = false) {
    if (!this._canPlay()) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(210, t0);
    osc.frequency.exponentialRampToValueAtTime(isBackflip ? 760 : 520, t0 + (isBackflip ? 0.18 : 0.12));
    gain.gain.setValueAtTime(this._gainValue(0.18), t0);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + (isBackflip ? 0.21 : 0.14));
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.22);
  }

  playLocateRadar() {
    if (!this._canPlay()) return;
    const t0 = this.ctx.currentTime;
    this._playNote(880, t0, 0.09, 'sine', 0.18);
    this._playNote(1318.5, t0 + 0.1, 0.18, 'triangle', 0.22);
  }

  playFirework() {
    if (!this._canPlay()) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime;
    // 升空哨音 + 绽放星光琶音
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(380, t0);
    osc.frequency.exponentialRampToValueAtTime(1240, t0 + 0.22);
    g.gain.setValueAtTime(this._gainValue(0.12), t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.24);
    osc.connect(g).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.25);

    [1046.5, 1318.5, 1567.98].forEach((f, i) => {
      this._playNote(f, t0 + 0.22 + i * 0.035, 0.14, 'triangle', 0.12);
    });
  }

  playCodingTick() {
    if (!this._canPlay()) return;
    const t0 = this.ctx.currentTime;
    this._playNote(660, t0, 0.04, 'square', 0.08);
    this._playNote(880, t0 + 0.055, 0.05, 'square', 0.09);
  }

  playEasterEgg(kind = 'super') {
    if (this._tryPlayCustomFile('easter', 0.9)) return;
    if (!this._canPlay()) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime;

    if (kind === 'qoduck') {
      // Qoduck 小倔鸭专属像素「嘎嘎~」欢快双音
      for (const offset of [0, 0.13]) {
        const osc = ctx.createOscillator();
        const filter = ctx.createBiquadFilter();
        const g = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(330, t0 + offset);
        osc.frequency.linearRampToValueAtTime(255, t0 + offset + 0.09);
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(920, t0 + offset);
        filter.Q.value = 3.2;
        g.gain.setValueAtTime(this._gainValue(0.22), t0 + offset);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + offset + 0.10);
        osc.connect(filter).connect(g).connect(ctx.destination);
        osc.start(t0 + offset);
        osc.stop(t0 + offset + 0.11);
      }
      this._playNote(1046.5, t0 + 0.27, 0.16, 'triangle', 0.18);
      return;
    }

    // 超级极客觉醒 / 全场彩蛋流星雨：阳光 8-bit 觉醒凯歌
    const melody = [523.25, 659.25, 783.99, 1046.5, 987.77, 1318.51];
    melody.forEach((f, idx) => {
      this._playNote(
        f,
        t0 + idx * 0.065,
        idx === melody.length - 1 ? 0.28 : 0.08,
        idx % 2 === 0 ? 'square' : 'triangle',
        0.16
      );
    });
  }

  playStadiumWave() {
    if (!this._canPlay()) return;
    const t0 = this.ctx.currentTime;
    [440, 554.37, 659.25, 880, 1108.73].forEach((f, i) => {
      this._playNote(f, t0 + i * 0.07, 0.22, 'triangle', 0.15);
    });
  }

  playUiTap() {
    const nowMs = performance.now();
    if (nowMs - this._lastStepTs < 45) return;
    this._lastStepTs = nowMs;
    if (!this._canPlay()) return;
    this._playNote(740, this.ctx.currentTime, 0.028, 'sine', 0.09);
  }

  _playNote(freq, startTime, duration, waveType = 'triangle', amp = 0.15) {
    const ctx = this.ctx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = waveType;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.linearRampToValueAtTime(this._gainValue(amp), startTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.01);
  }

  // ================= 4. 大会背景音乐（优先播放外部上传 BGM，未提供时支持轻电子像素律动兜底） =================
  _syncBgmPlayback() {
    const shouldPlay =
      !this.muted && this.config.enabled && this.config.bgmEnabled && this.unlocked && !document.hidden;

    if (!shouldPlay) {
      if (this._bgmAudio) this._bgmAudio.pause();
      this._stopSynthBgm();
      return;
    }

    const customBgm = this.config.customFiles?.bgm;
    if (customBgm) {
      this._stopSynthBgm();
      if (!this._bgmAudio || this._bgmAudio.src !== new URL(customBgm, window.location.origin).href) {
        if (this._bgmAudio) this._bgmAudio.pause();
        this._bgmAudio = new Audio(customBgm);
        this._bgmAudio.loop = true;
      }
      this._bgmAudio.volume = Math.max(0.05, Math.min(0.85, (this.config.volume ?? 0.72) * 0.36));
      this._bgmAudio.play().catch(() => {});
      return;
    }

    // 尚未上传外部音乐文件时，使用轻柔不抢戏的电音像素脉冲律动兜底
    if (this._bgmTimer) return;
    const scale = [261.63, 329.63, 392.0, 493.88, 523.25, 392.0, 329.63, 293.66];
    this._bgmTimer = setInterval(() => {
      if (!this._canPlay() || !this.config.bgmEnabled) return;
      const note = scale[this._bgmStep % scale.length];
      const t0 = this.ctx.currentTime;
      this._playNote(note, t0, 0.22, 'sine', 0.045);
      if (this._bgmStep % 4 === 0) {
        this._playNote(note / 2, t0, 0.36, 'triangle', 0.04);
      }
      this._bgmStep++;
    }, 260);
  }

  _stopSynthBgm() {
    if (this._bgmTimer) {
      clearInterval(this._bgmTimer);
      this._bgmTimer = null;
    }
  }
}
