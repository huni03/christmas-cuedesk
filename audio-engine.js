/* Live playback engine (HTMLAudioElement based)
 * - No Web Audio graph: avoids "timer moves but silent" when an AudioContext stays suspended
 * - Smooth fade in/out, BGM crossfade, start/end trimming, loop, anti-click pause
 * - setInterval ticker (keeps working when the browser window is in the background)
 */
(function (global) {
  'use strict';

  const TICK_MS = 40;

  function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
  }

  class AudioEngine {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.masterVolume = 1.0;
      this.bgmLiveVolume = 1.0;
      this.pauseFadeSec = 0.4;

      this.currentBgm = null;
      this.fadingVoices = new Set();
      this.activeSfx = new Map();
      this.voiceSeq = 1;
      this.objectUrls = new Map();
      this.timer = null;

      // Separate audition player for the rehearsal editor modal
      this.auditionAudio = null;
    }

    // Kept for API compatibility (no AudioContext needed any more)
    ensureContext() {}

    /* ---------- Blob URL registry ---------- */
    registerBlobUrl(key, blob) {
      this.revokeBlobUrl(key);
      const url = URL.createObjectURL(blob);
      this.objectUrls.set(key, url);
      return url;
    }

    getBlobUrl(key) {
      return this.objectUrls.get(key) || '';
    }

    revokeBlobUrl(key) {
      const existing = this.objectUrls.get(key);
      if (existing) {
        URL.revokeObjectURL(existing);
        this.objectUrls.delete(key);
      }
    }

    clearAllBlobUrls() {
      for (const url of this.objectUrls.values()) URL.revokeObjectURL(url);
      this.objectUrls.clear();
    }

    resolveCueSrc(cue) {
      if (!cue) return '';
      if (cue.audioKey && this.objectUrls.has(cue.audioKey)) return this.objectUrls.get(cue.audioKey);
      if (cue.audioUrl && cue.audioUrl.trim()) return cue.audioUrl.trim();
      return '';
    }

    /* ---------- Volume ---------- */
    setMasterVolume(vol) {
      this.masterVolume = clamp01(vol);
      this._applyAllVolumes();
    }

    setBgmLiveVolume(vol) {
      this.bgmLiveVolume = clamp01(vol);
      this._applyAllVolumes();
    }

    setPauseFadeSec(sec) {
      this.pauseFadeSec = Math.max(0, Math.min(5, Number(sec) || 0));
    }

    _applyVolume(v) {
      if (!v || v.destroyed) return;
      const curve = v.level * v.level; // smoother perceived fade than linear
      const live = v.kind === 'bgm' ? this.bgmLiveVolume : 1;
      try {
        v.audio.volume = clamp01(curve * v.baseVolume * live * this.masterVolume);
      } catch (e) {
        // ignore
      }
    }

    _allVoices() {
      const list = [];
      if (this.currentBgm) list.push(this.currentBgm);
      for (const v of this.fadingVoices) if (!list.includes(v)) list.push(v);
      for (const v of this.activeSfx.values()) if (!list.includes(v)) list.push(v);
      return list;
    }

    _applyAllVolumes() {
      for (const v of this._allVoices()) this._applyVolume(v);
    }

    _rampLevel(voice, target, durSec, onDone) {
      if (!voice || voice.destroyed) return;
      voice.ramp = null;
      const dur = Math.max(0, Number(durSec) || 0);
      if (dur <= 0.02) {
        voice.level = target;
        this._applyVolume(voice);
        if (onDone) onDone();
        return;
      }
      voice.ramp = { from: voice.level, to: target, start: performance.now(), dur: dur * 1000, onDone };
      this._startTicker();
    }

    /* ---------- Voice lifecycle ---------- */
    _createVoice(cue, src, kind) {
      const startTime = Math.max(0, Number(cue.startTime) || 0);
      const audio = new Audio();
      audio.preload = 'auto';
      // Media fragment (#t=) makes the browser start at the right spot without a click of sound from 0:00
      audio.src = startTime > 0 && !src.startsWith('data:') ? `${src}#t=${startTime}` : src;

      const voice = {
        id: this.voiceSeq++,
        kind,
        cueId: cue.id,
        cueTitle: cue.title,
        audio,
        baseVolume: clamp01(cue.volume ?? 1),
        level: 0,
        ramp: null,
        startTime,
        endTime:
          cue.endTime !== null && cue.endTime !== '' && cue.endTime !== undefined
            ? Math.max(0, Number(cue.endTime))
            : null,
        fadeIn: Math.max(0, Number(cue.fadeIn) || 0),
        fadeOut: Math.max(0, Number(cue.fadeOut) || 0),
        loop: Boolean(cue.loop),
        isPaused: false,
        isFadingOut: false,
        autoFadeTriggered: false,
        started: false,
        destroyed: false
      };
      this._applyVolume(voice);
      return voice;
    }

    _cleanupVoice(voice) {
      if (!voice || voice.destroyed) return;
      voice.destroyed = true;
      voice.ramp = null;
      try {
        voice.audio.pause();
        voice.audio.removeAttribute('src');
        voice.audio.load();
      } catch (e) {
        // ignore
      }
      this.fadingVoices.delete(voice);
      this.activeSfx.delete(voice.id);
      if (this.currentBgm === voice) this.currentBgm = null;
      this._emitState();
    }

    _fadeOutAndStop(voice, fadeSec, onDone) {
      if (!voice || voice.destroyed) return;
      voice.isFadingOut = true;
      this.fadingVoices.add(voice);

      // A paused voice is already silent: stop right away
      if (voice.isPaused || voice.audio.paused) {
        this._cleanupVoice(voice);
        if (onDone) onDone();
        return;
      }

      this._rampLevel(voice, 0, fadeSec, () => {
        this._cleanupVoice(voice);
        if (onDone) onDone();
      });
      this._emitState();
    }

    _reportPlayError(err, cue) {
      const name = err && err.name ? err.name : '';
      let msg;
      if (name === 'NotAllowedError') {
        msg = '브라우저가 소리 재생을 막았습니다. 페이지를 한 번 클릭한 뒤 다시 눌러주세요.';
      } else if (name === 'NotSupportedError') {
        msg = `"${cue.title}" 음원을 재생할 수 없습니다. (파일 경로/형식 확인)`;
      } else {
        msg = `"${cue.title}" 재생 실패${name ? ` (${name})` : ''}`;
      }
      if (this.cb.onError) this.cb.onError(msg);
    }

    _startVoice(voice, cue, opts) {
      const audio = voice.audio;

      const onPlaying = () => {
        if (voice.destroyed || voice.started) return;
        voice.started = true;
        // Fallback seek if the #t= fragment was ignored
        if (voice.startTime > 0 && audio.currentTime < voice.startTime - 0.3) {
          try {
            audio.currentTime = voice.startTime;
          } catch (e) {
            // ignore
          }
        }
        this._rampLevel(voice, 1, voice.fadeIn);
        this._emitState();
      };
      audio.addEventListener('playing', onPlaying);

      audio.addEventListener('ended', () => {
        if (voice.destroyed) return;
        if (voice.loop && !(opts && opts.noLoop)) {
          voice.autoFadeTriggered = false;
          try {
            audio.currentTime = voice.startTime;
          } catch (e) {
            // ignore
          }
          audio.play().catch(() => {});
        } else {
          this._cleanupVoice(voice);
        }
      });

      audio.addEventListener('error', () => {
        if (voice.destroyed) return;
        this._cleanupVoice(voice);
        if (this.cb.onError) this.cb.onError(`"${cue.title}" 음원 파일을 불러올 수 없습니다. (경로: ${cue.audioUrl || cue.fileName || '로컬 파일'})`);
      });

      // Call play() synchronously inside the click/keyboard handler (best for autoplay policy)
      let p;
      try {
        p = audio.play();
      } catch (err) {
        this._cleanupVoice(voice);
        this._reportPlayError(err, cue);
        return;
      }
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          if (voice.destroyed) return;
          console.warn('play() failed:', err);
          this._cleanupVoice(voice);
          this._reportPlayError(err, cue);
        });
      }

      this._startTicker();
      this._emitState();
    }

    /* ---------- Public playback API ---------- */
    playBgm(cue, options) {
      const opts = options || {};
      const src = this.resolveCueSrc(cue);
      if (!src) return { ok: false, reason: 'missing_audio' };

      if (this.currentBgm && !this.currentBgm.destroyed) {
        const old = this.currentBgm;
        this.currentBgm = null;
        if (opts.crossfade !== false) {
          this._fadeOutAndStop(old, old.fadeOut > 0 ? old.fadeOut : 1.5);
        } else {
          this._cleanupVoice(old);
        }
      }

      const voice = this._createVoice(cue, src, 'bgm');
      this.currentBgm = voice;
      this._startVoice(voice, cue, opts);
      return { ok: true };
    }

    playSfx(cue, options) {
      const opts = options || {};
      const src = this.resolveCueSrc(cue);
      if (!src) return { ok: false, reason: 'missing_audio' };

      if (cue.keepBgm === false && this.currentBgm) {
        this.fadeOutBgm(this.currentBgm.fadeOut || 1.5);
      }

      const voice = this._createVoice(cue, src, 'sfx');
      this.activeSfx.set(voice.id, voice);
      this._startVoice(voice, cue, opts);
      return { ok: true };
    }

    togglePauseBgm() {
      const v = this.currentBgm;
      if (!v || v.destroyed || v.isFadingOut) return;
      const fade = this.pauseFadeSec;

      if (!v.isPaused) {
        v.isPaused = true;
        this._rampLevel(v, 0, fade, () => {
          if (v.isPaused && !v.destroyed) v.audio.pause();
          this._emitState();
        });
      } else {
        v.isPaused = false;
        v.level = 0;
        this._applyVolume(v);
        v.audio.play().catch((err) => this._reportPlayError(err, { title: v.cueTitle }));
        this._rampLevel(v, 1, fade);
      }
      this._emitState();
    }

    fadeOutBgm(customSec) {
      const v = this.currentBgm;
      if (!v || v.destroyed) return false;
      const sec = customSec !== undefined && customSec !== null ? Number(customSec) : v.fadeOut || 2.0;
      this._fadeOutAndStop(v, sec);
      return true;
    }

    stopBgmNow() {
      if (this.currentBgm) this._cleanupVoice(this.currentBgm);
      for (const v of Array.from(this.fadingVoices)) {
        if (v.kind === 'bgm') this._cleanupVoice(v);
      }
      this._emitState();
    }

    stopAllSfx() {
      for (const v of Array.from(this.activeSfx.values())) this._cleanupVoice(v);
      this._emitState();
    }

    fadeOutAll(sec) {
      const d = sec !== undefined ? Number(sec) : 2.0;
      if (this.currentBgm) this._fadeOutAndStop(this.currentBgm, d);
      for (const v of Array.from(this.activeSfx.values())) this._fadeOutAndStop(v, Math.min(d, 1.5));
    }

    panicStopAll() {
      for (const v of this._allVoices()) this._cleanupVoice(v);
      this.currentBgm = null;
      this.stopAudition();
      this._emitState();
    }

    _cancelAutoFade(v) {
      if (v.isFadingOut && v.autoFadeTriggered) {
        v.isFadingOut = false;
        this.fadingVoices.delete(v);
        this._rampLevel(v, 1, 0.3);
      }
      v.autoFadeTriggered = false;
    }

    seekBgm(timeSec) {
      const v = this.currentBgm;
      if (!v || v.destroyed) return;
      const dur = Number.isFinite(v.audio.duration) ? v.audio.duration : 0;
      const t = Math.max(0, dur > 0 ? Math.min(dur - 0.05, timeSec) : timeSec);
      try {
        v.audio.currentTime = t;
      } catch (e) {
        // ignore
      }
      this._cancelAutoFade(v);
      this._emitState();
    }

    restartBgmToStart() {
      const v = this.currentBgm;
      if (!v || v.destroyed) return;
      try {
        v.audio.currentTime = v.startTime || 0;
      } catch (e) {
        // ignore
      }
      this._cancelAutoFade(v);
      if (v.isPaused) {
        this.togglePauseBgm();
      } else {
        v.audio.play().catch(() => {});
      }
      this._emitState();
    }

    /* ---------- Ticker: fades, end-time, auto fade-out ---------- */
    _startTicker() {
      if (this.timer !== null) return;
      this.timer = setInterval(() => this._tick(), TICK_MS);
    }

    _stopTicker() {
      if (this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }

    _tick() {
      const now = performance.now();
      const voices = this._allVoices();

      if (voices.length === 0) {
        this._stopTicker();
        this._emitState();
        return;
      }

      for (const v of voices) {
        if (v.destroyed) continue;

        // 1) volume ramps
        if (v.ramp) {
          const r = v.ramp;
          const p = Math.min(1, (now - r.start) / r.dur);
          v.level = r.from + (r.to - r.from) * p;
          this._applyVolume(v);
          if (p >= 1) {
            v.ramp = null;
            if (r.onDone) r.onDone();
            if (v.destroyed) continue;
          }
        }

        // 2) end time / auto fade
        if (!v.started || v.isPaused || v.isFadingOut) continue;
        const dur = Number.isFinite(v.audio.duration) ? v.audio.duration : 0;
        const effectiveEnd = v.endTime !== null ? (dur > 0 ? Math.min(v.endTime, dur) : v.endTime) : dur;
        if (effectiveEnd <= 0) continue;

        const t = v.audio.currentTime;
        if (v.endTime !== null && t >= effectiveEnd - 0.04) {
          if (v.loop) {
            try {
              v.audio.currentTime = v.startTime || 0;
            } catch (e) {
              // ignore
            }
            v.autoFadeTriggered = false;
          } else {
            this._cleanupVoice(v);
          }
        } else if (!v.loop && !v.autoFadeTriggered && v.fadeOut > 0.15) {
          const triggerAt = Math.max(v.startTime + 0.1, effectiveEnd - v.fadeOut);
          if (t >= triggerAt && effectiveEnd > v.startTime + 0.5) {
            v.autoFadeTriggered = true;
            this._fadeOutAndStop(v, Math.max(0.05, effectiveEnd - t));
          }
        }
      }

      this._emitState();
    }

    getSnapshot() {
      const b = this.currentBgm;
      let bgm = null;
      if (b && !b.destroyed) {
        const dur = Number.isFinite(b.audio.duration) ? b.audio.duration : 0;
        bgm = {
          cueId: b.cueId,
          title: b.cueTitle,
          currentTime: b.audio.currentTime || 0,
          duration: dur,
          startTime: b.startTime,
          endTime: b.endTime,
          fadeOut: b.fadeOut,
          isPaused: b.isPaused,
          isFadingOut: b.isFadingOut,
          loop: b.loop
        };
      }
      const sfxList = [];
      for (const v of this.activeSfx.values()) {
        if (!v.destroyed) sfxList.push({ id: v.id, cueId: v.cueId, title: v.cueTitle });
      }
      return { bgm, sfxList };
    }

    _emitState() {
      if (this.cb.onUpdate) this.cb.onUpdate(this.getSnapshot());
    }

    /* ---------- Audition helper ---------- */
    stopAudition() {
      if (this.auditionAudio) {
        this.auditionAudio.pause();
        this.auditionAudio.removeAttribute('src');
        this.auditionAudio = null;
      }
    }

    /* ---------- Speaker test ---------- */
    playTestTone() {
      // 0.6s 880Hz beep encoded as WAV, played through a plain <audio> element
      const sr = 22050;
      const len = Math.floor(sr * 0.6);
      const buffer = new ArrayBuffer(44 + len * 2);
      const view = new DataView(buffer);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); view.setUint32(4, 36 + len * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true);
      view.setUint16(34, 16, true); w(36, 'data'); view.setUint32(40, len * 2, true);
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const env = Math.min(1, t / 0.02) * Math.min(1, (0.6 - t) / 0.08);
        view.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 880 * t) * env * 0.5 * 0x7fff, true);
      }
      const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
      const a = new Audio(url);
      a.volume = clamp01(this.masterVolume);
      a.addEventListener('ended', () => URL.revokeObjectURL(url));
      return a.play();
    }
  }

  global.CueAudioEngine = AudioEngine;
})(window);
