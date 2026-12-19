/* Offline synthetic WAV generator for instant rehearsal testing */
(function (global) {
  'use strict';

  function writeString(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  function encodeWav(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);

    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(view, 36, 'data');
    view.setUint32(40, samples.length * 2, true);

    let idx = 44;
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(idx, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      idx += 2;
    }

    return new Blob([buffer], { type: 'audio/wav' });
  }

  function midiToFreq(m) {
    return 440 * Math.pow(2, (m - 69) / 12);
  }

  function createWarmPad(chords, chordDur, sampleRate) {
    const totalSec = chords.length * chordDur;
    const length = Math.floor(totalSec * sampleRate);
    const out = new Float32Array(length);

    for (let c = 0; c < chords.length; c++) {
      const notes = chords[c];
      const startIdx = Math.floor(c * chordDur * sampleRate);
      const chordLen = Math.floor(chordDur * sampleRate);
      for (let i = 0; i < chordLen; i++) {
        const t = i / sampleRate;
        const envIn = Math.min(1, t / 0.45);
        const envOut = Math.min(1, (chordDur - t) / 0.55);
        const env = Math.max(0, envIn * envOut);
        let sample = 0;
        for (let n = 0; n < notes.length; n++) {
          const f = midiToFreq(notes[n]);
          sample += Math.sin(2 * Math.PI * f * t) * 0.58;
          sample += Math.sin(2 * Math.PI * (f * 2) * t) * 0.12;
          // gentle bell shimmer on beat
          const pulse = Math.exp(-t * 1.4) * 0.08;
          sample += Math.sin(2 * Math.PI * (f * 3) * t) * pulse;
        }
        const pos = startIdx + i;
        if (pos < length) {
          out[pos] += (sample / notes.length) * env * 0.52;
        }
      }
    }
    return encodeWav(out, sampleRate);
  }

  function createFanfare(sampleRate) {
    const notes = [
      { m: 60, start: 0.0, dur: 0.18 },
      { m: 64, start: 0.14, dur: 0.18 },
      { m: 67, start: 0.28, dur: 0.2 },
      { m: 72, start: 0.44, dur: 0.95 },
      { m: 67, start: 0.44, dur: 0.95 },
      { m: 64, start: 0.44, dur: 0.95 }
    ];
    const totalSec = 1.8;
    const out = new Float32Array(Math.floor(totalSec * sampleRate));
    for (const note of notes) {
      const f = midiToFreq(note.m);
      const sIdx = Math.floor(note.start * sampleRate);
      const len = Math.floor(note.dur * sampleRate);
      for (let i = 0; i < len; i++) {
        const t = i / sampleRate;
        const env = Math.min(1, t / 0.02) * Math.exp(-t * 2.2);
        const val =
          Math.sin(2 * Math.PI * f * t) * 0.55 +
          Math.sin(2 * Math.PI * f * 2 * t) * 0.25 +
          Math.sin(2 * Math.PI * f * 3 * t) * 0.1;
        if (sIdx + i < out.length) out[sIdx + i] += val * env * 0.28;
      }
    }
    return encodeWav(out, sampleRate);
  }

  function createDoorBell(sampleRate) {
    const chimes = [
      { m: 76, start: 0.0, dur: 1.2 },
      { m: 72, start: 0.42, dur: 1.4 }
    ];
    const out = new Float32Array(Math.floor(2.0 * sampleRate));
    for (const c of chimes) {
      const f = midiToFreq(c.m);
      const sIdx = Math.floor(c.start * sampleRate);
      const len = Math.floor(c.dur * sampleRate);
      for (let i = 0; i < len; i++) {
        const t = i / sampleRate;
        const env = Math.min(1, t / 0.008) * Math.exp(-t * 3.1);
        const val = Math.sin(2 * Math.PI * f * t) * 0.7 + Math.sin(2 * Math.PI * f * 2.01 * t) * 0.22;
        if (sIdx + i < out.length) out[sIdx + i] += val * env * 0.48;
      }
    }
    return encodeWav(out, sampleRate);
  }

  function createDrumRollHit(sampleRate) {
    const totalSec = 2.1;
    const out = new Float32Array(Math.floor(totalSec * sampleRate));
    let seed = 1234567;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646 * 2 - 1;
    };
    for (let i = 0; i < out.length; i++) {
      const t = i / sampleRate;
      if (t < 1.35) {
        const build = Math.pow(t / 1.35, 1.8);
        const flutter = 0.65 + 0.35 * Math.sin(2 * Math.PI * 22 * t);
        out[i] = rand() * 0.24 * build * flutter;
      } else {
        const hitT = t - 1.35;
        const env = Math.exp(-hitT * 6.5);
        const boom = Math.sin(2 * Math.PI * (95 * Math.exp(-hitT * 4.5) + 45) * hitT);
        out[i] = (boom * 0.55 + rand() * 0.3) * env * 0.7;
      }
    }
    return encodeWav(out, sampleRate);
  }

  async function buildDemoPack() {
    const sr = 22050;
    const openingBlob = createWarmPad(
      [
        [60, 64, 67, 72], // C
        [57, 60, 64, 69], // Am
        [53, 57, 60, 65], // F
        [55, 59, 62, 67], // G
        [60, 64, 67, 72], // C
        [55, 59, 62, 67]  // G
      ],
      3.5,
      sr
    );

    const mysteryBlob = createWarmPad(
      [
        [50, 53, 57, 62], // Dm
        [48, 51, 55, 60], // Cm
        [46, 50, 53, 58], // Bb
        [45, 49, 52, 57], // A
        [50, 53, 57, 62]  // Dm
      ],
      3.6,
      sr
    );

    const fanfareBlob = createFanfare(sr);
    const bellBlob = createDoorBell(sr);
    const drumBlob = createDrumRollHit(sr);

    return {
      audioFiles: [
        { key: 'demo-opening', name: '[샘플] 오프닝_따뜻한배경.wav', blob: openingBlob, duration: 21.0 },
        { key: 'demo-mystery', name: '[샘플] 긴장_장면전환배경.wav', blob: mysteryBlob, duration: 18.0 },
        { key: 'demo-fanfare', name: '[샘플] 팡파르_축하.wav', blob: fanfareBlob, duration: 1.8 },
        { key: 'demo-bell', name: '[샘플] 딩동_등장알림.wav', blob: bellBlob, duration: 2.0 },
        { key: 'demo-drum', name: '[샘플] 두구두구_등장효과.wav', blob: drumBlob, duration: 2.1 }
      ],
      project: {
        title: '어린이부 연극 음향 큐 (샘플)',
        autoCrossfade: true,
        pauseFadeSec: 0.4,
        masterVolume: 1.0,
        cues: [
          {
            id: 'cue-demo-1',
            type: 'bgm',
            title: '오프닝 배경음악 (샘플)',
            note: '막 열리고 나레이터 인사할 때 재생 (테스트용 — 내 MP3로 교체하세요)',
            audioKey: 'demo-opening',
            fileName: '[샘플] 오프닝_따뜻한배경.wav',
            audioUrl: '',
            duration: 21.0,
            startTime: 0,
            endTime: null,
            fadeIn: 1.5,
            fadeOut: 2.5,
            volume: 0.9,
            loop: true,
            hotkey: '',
            pinPad: false,
            keepBgm: true,
            color: 'emerald'
          },
          {
            id: 'cue-demo-2',
            type: 'sfx',
            title: '딩동! 주인공 등장',
            note: '문 두드리는 동작 직후 재생',
            audioKey: 'demo-bell',
            fileName: '[샘플] 딩동_등장알림.wav',
            audioUrl: '',
            duration: 2.0,
            startTime: 0,
            endTime: null,
            fadeIn: 0,
            fadeOut: 0.2,
            volume: 1.0,
            loop: false,
            hotkey: '1',
            pinPad: true,
            keepBgm: true,
            color: 'blue'
          },
          {
            id: 'cue-demo-3',
            type: 'bgm',
            title: '긴장감 전환 BGM (5초부터 시작 예시)',
            note: '이전 BGM과 자동 크로스페이드되며 00:05부터 바로 재생됩니다',
            audioKey: 'demo-mystery',
            fileName: '[샘플] 긴장_장면전환배경.wav',
            audioUrl: '',
            duration: 18.0,
            startTime: 5,
            endTime: 16,
            fadeIn: 1.5,
            fadeOut: 2.0,
            volume: 0.95,
            loop: false,
            hotkey: '',
            pinPad: false,
            keepBgm: true,
            color: 'rose'
          },
          {
            id: 'cue-demo-4',
            type: 'sfx',
            title: '두구두구! 깜짝 발표',
            note: '정답 발표 / 반전 대사 직전 효과음',
            audioKey: 'demo-drum',
            fileName: '[샘플] 두구두구_등장효과.wav',
            audioUrl: '',
            duration: 2.1,
            startTime: 0,
            endTime: null,
            fadeIn: 0,
            fadeOut: 0.1,
            volume: 1.0,
            loop: false,
            hotkey: '2',
            pinPad: true,
            keepBgm: true,
            color: 'amber'
          },
          {
            id: 'cue-demo-5',
            type: 'stop',
            title: 'BGM 페이드 아웃 정지',
            note: '조용히 대사만 들리게 할 때 사용',
            audioKey: '',
            fileName: '',
            audioUrl: '',
            duration: 0,
            startTime: 0,
            endTime: null,
            fadeIn: 0,
            fadeOut: 3.0,
            volume: 1.0,
            loop: false,
            hotkey: '',
            pinPad: false,
            keepBgm: true,
            color: 'amber'
          },
          {
            id: 'cue-demo-6',
            type: 'sfx',
            title: '팡파르! 엔딩 인사',
            note: '아이들 다 같이 인사할 때 축하 팡파르',
            audioKey: 'demo-fanfare',
            fileName: '[샘플] 팡파르_축하.wav',
            audioUrl: '',
            duration: 1.8,
            startTime: 0,
            endTime: null,
            fadeIn: 0,
            fadeOut: 0.3,
            volume: 1.0,
            loop: false,
            hotkey: '3',
            pinPad: true,
            keepBgm: true,
            color: 'violet'
          }
        ]
      }
    };
  }

  global.CueDemoAudio = { buildDemoPack };
})(window);
