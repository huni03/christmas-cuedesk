/* CueDesk - Stage Sound Cue Console Main Controller */
(function () {
  'use strict';

  const STORAGE = window.CueStorage;
  const DEMO = window.CueDemoAudio;
  const PRESET = window.CueScriptPreset;

  const state = {
    mode: 'show', // 'show' | 'edit'
    project: {
      title: '어린이부 연극 음향 큐',
      autoCrossfade: true,
      pauseFadeSec: 0.4,
      masterVolume: 1.0,
      cues: []
    },
    standbyIndex: 0,
    completedCueIds: new Set(),
    editingCueId: null,
    editingTempAudio: null, // { key, name, blob, duration, isNewBlob }
    editingUrlApplied: '',
    draggingCueId: null,
    audioSnap: { bgm: null, sfxList: [] },
    seekDragging: false,
    auditionDragging: false,
    availableKeys: new Set(),
    quickAttachCueId: null,
    activeAct: '1' // '1' | '2' | '3' | '4' | '1-2' | '3-4' | 'other' | 'all'
  };

  let engine = null;
  let saveTimer = null;

  /* ==================== Helpers ==================== */
  function $(id) {
    return document.getElementById(id);
  }

  function genId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  function formatTime(sec, withTenths = true) {
    const s = Math.max(0, Number(sec) || 0);
    const mins = Math.floor(s / 60);
    const rem = s - mins * 60;
    const whole = Math.floor(rem);
    const tenths = Math.floor((rem - whole) * 10);
    const mm = String(mins).padStart(2, '0');
    const ss = String(whole).padStart(2, '0');
    return withTenths ? `${mm}:${ss}.${tenths}` : `${mm}:${ss}`;
  }

  function formatTimeShort(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const rounded = Math.round(s * 10) / 10;
    const hasFrac = Math.abs(rounded - Math.round(rounded)) > 0.01;
    return formatTime(rounded, hasFrac);
  }

  // Accepts "1:30", "01:30.5", "1:02:03", "90", "90.5"
  function parseTimeInput(str) {
    const raw = String(str ?? '').trim();
    if (!raw) return null;
    if (/^\d+(\.\d+)?$/.test(raw)) {
      return Math.max(0, parseFloat(raw));
    }
    const parts = raw.split(':').map((p) => p.trim());
    if (parts.some((p) => p === '' || isNaN(Number(p)))) return NaN;
    if (parts.length === 2) {
      return Math.max(0, Number(parts[0]) * 60 + Number(parts[1]));
    }
    if (parts.length === 3) {
      return Math.max(0, Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]));
    }
    return NaN;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg, kind = 'ok') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 2800);
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      STORAGE.saveProject(state.project).catch((e) => console.warn('Save failed:', e));
    }, 120);
  }

  function isCueAudioReady(cue) {
    if (cue.type === 'stop') return true;
    if (cue.audioKey && state.availableKeys.has(cue.audioKey)) return true;
    if (cue.audioUrl && cue.audioUrl.trim()) return true;
    return false;
  }

  function probeDurationFromSrc(src) {
    return new Promise((resolve) => {
      const a = new Audio();
      a.preload = 'metadata';
      const cleanup = () => {
        a.removeAttribute('src');
        a.load();
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(0);
      }, 4000);
      a.addEventListener('loadedmetadata', () => {
        clearTimeout(timer);
        const dur = Number.isFinite(a.duration) ? a.duration : 0;
        cleanup();
        resolve(dur);
      }, { once: true });
      a.addEventListener('error', () => {
        clearTimeout(timer);
        cleanup();
        resolve(0);
      }, { once: true });
      a.src = src;
    });
  }

  async function hydrateAudioUrls() {
    engine.clearAllBlobUrls();
    state.availableKeys.clear();
    const keys = await STORAGE.listAudioKeys();
    for (const key of keys) {
      const rec = await STORAGE.getAudioFile(key);
      if (rec && rec.blob) {
        engine.registerBlobUrl(key, rec.blob);
        state.availableKeys.add(key);
      }
    }
  }

  /* ==================== Init ==================== */
  async function init() {
    engine = new window.CueAudioEngine({
      onUpdate: (snap) => {
        state.audioSnap = snap;
        renderDeck();
        syncPlayingHighlights();
      },
      onError: (msg) => toast(msg, 'err')
    });

    bindEvents();
    bindDownloader();
    initStickyDeckOffset();
    registerServiceWorker();
    updateOfflineBadge();

    let saved = await STORAGE.loadProject();
    const isUntouchedDemo = saved &&
      saved.title === '어린이부 연극 음향 큐 (샘플)' &&
      Array.isArray(saved.cues) &&
      saved.cues.length > 0 &&
      saved.cues.every((c) => String(c.id || '').startsWith('cue-demo-'));

    if (!saved || isUntouchedDemo) {
      if (PRESET && PRESET.getChristmasPreset) {
        await loadChristmasPreset(false);
        if (isUntouchedDemo) {
          toast('크리스마스 사건파일 28개 큐 리스트를 기본으로 불러왔습니다!');
        }
      } else {
        await loadDemoPack(false);
      }
    } else {
      state.project = normalizeProject(saved);
      // Fill bundled ./audio/*.mp3 links into matching preset cues that are still unlinked
      let autoLinked = 0;
      if (PRESET && PRESET.getChristmasPreset) {
        const presetMap = new Map(
          PRESET.getChristmasPreset().cues
            .filter((c) => c.audioUrl)
            .map((c) => [c.id, c])
        );
        for (const cue of state.project.cues) {
          if (!cue.audioKey && !cue.audioUrl && presetMap.has(cue.id)) {
            const p = presetMap.get(cue.id);
            cue.audioUrl = p.audioUrl;
            cue.fileName = p.fileName || p.audioUrl.split('/').pop();
            if (p.audioUrl.includes('/bgm_')) {
              // Downloaded section files: take the preset timing (usually 0:00, or a "continue" point)
              cue.startTime = Math.max(0, Number(p.startTime) || 0);
              cue.endTime = p.endTime !== null && p.endTime !== undefined && p.endTime !== '' ? Number(p.endTime) : null;
              cue.duration = Number(p.duration) || cue.duration || 0;
              cue.sourceUrl = p.sourceUrl || cue.sourceUrl || '';
              cue.sourceStart = p.sourceStart || cue.sourceStart || '';
              cue.sourceEnd = p.sourceEnd || cue.sourceEnd || '';
            }
            autoLinked++;
          }
        }
        if (autoLinked > 0) {
          await STORAGE.saveProject(state.project);
        }
      }
      await hydrateAudioUrls();
      applySettingsToUI();
      renderAll();
      if (autoLinked > 0) {
        toast(`폴더의 음원 ${autoLinked}개를 자동으로 연결했습니다!`);
      }
    }

    setTimeout(warmOfflineAudio, 3000);
  }

  function normalizeProject(p) {
    return {
      title: p.title || '어린이부 연극 음향 큐',
      autoCrossfade: p.autoCrossfade !== false,
      pauseFadeSec: Number.isFinite(Number(p.pauseFadeSec)) ? Number(p.pauseFadeSec) : 0.4,
      masterVolume: Number.isFinite(Number(p.masterVolume)) ? Number(p.masterVolume) : 1.0,
      cues: Array.isArray(p.cues) ? p.cues.map((c) => ({
        id: c.id || genId('cue'),
        type: ['bgm', 'sfx', 'stop'].includes(c.type) ? c.type : 'bgm',
        title: c.title || '새 큐',
        note: c.note || '',
        audioKey: c.audioKey || '',
        fileName: c.fileName || '',
        audioUrl: c.audioUrl || '',
        duration: Number(c.duration) || 0,
        startTime: Math.max(0, Number(c.startTime) || 0),
        endTime: c.endTime !== null && c.endTime !== undefined && c.endTime !== '' ? Number(c.endTime) : null,
        fadeIn: Math.max(0, Number(c.fadeIn) || 0),
        fadeOut: Math.max(0, Number(c.fadeOut) || 0),
        volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : 1.0,
        loop: Boolean(c.loop),
        hotkey: c.hotkey ? String(c.hotkey) : '',
        pinPad: Boolean(c.pinPad),
        keepBgm: c.keepBgm !== false,
        color: c.color || (c.type === 'sfx' ? 'violet' : c.type === 'stop' ? 'amber' : 'blue'),
        sourceUrl: c.sourceUrl || '',
        sourceStart: c.sourceStart || '',
        sourceEnd: c.sourceEnd || ''
      })) : []
    };
  }

  async function loadChristmasPreset(showToast = true) {
    engine.panicStopAll();
    await STORAGE.clearAllAudioFiles();
    engine.clearAllBlobUrls();
    state.availableKeys.clear();
    state.project = normalizeProject(PRESET.getChristmasPreset());
    state.standbyIndex = 0;
    state.completedCueIds.clear();
    await STORAGE.saveProject(state.project);
    applySettingsToUI();
    renderAll();
    if (showToast) toast('크리스마스 사건파일 28개 큐 리스트를 불러왔습니다! 리허설 편집에서 음원 파일을 연결하세요.');
  }

  async function handleQuickAttach(cueId, file) {
    const cue = state.project.cues.find((c) => c.id === cueId);
    if (!cue || !file) return;

    const oldKey = cue.audioKey;
    const key = genId('aud');
    const previewUrl = URL.createObjectURL(file);
    const dur = await probeDurationFromSrc(previewUrl);
    URL.revokeObjectURL(previewUrl);

    await STORAGE.saveAudioFile(key, {
      name: file.name,
      type: file.type || 'audio/mpeg',
      blob: file,
      duration: dur
    });
    engine.registerBlobUrl(key, file);
    state.availableKeys.add(key);

    cue.audioKey = key;
    cue.fileName = file.name;
    cue.audioUrl = '';
    cue.duration = dur;

    if (oldKey && !state.project.cues.some((c) => c.audioKey === oldKey)) {
      engine.revokeBlobUrl(oldKey);
      state.availableKeys.delete(oldKey);
      await STORAGE.deleteAudioFile(oldKey);
    }

    scheduleSave();
    renderAll();
    toast(`"${cue.title}"에 ${file.name} 연결 완료!`);
  }

  async function loadDemoPack(showToast = true) {
    engine.panicStopAll();
    const pack = await DEMO.buildDemoPack();
    await STORAGE.clearAllAudioFiles();
    for (const f of pack.audioFiles) {
      await STORAGE.saveAudioFile(f.key, {
        name: f.name,
        type: f.blob.type,
        blob: f.blob,
        duration: f.duration
      });
    }
    state.project = normalizeProject(pack.project);
    state.standbyIndex = 0;
    state.completedCueIds.clear();
    await STORAGE.saveProject(state.project);
    await hydrateAudioUrls();
    applySettingsToUI();
    renderAll();
    if (showToast) toast('샘플 연극 큐 6개를 불러왔습니다. 바로 GO를 눌러보세요!');
  }

  function applySettingsToUI() {
    $('projectTitleDisplay').textContent = state.project.title;
    $('projectTitleInput').value = state.project.title;
    $('autoCrossfadeToggle').checked = state.project.autoCrossfade;
    $('pauseFadeInput').value = state.project.pauseFadeSec;
    const mv = Math.min(100, Math.round(state.project.masterVolume * 100));
    $('masterVolume').value = mv;
    $('masterVolumeText').textContent = `${mv}%`;
    engine.setMasterVolume(state.project.masterVolume);
    engine.setPauseFadeSec(state.project.pauseFadeSec);
  }

  /* ==================== Act Grouping & Sticky Offset ==================== */
  function getCueAct(cue) {
    const t = String((cue && cue.title) || '');
    if (/^\s*\[?\s*1막/.test(t)) return '1';
    if (/^\s*\[?\s*2막/.test(t)) return '2';
    if (/^\s*\[?\s*3막/.test(t)) return '3';
    if (/^\s*\[?\s*(4막|피날레)/.test(t)) return '4';
    return 'other';
  }

  function cueMatchesActFilter(cue, filter) {
    if (!filter || filter === 'all') return true;
    const act = getCueAct(cue);
    if (filter === '1-2') return act === '1' || act === '2';
    if (filter === '3-4') return act === '3' || act === '4';
    return act === filter;
  }

  function hasActStructure() {
    const acts = new Set(state.project.cues.map(getCueAct).filter((a) => a !== 'other'));
    return acts.size >= 2;
  }

  function ensureActMatchesStandby() {
    if (!hasActStructure()) {
      state.activeAct = 'all';
      return;
    }
    const cue = state.project.cues[state.standbyIndex];
    if (!cue) return;
    if (cueMatchesActFilter(cue, state.activeAct)) return;
    const targetAct = getCueAct(cue);
    if (state.activeAct === '1-2' || state.activeAct === '3-4') {
      state.activeAct = (targetAct === '1' || targetAct === '2') ? '1-2' : (targetAct === '3' || targetAct === '4') ? '3-4' : 'all';
    } else {
      state.activeAct = targetAct;
    }
  }

  function renderActTabs() {
    const bar = $('actTabs');
    if (!bar) return;
    const cues = state.project.cues;
    if (!hasActStructure()) {
      bar.hidden = true;
      state.activeAct = 'all';
      return;
    }
    bar.hidden = false;

    const counts = { '1': 0, '2': 0, '3': 0, '4': 0, other: 0 };
    for (const c of cues) counts[getCueAct(c)]++;

    const standbyCue = state.mode === 'show' ? cues[state.standbyIndex] : null;
    const standbyAct = standbyCue ? getCueAct(standbyCue) : null;

    const tabs = [];
    if (counts['1'] > 0) tabs.push({ id: '1', label: '1막', count: counts['1'] });
    if (counts['2'] > 0) tabs.push({ id: '2', label: '2막', count: counts['2'] });
    if (counts['3'] > 0) tabs.push({ id: '3', label: '3막', count: counts['3'] });
    if (counts['4'] > 0) tabs.push({ id: '4', label: '4막', count: counts['4'] });
    if (counts.other > 0) tabs.push({ id: 'other', label: '기타', count: counts.other });

    const pairTabs = [];
    if (counts['1'] > 0 && counts['2'] > 0) pairTabs.push({ id: '1-2', label: '1~2막', count: counts['1'] + counts['2'] });
    if (counts['3'] > 0 && counts['4'] > 0) pairTabs.push({ id: '3-4', label: '3~4막', count: counts['3'] + counts['4'] });
    pairTabs.push({ id: 'all', label: '전체', count: cues.length });

    const validIds = new Set([...tabs, ...pairTabs].map((t) => t.id));
    if (!validIds.has(state.activeAct)) {
      state.activeAct = tabs.length ? tabs[0].id : 'all';
    }

    const renderBtn = (t) => {
      const isActive = state.activeAct === t.id;
      const hasStandby = standbyAct && t.id !== 'all' && (
        t.id === standbyAct ||
        (t.id === '1-2' && (standbyAct === '1' || standbyAct === '2')) ||
        (t.id === '3-4' && (standbyAct === '3' || standbyAct === '4'))
      );
      return `<button class="act-tab ${isActive ? 'active' : ''}" role="tab" aria-selected="${isActive}" data-act="${t.id}">
        ${hasStandby && !isActive ? '<span class="tab-dot" title="다음 대기 큐 있음"></span>' : ''}
        <span>${t.label}</span>
        <span class="tab-count">${t.count}</span>
      </button>`;
    };

    bar.innerHTML = tabs.map(renderBtn).join('') +
      '<span class="act-tab-sep" aria-hidden="true"></span>' +
      pairTabs.map(renderBtn).join('');
  }

  function initStickyDeckOffset() {
    const deck = document.querySelector('.now-playing-deck');
    if (!deck) return;
    const sync = () => {
      document.documentElement.style.setProperty('--deck-offset', `${deck.offsetHeight + 18}px`);
    };
    sync();
    if ('ResizeObserver' in window) {
      new ResizeObserver(sync).observe(deck);
    } else {
      window.addEventListener('resize', sync);
    }
  }

  /* ==================== Mode & Rendering ==================== */
  function setMode(mode) {
    state.mode = mode === 'edit' ? 'edit' : 'show';
    document.body.dataset.mode = state.mode;
    $('showModeBtn').classList.toggle('active', state.mode === 'show');
    $('editModeBtn').classList.toggle('active', state.mode === 'edit');
    $('showModeBtn').setAttribute('aria-selected', String(state.mode === 'show'));
    $('editModeBtn').setAttribute('aria-selected', String(state.mode === 'edit'));
    renderActTabs();
    renderCueList();
  }

  function renderAll() {
    if (state.standbyIndex >= state.project.cues.length) {
      state.standbyIndex = Math.max(0, state.project.cues.length - 1);
    }
    $('projectTitleDisplay').textContent = state.project.title;
    renderActTabs();
    renderCueList();
    renderSfxPad();
    renderStandbyCard();
    renderDeck();
  }

  function renderCueList() {
    const list = $('cueList');
    const empty = $('cueEmptyState');
    const cues = state.project.cues;

    if (cues.length === 0) {
      list.innerHTML = '';
      empty.hidden = false;
      return;
    }
    empty.hidden = true;

    const playingBgmId = state.audioSnap.bgm ? state.audioSnap.bgm.cueId : null;
    const playingSfxIds = new Set(state.audioSnap.sfxList.map((s) => s.cueId));
    const isEdit = state.mode === 'edit';

    const visibleItems = cues
      .map((cue, idx) => ({ cue, idx }))
      .filter(({ cue }) => cueMatchesActFilter(cue, state.activeAct));

    $('cueCountBadge').textContent = state.activeAct === 'all' || !hasActStructure()
      ? `${cues.length}개`
      : `${visibleItems.length} / ${cues.length}개`;

    list.innerHTML = visibleItems.map(({ cue, idx }) => {
      const isPlaying = cue.id === playingBgmId || playingSfxIds.has(cue.id);
      const isStandby = idx === state.standbyIndex && state.mode === 'show';
      const isDone = state.completedCueIds.has(cue.id) && !isPlaying && !isStandby;
      const ready = isCueAudioReady(cue);

      const typeLabel = cue.type === 'bgm' ? 'BGM' : cue.type === 'sfx' ? 'SFX' : '정지';
      const typeClass = `type-${cue.type}`;

      const chips = [];
      if (cue.type !== 'stop') {
        const startStr = formatTimeShort(cue.startTime);
        const endStr = cue.endTime !== null ? formatTimeShort(cue.endTime) : (cue.duration > 0 ? formatTimeShort(cue.duration) : '끝');
        if (cue.startTime > 0 || cue.endTime !== null) {
          chips.push(`<span class="meta-chip time">⏱ ${startStr} → ${endStr}</span>`);
        } else if (cue.duration > 0) {
          chips.push(`<span class="meta-chip">⏱ ${formatTimeShort(cue.duration)}</span>`);
        }
        if (cue.fadeIn > 0 || cue.fadeOut > 0) {
          chips.push(`<span class="meta-chip fade">Fade ${cue.fadeIn}s / ${cue.fadeOut}s</span>`);
        }
        chips.push(`<span class="meta-chip">🔊 ${Math.round(cue.volume * 100)}%</span>`);
        if (cue.loop) chips.push(`<span class="meta-chip">🔁 반복</span>`);
        if (cue.hotkey) chips.push(`<span class="meta-chip hotkey">키 ${escapeHtml(cue.hotkey)}</span>`);
        if (!ready) chips.push(`<span class="meta-chip missing">⚠ 음원 미연결</span>`);
      } else {
        chips.push(`<span class="meta-chip fade">BGM 페이드 아웃 ${cue.fadeOut || 2.5}초</span>`);
      }

      const stateTag = isPlaying
        ? '<span class="cue-state-tag playing">PLAY</span>'
        : isStandby
          ? '<span class="cue-state-tag standby">NEXT</span>'
          : '';

      const playLabel = cue.type === 'stop' ? '🌅 정지' : '▶ 재생';
      const cardClasses = [
        'cue-card',
        isPlaying ? 'is-playing' : '',
        isStandby ? 'is-standby' : '',
        isDone ? 'is-done' : ''
      ].filter(Boolean).join(' ');

      const attachBtn = isEdit && !ready && cue.type !== 'stop'
        ? `<button class="btn cue-attach-btn" data-action="attach" data-id="${cue.id}" title="내 PC에서 음원 파일 바로 연결">📁 파일</button>`
        : '';

      const editControls = isEdit
        ? `
          ${attachBtn}
          <button class="icon-btn" data-action="up" data-idx="${idx}" title="위로 이동" ${idx === 0 ? 'disabled' : ''}>▲</button>
          <button class="icon-btn" data-action="down" data-idx="${idx}" title="아래로 이동" ${idx === cues.length - 1 ? 'disabled' : ''}>▼</button>
          <button class="icon-btn" data-action="edit" data-id="${cue.id}" title="편집">✎</button>
          <button class="icon-btn" data-action="dup" data-id="${cue.id}" title="복제">⧉</button>
          <button class="icon-btn danger" data-action="del" data-id="${cue.id}" title="삭제">✕</button>
        `
        : `
          <button class="icon-btn" data-action="standby" data-idx="${idx}" title="여기를 다음 대기로 지정">◎</button>
        `;

      return `
        <div class="${cardClasses}" data-id="${cue.id}" data-idx="${idx}" data-color="${escapeHtml(cue.color)}" role="listitem" ${isEdit ? 'draggable="true"' : ''}>
          ${isEdit ? `<div class="drag-handle" title="드래그하여 순서 변경">⠿</div>` : ''}
          <div class="cue-num-col">
            <span class="cue-num">#${String(idx + 1).padStart(2, '0')}</span>
            ${stateTag}
          </div>
          <div class="cue-main" data-action="${isEdit ? 'edit' : 'standby'}" data-id="${cue.id}" data-idx="${idx}">
            <div class="cue-title-row">
              <span class="cue-type-badge ${typeClass}">${typeLabel}</span>
              <span class="cue-title">${escapeHtml(cue.title)}</span>
            </div>
            ${cue.note ? `<div class="cue-note" title="${escapeHtml(cue.note)}">${escapeHtml(cue.note)}</div>` : ''}
            <div class="cue-meta-row">${chips.join('')}</div>
          </div>
          <div class="cue-actions">
            <button class="btn ${cue.type === 'stop' ? 'btn-amber-outline' : 'btn-primary'} btn-compact cue-play-btn" data-action="play" data-idx="${idx}">
              ${playLabel}
            </button>
            ${editControls}
          </div>
        </div>
      `;
    }).join('');
  }

  function syncPlayingHighlights() {
    const playingBgmId = state.audioSnap.bgm ? state.audioSnap.bgm.cueId : null;
    const playingSfxIds = new Set(state.audioSnap.sfxList.map((s) => s.cueId));

    document.querySelectorAll('#cueList .cue-card').forEach((card) => {
      const id = card.dataset.id;
      const isPlaying = id === playingBgmId || playingSfxIds.has(id);
      card.classList.toggle('is-playing', isPlaying);
    });

    document.querySelectorAll('#sfxPadGrid .sfx-pad-btn').forEach((btn) => {
      btn.classList.toggle('playing', playingSfxIds.has(btn.dataset.id));
    });
  }

  function renderSfxPad() {
    const grid = $('sfxPadGrid');
    const padCues = state.project.cues
      .filter((c) => c.type !== 'stop' && (c.pinPad || c.hotkey))
      .slice()
      .sort((a, b) => {
        const ha = a.hotkey ? Number(a.hotkey) : 999;
        const hb = b.hotkey ? Number(b.hotkey) : 999;
        return ha - hb;
      });
    const playingSfxIds = new Set(state.audioSnap.sfxList.map((s) => s.cueId));

    if (padCues.length === 0) {
      grid.innerHTML = `<div class="pad-empty">리허설 편집 모드에서 효과음의<br><strong>단축키(1~9)</strong> 또는 <strong>패드에 고정</strong>을 켜면 여기에 나타납니다.</div>`;
      return;
    }

    grid.innerHTML = padCues.map((cue) => {
      const ready = isCueAudioReady(cue);
      const isPlaying = playingSfxIds.has(cue.id);
      return `
        <button class="sfx-pad-btn ${isPlaying ? 'playing' : ''} ${ready ? '' : 'missing'}" data-id="${cue.id}" data-color="${escapeHtml(cue.color)}" title="${escapeHtml(cue.note || cue.title)}">
          <div class="pad-top">
            <span>${cue.type.toUpperCase()}</span>
            ${cue.hotkey ? `<span class="kbd">${escapeHtml(cue.hotkey)}</span>` : ''}
          </div>
          <div class="pad-title">${escapeHtml(cue.title)}</div>
        </button>
      `;
    }).join('');
  }

  function renderStandbyCard() {
    const cues = state.project.cues;
    const cue = cues[state.standbyIndex];
    const goHint = $('goNextHint');
    const btnGoNext = $('btnGoNext');
    const btnBigGo = $('btnBigGo');

    if (!cue) {
      $('standbyTitle').textContent = '다음 대기 큐 없음';
      $('standbyNote').textContent = '리허설 편집 모드에서 큐를 추가하세요.';
      $('standbyMeta').textContent = '';
      goHint.textContent = '없음';
      btnGoNext.disabled = true;
      btnBigGo.disabled = true;
      return;
    }

    btnGoNext.disabled = false;
    btnBigGo.disabled = false;
    const num = `#${String(state.standbyIndex + 1).padStart(2, '0')}`;
    $('standbyTitle').textContent = `${num} ${cue.title}`;
    $('standbyNote').textContent = cue.note || (cue.type === 'stop' ? `현재 BGM을 ${cue.fadeOut || 2.5}초간 페이드 아웃` : '클릭 또는 Space바로 실행');

    if (cue.type === 'stop') {
      $('standbyMeta').textContent = `페이드 아웃 ${cue.fadeOut || 2.5}초`;
    } else {
      const ready = isCueAudioReady(cue) ? '' : ' · ⚠ 음원 미연결';
      const range = `시작 ${formatTimeShort(cue.startTime)}${cue.endTime !== null ? ` ~ ${formatTimeShort(cue.endTime)}` : ''}`;
      $('standbyMeta').textContent = `${range} · In ${cue.fadeIn}s / Out ${cue.fadeOut}s${ready}`;
    }
    goHint.textContent = `${num} ${cue.title}`;
  }

  function renderDeck() {
    const bgm = state.audioSnap.bgm;
    const deck = document.querySelector('.now-playing-deck');
    const badge = $('bgmStateBadge');
    const titleEl = $('bgmNowTitle');
    const curEl = $('bgmCurrentTime');
    const endEl = $('bgmEndTime');
    const remEl = $('bgmRemaining');
    const seekBar = $('bgmSeekBar');
    const startMarker = $('bgmStartMarker');
    const endMarker = $('bgmEndMarker');

    const btnRestart = $('btnBgmRestart');
    const btnPause = $('btnBgmPause');
    const btnFade = $('btnBgmFadeStop');
    const btnStop = $('btnBgmStopNow');

    // Active SFX chips
    const sfxStrip = $('activeSfxStrip');
    sfxStrip.innerHTML = state.audioSnap.sfxList
      .map((s) => `<span class="active-sfx-chip">🔊 ${escapeHtml(s.title)}</span>`)
      .join('');

    deck.classList.remove('playing', 'paused', 'fading');
    badge.classList.remove('idle', 'playing', 'paused', 'fading');

    if (!bgm) {
      badge.classList.add('idle');
      badge.textContent = '대기 중';
      titleEl.textContent = '재생 중인 배경음악이 없습니다';
      curEl.textContent = '00:00.0';
      endEl.textContent = '00:00.0';
      remEl.textContent = '';
      seekBar.disabled = true;
      seekBar.value = 0;
      startMarker.hidden = true;
      endMarker.hidden = true;
      btnRestart.disabled = true;
      btnPause.disabled = true;
      btnPause.textContent = '⏸ 일시정지';
      btnFade.disabled = true;
      btnStop.disabled = true;
      return;
    }

    if (bgm.isFadingOut) {
      deck.classList.add('fading');
      badge.classList.add('fading');
      badge.textContent = '페이드 아웃 중';
    } else if (bgm.isPaused) {
      deck.classList.add('paused');
      badge.classList.add('paused');
      badge.textContent = '일시정지';
    } else {
      deck.classList.add('playing');
      badge.classList.add('playing');
      badge.textContent = bgm.loop ? '재생 중 (반복)' : '재생 중';
    }

    titleEl.textContent = bgm.title;
    const dur = bgm.duration || 0;
    const effEnd = bgm.endTime !== null && dur > 0 ? Math.min(bgm.endTime, dur) : (bgm.endTime || dur);
    curEl.textContent = formatTime(bgm.currentTime);
    endEl.textContent = formatTime(effEnd);
    const remaining = Math.max(0, effEnd - bgm.currentTime);
    remEl.textContent = effEnd > 0 ? `(-${formatTime(remaining, false)})` : '';

    seekBar.disabled = dur <= 0;
    if (dur > 0 && !state.seekDragging) {
      seekBar.max = dur;
      seekBar.value = Math.min(dur, bgm.currentTime);
    }

    if (dur > 0 && bgm.startTime > 0) {
      startMarker.hidden = false;
      startMarker.style.left = `${Math.min(100, (bgm.startTime / dur) * 100)}%`;
    } else {
      startMarker.hidden = true;
    }

    if (dur > 0 && bgm.endTime !== null && bgm.endTime < dur) {
      endMarker.hidden = false;
      endMarker.style.left = `${Math.min(100, (bgm.endTime / dur) * 100)}%`;
    } else {
      endMarker.hidden = true;
    }

    btnRestart.disabled = false;
    btnPause.disabled = bgm.isFadingOut;
    btnPause.textContent = bgm.isPaused ? '▶ 재개' : '⏸ 일시정지';
    btnFade.disabled = bgm.isFadingOut;
    btnStop.disabled = false;
  }

  /* ==================== Playback Actions ==================== */
  function triggerCueByIndex(idx, advanceStandby = true) {
    const cues = state.project.cues;
    if (idx < 0 || idx >= cues.length) return;
    const cue = cues[idx];

    if (cue.type === 'stop') {
      const ok = engine.fadeOutBgm(cue.fadeOut || 2.5);
      if (ok) {
        toast(`BGM ${cue.fadeOut || 2.5}초 페이드 아웃 정지`);
      } else {
        toast('현재 재생 중인 BGM이 없습니다', 'warn');
      }
      state.completedCueIds.add(cue.id);
    } else if (cue.type === 'bgm') {
      const res = engine.playBgm(cue, { crossfade: state.project.autoCrossfade });
      if (!res.ok) {
        toast(`"${cue.title}" 음원 파일이 연결되지 않았습니다.`, 'err');
        return;
      }
      state.completedCueIds.add(cue.id);
    } else {
      const res = engine.playSfx(cue);
      if (!res.ok) {
        toast(`"${cue.title}" 효과음 파일이 연결되지 않았습니다.`, 'err');
        return;
      }
      state.completedCueIds.add(cue.id);
    }

    if (advanceStandby) {
      if (idx + 1 < cues.length) {
        state.standbyIndex = idx + 1;
      } else {
        state.standbyIndex = idx;
      }
      ensureActMatchesStandby();
    }
    renderActTabs();
    renderCueList();
    renderStandbyCard();
  }

  function triggerCueById(id) {
    const idx = state.project.cues.findIndex((c) => c.id === id);
    if (idx === -1) return;
    const cue = state.project.cues[idx];
    if (cue.type === 'sfx') {
      const res = engine.playSfx(cue);
      if (!res.ok) toast(`"${cue.title}" 효과음 파일이 연결되지 않았습니다.`, 'err');
    } else {
      triggerCueByIndex(idx, false);
    }
  }

  function triggerGoNext() {
    if (state.project.cues.length === 0) return;
    triggerCueByIndex(state.standbyIndex, true);
  }

  /* ==================== Cue CRUD & Reorder ==================== */
  function moveCue(idx, delta) {
    const cues = state.project.cues;
    const target = idx + delta;
    if (target < 0 || target >= cues.length) return;
    const [item] = cues.splice(idx, 1);
    cues.splice(target, 0, item);
    if (state.standbyIndex === idx) state.standbyIndex = target;
    else if (state.standbyIndex === target) state.standbyIndex = idx;
    scheduleSave();
    renderAll();
  }

  function reorderCue(fromId, toId) {
    if (fromId === toId) return;
    const cues = state.project.cues;
    const fromIdx = cues.findIndex((c) => c.id === fromId);
    const toIdx = cues.findIndex((c) => c.id === toId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = cues.splice(fromIdx, 1);
    cues.splice(toIdx, 0, moved);
    scheduleSave();
    renderAll();
  }

  function duplicateCue(id) {
    const idx = state.project.cues.findIndex((c) => c.id === id);
    if (idx === -1) return;
    const copy = JSON.parse(JSON.stringify(state.project.cues[idx]));
    copy.id = genId('cue');
    copy.title = `${copy.title} (복사)`;
    copy.hotkey = ''; // avoid hotkey clash
    state.project.cues.splice(idx + 1, 0, copy);
    scheduleSave();
    renderAll();
    toast('큐를 복제했습니다.');
  }

  async function deleteCue(id) {
    const idx = state.project.cues.findIndex((c) => c.id === id);
    if (idx === -1) return;
    const cue = state.project.cues[idx];
    if (!confirm(`"${cue.title}" 큐를 삭제할까요?`)) return;
    state.project.cues.splice(idx, 1);
    state.completedCueIds.delete(id);

    // Clean orphaned audio blob if no other cue uses it
    if (cue.audioKey && !state.project.cues.some((c) => c.audioKey === cue.audioKey)) {
      engine.revokeBlobUrl(cue.audioKey);
      state.availableKeys.delete(cue.audioKey);
      await STORAGE.deleteAudioFile(cue.audioKey);
    }

    if (state.standbyIndex >= state.project.cues.length) {
      state.standbyIndex = Math.max(0, state.project.cues.length - 1);
    }
    scheduleSave();
    renderAll();
    toast('큐를 삭제했습니다.');
  }

  async function handleBulkImport(files) {
    const list = Array.from(files || []);
    if (list.length === 0) return;

    // Pause active playback not required; just import
    for (const file of list) {
      const key = genId('aud');
      const tempUrl = URL.createObjectURL(file);
      const dur = await probeDurationFromSrc(tempUrl);
      URL.revokeObjectURL(tempUrl);

      await STORAGE.saveAudioFile(key, {
        name: file.name,
        type: file.type || 'audio/mpeg',
        blob: file,
        duration: dur
      });
      engine.registerBlobUrl(key, file);
      state.availableKeys.add(key);

      const cleanTitle = file.name.replace(/\.[^.]+$/, '');
      const isShort = dur > 0 && dur <= 12;
      state.project.cues.push({
        id: genId('cue'),
        type: isShort ? 'sfx' : 'bgm',
        title: cleanTitle,
        note: '',
        audioKey: key,
        fileName: file.name,
        audioUrl: '',
        duration: dur,
        startTime: 0,
        endTime: null,
        fadeIn: isShort ? 0 : 1.5,
        fadeOut: isShort ? 0.2 : 2.5,
        volume: 1.0,
        loop: false,
        hotkey: '',
        pinPad: isShort,
        keepBgm: true,
        color: isShort ? 'violet' : 'blue'
      });
    }

    scheduleSave();
    renderAll();
    toast(`${list.length}개 음원을 큐에 추가했습니다.`);
  }

  /* ==================== Cue Editor Modal ==================== */
  function openEditorForNew(type) {
    const defaults = {
      bgm: { title: '새 배경음악', fadeIn: 1.5, fadeOut: 2.5, color: 'blue', pinPad: false },
      sfx: { title: '새 효과음', fadeIn: 0, fadeOut: 0.2, color: 'violet', pinPad: true },
      stop: { title: 'BGM 페이드 아웃 정지', fadeIn: 0, fadeOut: 3.0, color: 'amber', pinPad: false }
    }[type] || { title: '새 큐', fadeIn: 1.5, fadeOut: 2.5, color: 'blue', pinPad: false };

    state.editingCueId = null;
    state.editingTempAudio = null;
    state.editingUrlApplied = '';

    $('editorModalTitle').textContent = type === 'bgm' ? 'BGM 큐 추가' : type === 'sfx' ? '효과음(SFX) 추가' : '페이드 정지 큐 추가';
    $('editTitle').value = defaults.title;
    $('editType').value = type;
    $('editNote').value = '';
    $('editAudioUrl').value = '';
    $('editStartTime').value = '00:00';
    $('editEndTime').value = '';
    $('editFadeIn').value = defaults.fadeIn;
    $('editFadeOut').value = defaults.fadeOut;
    $('editVolume').value = 100;
    $('editVolumeVal').textContent = '100%';
    $('editHotkey').value = '';
    $('editColor').value = defaults.color;
    $('editLoop').checked = false;
    $('editPinPad').checked = defaults.pinPad;
    $('editKeepBgm').checked = true;
    $('btnDeleteCueInModal').hidden = true;

    resetAuditionUI('');
    updateEditorAudioStatus(null);
    updateEditorTypeVisibility();
    openModal('editorModal');
  }

  async function openEditorForCue(id) {
    const cue = state.project.cues.find((c) => c.id === id);
    if (!cue) return;

    state.editingCueId = cue.id;
    state.editingTempAudio = null;
    state.editingUrlApplied = cue.audioUrl || '';

    $('editorModalTitle').textContent = `큐 편집 — ${cue.title}`;
    $('editTitle').value = cue.title;
    $('editType').value = cue.type;
    $('editNote').value = cue.note;
    $('editAudioUrl').value = cue.audioUrl || '';
    $('editStartTime').value = cue.startTime > 0 ? formatTimeShort(cue.startTime) : '00:00';
    $('editEndTime').value = cue.endTime !== null ? formatTimeShort(cue.endTime) : '';
    $('editFadeIn').value = cue.fadeIn;
    $('editFadeOut').value = cue.fadeOut;
    const volPct = Math.min(100, Math.round((cue.volume ?? 1) * 100));
    $('editVolume').value = volPct;
    $('editVolumeVal').textContent = `${volPct}%`;
    $('editHotkey').value = cue.hotkey || '';
    $('editColor').value = cue.color || 'blue';
    $('editLoop').checked = Boolean(cue.loop);
    $('editPinPad').checked = Boolean(cue.pinPad);
    $('editKeepBgm').checked = cue.keepBgm !== false;
    $('btnDeleteCueInModal').hidden = false;

    const src = engine.resolveCueSrc(cue);
    if (src) {
      resetAuditionUI(src, cue.duration);
    } else {
      resetAuditionUI('');
    }
    updateEditorAudioStatus(cue);
    updateEditorTypeVisibility();
    openModal('editorModal');
  }

  function updateEditorTypeVisibility() {
    const type = $('editType').value;
    const isStop = type === 'stop';
    $('audioSourceSection').hidden = isStop;
    $('audioOptionsRow').hidden = isStop;
    $('optLoopWrap').hidden = isStop;
    $('optPinPadWrap').hidden = isStop;
    $('optKeepBgmWrap').hidden = type !== 'sfx';
    document.querySelectorAll('.time-field').forEach((el) => (el.hidden = isStop));
  }

  function updateEditorAudioStatus(cue) {
    const pill = $('editAudioStatus');
    const nameEl = $('editFileName');
    pill.classList.remove('status-idle', 'status-ok', 'status-warn', 'status-err');

    if (state.editingTempAudio) {
      pill.classList.add('status-ok');
      pill.textContent = '새 파일 선택됨';
      nameEl.textContent = `${state.editingTempAudio.name} (${formatTimeShort(state.editingTempAudio.duration)})`;
      return;
    }
    if (state.editingUrlApplied) {
      pill.classList.add('status-ok');
      pill.textContent = '경로/URL 연결됨';
      nameEl.textContent = state.editingUrlApplied;
      return;
    }
    if (cue && cue.audioKey && state.availableKeys.has(cue.audioKey)) {
      pill.classList.add('status-ok');
      pill.textContent = '브라우저 저장됨';
      nameEl.textContent = cue.fileName || '저장된 음원';
      return;
    }
    if (cue && cue.audioKey && !state.availableKeys.has(cue.audioKey)) {
      pill.classList.add('status-err');
      pill.textContent = '파일 다시 연결 필요';
      nameEl.textContent = cue.fileName ? `누락됨: ${cue.fileName}` : '파일 없음';
      return;
    }
    pill.classList.add('status-idle');
    pill.textContent = '미연결';
    nameEl.textContent = '선택된 파일 없음';
  }

  /* Audition Preview inside Editor Modal */
  function resetAuditionUI(src, knownDuration = 0) {
    engine.stopAudition();
    const seek = $('auditionSeek');
    const timeEl = $('auditionTime');
    const btns = ['btnAuditionPlay', 'btnAuditionFromStart', 'btnAuditionNearEnd', 'btnSetStartHere', 'btnSetEndHere'];

    if (!src) {
      seek.disabled = true;
      seek.value = 0;
      timeEl.textContent = '00:00.0 / 00:00.0';
      btns.forEach((id) => ($(id).disabled = true));
      return;
    }

    const a = new Audio();
    a.src = src;
    a.preload = 'metadata';
    engine.auditionAudio = a;

    const enableAll = () => {
      const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : knownDuration;
      seek.disabled = dur <= 0;
      seek.max = Math.max(0.1, dur);
      seek.value = 0;
      timeEl.textContent = `00:00.0 / ${formatTime(dur)}`;
      btns.forEach((id) => ($(id).disabled = false));
    };

    a.addEventListener('loadedmetadata', enableAll, { once: true });
    a.addEventListener('timeupdate', () => {
      if (state.auditionDragging || !engine.auditionAudio) return;
      const dur = Number.isFinite(a.duration) ? a.duration : knownDuration;
      seek.max = Math.max(0.1, dur);
      seek.value = Math.min(dur, a.currentTime);
      timeEl.textContent = `${formatTime(a.currentTime)} / ${formatTime(dur)}`;
    });
    a.addEventListener('ended', () => {
      $('btnAuditionPlay').textContent = '▶ 재생/일시정지';
    });
    a.addEventListener('play', () => {
      $('btnAuditionPlay').textContent = '⏸ 일시정지';
    });
    a.addEventListener('pause', () => {
      $('btnAuditionPlay').textContent = '▶ 재생/일시정지';
    });
    a.addEventListener('error', () => {
      timeEl.textContent = '음원 미리듣기 실패 (경로 확인)';
    });

    if (a.readyState >= 1) enableAll();
    else a.load();
  }

  async function saveEditorCue() {
    const type = $('editType').value;
    const title = $('editTitle').value.trim() || (type === 'stop' ? 'BGM 페이드 정지' : '새 큐');
    const note = $('editNote').value.trim();

    const startParsed = parseTimeInput($('editStartTime').value);
    if (Number.isNaN(startParsed)) {
      toast('시작 시간 형식이 잘못되었습니다. 예: 01:25 또는 85.5', 'err');
      return;
    }
    const endRaw = $('editEndTime').value.trim();
    const endParsed = endRaw ? parseTimeInput(endRaw) : null;
    if (endRaw && Number.isNaN(endParsed)) {
      toast('종료 시간 형식이 잘못되었습니다. 예: 02:40 또는 비워두기', 'err');
      return;
    }
    if (endParsed !== null && startParsed !== null && endParsed <= startParsed) {
      toast('종료 시간은 시작 시간보다 뒤여야 합니다.', 'err');
      return;
    }

    const fadeIn = Math.max(0, Number($('editFadeIn').value) || 0);
    const fadeOut = Math.max(0, Number($('editFadeOut').value) || 0);
    const volume = Math.max(0, Math.min(1, Number($('editVolume').value) / 100));
    const hotkey = $('editHotkey').value;
    const color = $('editColor').value;
    const loop = $('editLoop').checked;
    const pinPad = $('editPinPad').checked;
    const keepBgm = $('editKeepBgm').checked;

    let existingCue = state.editingCueId
      ? state.project.cues.find((c) => c.id === state.editingCueId)
      : null;

    let audioKey = existingCue ? existingCue.audioKey : '';
    let fileName = existingCue ? existingCue.fileName : '';
    let audioUrl = state.editingUrlApplied.trim();
    let duration = existingCue ? existingCue.duration : 0;

    if (type === 'stop') {
      audioKey = '';
      fileName = '';
      audioUrl = '';
      duration = 0;
    } else if (state.editingTempAudio) {
      if (state.editingTempAudio.cleared) {
        audioKey = '';
        fileName = '';
        audioUrl = '';
        duration = 0;
      } else {
        audioKey = state.editingTempAudio.key;
        fileName = state.editingTempAudio.name;
        duration = state.editingTempAudio.duration;
        audioUrl = '';
        await STORAGE.saveAudioFile(audioKey, {
          name: fileName,
          type: state.editingTempAudio.blob.type || 'audio/mpeg',
          blob: state.editingTempAudio.blob,
          duration
        });
        engine.registerBlobUrl(audioKey, state.editingTempAudio.blob);
        state.availableKeys.add(audioKey);
      }
    } else if (audioUrl) {
      // URL/relative path overrides local key if user typed & applied URL
      if (engine.auditionAudio && Number.isFinite(engine.auditionAudio.duration) && engine.auditionAudio.duration > 0) {
        duration = engine.auditionAudio.duration;
      }
      fileName = audioUrl.split('/').pop() || audioUrl;
    }

    // Ensure unique hotkey
    if (hotkey) {
      state.project.cues.forEach((c) => {
        if (c.id !== state.editingCueId && c.hotkey === hotkey) {
          c.hotkey = '';
        }
      });
    }

    const updated = {
      id: existingCue ? existingCue.id : genId('cue'),
      type,
      title,
      note,
      audioKey,
      fileName,
      audioUrl,
      duration,
      startTime: startParsed || 0,
      endTime: endParsed,
      fadeIn,
      fadeOut,
      volume,
      loop,
      hotkey: type === 'stop' ? '' : hotkey,
      pinPad: type === 'stop' ? false : pinPad,
      keepBgm,
      color
    };

    if (existingCue) {
      Object.assign(existingCue, updated);
      toast(`"${title}" 큐를 저장했습니다.`);
    } else {
      state.project.cues.push(updated);
      toast(`"${title}" 큐를 추가했습니다.`);
    }

    // Clean temp preview object url if unused
    if (state.editingTempAudio && state.editingTempAudio.previewUrl) {
      URL.revokeObjectURL(state.editingTempAudio.previewUrl);
    }
    state.editingTempAudio = null;

    scheduleSave();
    renderAll();
    closeModal('editorModal');
  }

  /* ==================== Modals ==================== */
  function openModal(id) {
    $(id).hidden = false;
  }

  function closeModal(id) {
    $(id).hidden = true;
    if (id === 'editorModal') {
      engine.stopAudition();
      if (state.editingTempAudio && state.editingTempAudio.previewUrl) {
        URL.revokeObjectURL(state.editingTempAudio.previewUrl);
      }
      state.editingTempAudio = null;
    }
  }

  /* ==================== Backup / Restore ==================== */
  function triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function makeSafeBackupBaseName() {
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    const safeTitle = (state.project.title || 'cuedesk').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30);
    return `${safeTitle}_${stamp}`;
  }

  /* ==================== Service Worker / Offline ==================== */
  function registerServiceWorker() {
    const badge = $('offlineBadge');
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').then(() => {
        badge.classList.remove('status-idle');
        badge.classList.add('status-ok');
        badge.textContent = navigator.onLine ? '오프라인 준비됨' : '오프라인 동작 중';
      }).catch(() => {
        badge.textContent = '온라인 모드';
      });
    } else {
      badge.textContent = '로컬 파일 모드';
    }
  }

  function updateOfflineBadge() {
    const badge = $('offlineBadge');
    if (!location.protocol.startsWith('http')) return;
    if (!navigator.onLine) {
      badge.classList.remove('status-ok', 'status-idle');
      badge.classList.add('status-warn');
      badge.textContent = '오프라인 동작 중';
    } else if (badge.textContent === '오프라인 동작 중') {
      badge.classList.remove('status-warn');
      badge.classList.add('status-ok');
      badge.textContent = '오프라인 준비됨';
    }
  }

  /* ==================== Events ==================== */
  function bindEvents() {
    window.addEventListener('online', updateOfflineBadge);
    window.addEventListener('offline', updateOfflineBadge);

    // Mode toggle
    $('showModeBtn').addEventListener('click', () => setMode('show'));
    $('editModeBtn').addEventListener('click', () => setMode('edit'));

    // Title quick edit
    $('projectTitleDisplay').addEventListener('click', () => {
      if (state.mode === 'show') return;
      $('projectTitleInput').focus();
    });
    $('projectTitleInput').addEventListener('input', (e) => {
      state.project.title = e.target.value.trim() || '어린이부 연극 음향 큐';
      $('projectTitleDisplay').textContent = state.project.title;
      scheduleSave();
    });
    $('autoCrossfadeToggle').addEventListener('change', (e) => {
      state.project.autoCrossfade = e.target.checked;
      scheduleSave();
    });
    $('pauseFadeInput').addEventListener('change', (e) => {
      const val = Math.max(0, Math.min(5, Number(e.target.value) || 0));
      state.project.pauseFadeSec = val;
      e.target.value = val;
      engine.setPauseFadeSec(val);
      scheduleSave();
    });

    // Topbar master controls
    $('masterVolume').addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      $('masterVolumeText').textContent = `${pct}%`;
      state.project.masterVolume = pct / 100;
      engine.setMasterVolume(state.project.masterVolume);
      scheduleSave();
    });
    $('btnMasterFadeOut').addEventListener('click', () => {
      engine.fadeOutAll(2.0);
      toast('전체 소리 2초 페이드 아웃');
    });
    $('btnSoundTest').addEventListener('click', () => {
      const p = engine.playTestTone();
      if (p && p.then) {
        p.then(() => toast('삐- 소리가 들리면 정상입니다! 안 들리면 Windows 소리 출력 장치·음소거를 확인하세요.'))
          .catch((err) => toast(`브라우저가 소리를 막았습니다 (${err && err.name ? err.name : '알 수 없음'}). 일반 Chrome/Edge 창에서 열어주세요.`, 'err'));
      }
    });

    $('btnPanicStop').addEventListener('click', () => {
      engine.panicStopAll();
      toast('모든 소리를 즉시 정지했습니다.', 'warn');
    });

    // Deck controls
    $('btnBgmRestart').addEventListener('click', () => engine.restartBgmToStart());
    $('btnBgmPause').addEventListener('click', () => engine.togglePauseBgm());
    $('btnBgmFadeStop').addEventListener('click', () => {
      const bgm = state.audioSnap.bgm;
      if (bgm) {
        engine.fadeOutBgm(bgm.fadeOut || 2.5);
        toast(`BGM ${bgm.fadeOut || 2.5}초 페이드 아웃`);
      }
    });
    $('btnBgmStopNow').addEventListener('click', () => engine.stopBgmNow());

    $('bgmLiveVolume').addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      $('bgmLiveVolumeText').textContent = `${pct}%`;
      engine.setBgmLiveVolume(pct / 100);
    });

    const bgmSeek = $('bgmSeekBar');
    bgmSeek.addEventListener('pointerdown', () => { state.seekDragging = true; });
    bgmSeek.addEventListener('input', () => {
      $('bgmCurrentTime').textContent = formatTime(Number(bgmSeek.value));
    });
    bgmSeek.addEventListener('change', () => {
      state.seekDragging = false;
      engine.seekBgm(Number(bgmSeek.value));
    });
    bgmSeek.addEventListener('pointerup', () => { state.seekDragging = false; });

    // Quick fade buttons
    document.querySelectorAll('.quick-fade-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sec = Number(btn.dataset.sec);
        if (engine.fadeOutBgm(sec)) {
          toast(`BGM ${sec}초 페이드 아웃`);
        } else {
          toast('재생 중인 BGM이 없습니다.', 'warn');
        }
      });
    });

    // GO / Standby
    $('btnGoNext').addEventListener('click', triggerGoNext);
    $('btnBigGo').addEventListener('click', triggerGoNext);
    $('btnResetStandby').addEventListener('click', () => {
      state.standbyIndex = 0;
      state.completedCueIds.clear();
      ensureActMatchesStandby();
      renderActTabs();
      renderCueList();
      renderStandbyCard();
      toast('다음 대기 큐를 #01로 초기화했습니다.');
    });

    $('actTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.act-tab');
      if (!btn) return;
      state.activeAct = btn.dataset.act;
      renderActTabs();
      renderCueList();
    });

    // Add cues
    $('btnAddBgm').addEventListener('click', () => openEditorForNew('bgm'));
    $('btnAddSfx').addEventListener('click', () => openEditorForNew('sfx'));
    $('btnAddStop').addEventListener('click', () => openEditorForNew('stop'));
    $('bulkAudioInput').addEventListener('change', async (e) => {
      await handleBulkImport(e.target.files);
      e.target.value = '';
    });

    // Cue list delegation
    const cueList = $('cueList');
    cueList.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'play') {
        triggerCueByIndex(Number(target.dataset.idx), true);
      } else if (action === 'standby') {
        state.standbyIndex = Number(target.dataset.idx);
        renderActTabs();
        renderCueList();
        renderStandbyCard();
      } else if (action === 'edit') {
        openEditorForCue(target.dataset.id);
      } else if (action === 'attach') {
        state.quickAttachCueId = target.dataset.id;
        $('quickAttachInput').click();
      } else if (action === 'dup') {
        duplicateCue(target.dataset.id);
      } else if (action === 'del') {
        deleteCue(target.dataset.id);
      } else if (action === 'up') {
        moveCue(Number(target.dataset.idx), -1);
      } else if (action === 'down') {
        moveCue(Number(target.dataset.idx), 1);
      }
    });

    // Drag-and-drop reorder (edit mode only)
    cueList.addEventListener('dragstart', (e) => {
      const card = e.target.closest('.cue-card');
      if (!card || state.mode !== 'edit') return;
      state.draggingCueId = card.dataset.id;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', card.dataset.id);
    });
    cueList.addEventListener('dragover', (e) => {
      if (state.mode !== 'edit' || !state.draggingCueId) return;
      e.preventDefault();
      const card = e.target.closest('.cue-card');
      cueList.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
      if (card && card.dataset.id !== state.draggingCueId) {
        card.classList.add('drag-over');
      }
    });
    cueList.addEventListener('drop', (e) => {
      if (state.mode !== 'edit' || !state.draggingCueId) return;
      e.preventDefault();
      const card = e.target.closest('.cue-card');
      cueList.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
      if (card && card.dataset.id !== state.draggingCueId) {
        reorderCue(state.draggingCueId, card.dataset.id);
      }
      state.draggingCueId = null;
    });
    cueList.addEventListener('dragend', () => {
      state.draggingCueId = null;
      cueList.querySelectorAll('.dragging, .drag-over').forEach((el) => {
        el.classList.remove('dragging', 'drag-over');
      });
    });

    // SFX Pad
    $('sfxPadGrid').addEventListener('click', (e) => {
      const btn = e.target.closest('.sfx-pad-btn');
      if (!btn) return;
      triggerCueById(btn.dataset.id);
    });
    $('btnStopAllSfx').addEventListener('click', () => {
      engine.stopAllSfx();
      toast('효과음을 정지했습니다.');
    });

    // Modal triggers & close
    $('btnBackupModal').addEventListener('click', () => openModal('backupModal'));
    $('btnGuideModal').addEventListener('click', () => openModal('guideModal'));
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });

    // Editor controls
    $('editType').addEventListener('change', updateEditorTypeVisibility);
    $('editVolume').addEventListener('input', (e) => {
      $('editVolumeVal').textContent = `${e.target.value}%`;
    });

    $('editAudioFile').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (state.editingTempAudio && state.editingTempAudio.previewUrl) {
        URL.revokeObjectURL(state.editingTempAudio.previewUrl);
      }
      const previewUrl = URL.createObjectURL(file);
      const dur = await probeDurationFromSrc(previewUrl);
      state.editingTempAudio = {
        key: genId('aud'),
        name: file.name,
        blob: file,
        duration: dur,
        previewUrl
      };
      state.editingUrlApplied = '';
      $('editAudioUrl').value = '';
      if ($('editTitle').value === '새 배경음악' || $('editTitle').value === '새 효과음') {
        $('editTitle').value = file.name.replace(/\.[^.]+$/, '');
      }
      updateEditorAudioStatus(null);
      resetAuditionUI(previewUrl, dur);
      e.target.value = '';
    });

    $('btnClearAudio').addEventListener('click', () => {
      if (state.editingTempAudio && state.editingTempAudio.previewUrl) {
        URL.revokeObjectURL(state.editingTempAudio.previewUrl);
      }
      state.editingTempAudio = { cleared: true };
      state.editingUrlApplied = '';
      $('editAudioUrl').value = '';
      resetAuditionUI('');
      updateEditorAudioStatus(null);
    });

    $('btnApplyUrl').addEventListener('click', async () => {
      const url = $('editAudioUrl').value.trim();
      if (!url) {
        toast('경로나 URL을 입력하세요.', 'warn');
        return;
      }
      if (state.editingTempAudio && state.editingTempAudio.previewUrl) {
        URL.revokeObjectURL(state.editingTempAudio.previewUrl);
      }
      state.editingTempAudio = null;
      state.editingUrlApplied = url;
      resetAuditionUI(url);
      updateEditorAudioStatus(null);
      toast('음원 경로를 적용했습니다. 미리듣기로 확인해보세요.');
    });

    // Audition buttons
    $('btnAuditionPlay').addEventListener('click', () => {
      const a = engine.auditionAudio;
      if (!a) return;
      if (a.paused) a.play().catch(() => toast('재생할 수 없는 음원입니다.', 'err'));
      else a.pause();
    });
    $('btnAuditionFromStart').addEventListener('click', () => {
      const a = engine.auditionAudio;
      if (!a) return;
      const start = parseTimeInput($('editStartTime').value);
      a.currentTime = Number.isFinite(start) && start >= 0 ? start : 0;
      a.play().catch(() => {});
    });
    $('btnAuditionNearEnd').addEventListener('click', () => {
      const a = engine.auditionAudio;
      if (!a) return;
      const end = parseTimeInput($('editEndTime').value);
      const targetEnd = Number.isFinite(end) && end > 0 ? end : (Number.isFinite(a.duration) ? a.duration : 0);
      a.currentTime = Math.max(0, targetEnd - 4);
      a.play().catch(() => {});
    });
    $('btnSetStartHere').addEventListener('click', () => {
      const a = engine.auditionAudio;
      if (!a) return;
      $('editStartTime').value = formatTimeShort(a.currentTime);
      toast(`시작 시간을 ${formatTimeShort(a.currentTime)}(으)로 설정했습니다.`);
    });
    $('btnSetEndHere').addEventListener('click', () => {
      const a = engine.auditionAudio;
      if (!a) return;
      $('editEndTime').value = formatTimeShort(a.currentTime);
      toast(`종료 시간을 ${formatTimeShort(a.currentTime)}(으)로 설정했습니다.`);
    });
    const audSeek = $('auditionSeek');
    audSeek.addEventListener('pointerdown', () => { state.auditionDragging = true; });
    audSeek.addEventListener('input', () => {
      const a = engine.auditionAudio;
      const dur = a && Number.isFinite(a.duration) ? a.duration : 0;
      $('auditionTime').textContent = `${formatTime(Number(audSeek.value))} / ${formatTime(dur)}`;
    });
    audSeek.addEventListener('change', () => {
      state.auditionDragging = false;
      if (engine.auditionAudio) engine.auditionAudio.currentTime = Number(audSeek.value);
    });
    audSeek.addEventListener('pointerup', () => { state.auditionDragging = false; });

    $('btnSaveCue').addEventListener('click', saveEditorCue);
    $('btnDeleteCueInModal').addEventListener('click', async () => {
      if (!state.editingCueId) return;
      const id = state.editingCueId;
      closeModal('editorModal');
      await deleteCue(id);
    });

    // Backup / Restore handlers
    $('btnExportZip').addEventListener('click', async () => {
      const btn = $('btnExportZip');
      btn.disabled = true;
      btn.textContent = '압축 파일 만드는 중...';
      try {
        const blob = await STORAGE.exportFullZip(state.project);
        triggerDownload(blob, `${makeSafeBackupBaseName()}.zip`);
        toast('음원 포함 전체 백업(.zip)을 저장했습니다!');
      } catch (e) {
        toast(`백업 실패: ${e.message}`, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '전체 백업 다운로드 (.zip)';
      }
    });

    $('importZipInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        engine.panicStopAll();
        const res = await STORAGE.importFullZip(file);
        state.project = normalizeProject(res.project);
        state.standbyIndex = 0;
        state.completedCueIds.clear();
        await hydrateAudioUrls();
        applySettingsToUI();
        renderAll();
        closeModal('backupModal');
        toast(`복원 완료! (음원 ${res.restoredCount}개 복구됨)`);
      } catch (err) {
        toast(`복원 실패: ${err.message}`, 'err');
      } finally {
        e.target.value = '';
      }
    });

    $('btnExportJson').addEventListener('click', () => {
      const payload = JSON.stringify({ app: 'CueDesk', version: 1, project: state.project }, null, 2);
      triggerDownload(new Blob([payload], { type: 'application/json' }), `${makeSafeBackupBaseName()}.json`);
      toast('설정 JSON 파일을 저장했습니다.');
    });

    $('importJsonInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const proj = parsed.project || parsed;
        if (!Array.isArray(proj.cues)) throw new Error('cues 목록을 찾을 수 없습니다.');
        state.project = normalizeProject(proj);
        state.standbyIndex = 0;
        state.completedCueIds.clear();
        await STORAGE.saveProject(state.project);
        applySettingsToUI();
        renderAll();
        closeModal('backupModal');
        toast('설정을 불러왔습니다. 미연결 음원이 있으면 편집에서 다시 연결해주세요.', 'warn');
      } catch (err) {
        toast(`JSON 불러오기 실패: ${err.message}`, 'err');
      } finally {
        e.target.value = '';
      }
    });

    $('quickAttachInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (file && state.quickAttachCueId) {
        await handleQuickAttach(state.quickAttachCueId, file);
      }
      state.quickAttachCueId = null;
      e.target.value = '';
    });

    $('btnLoadXmas').addEventListener('click', async () => {
      if (!confirm('현재 큐 목록을 "크리스마스 사건파일" 28개 큐로 초기화할까요? (기존 연결된 음원이 사라집니다)')) return;
      await loadChristmasPreset(true);
      closeModal('backupModal');
    });

    $('btnLoadXmasEmpty').addEventListener('click', () => loadChristmasPreset(true));

    $('btnLoadSamples').addEventListener('click', async () => {
      if (!confirm('현재 큐 목록을 테스트용 샘플 큐로 교체할까요? (기존 음원이 사라집니다)')) return;
      await loadDemoPack(true);
      closeModal('backupModal');
    });

    $('btnLoadSamplesEmpty').addEventListener('click', () => loadDemoPack(true));

    $('btnClearAll').addEventListener('click', async () => {
      if (!confirm('정말 모든 큐와 저장된 음원을 삭제할까요?')) return;
      engine.panicStopAll();
      await STORAGE.clearAllAudioFiles();
      engine.clearAllBlobUrls();
      state.availableKeys.clear();
      state.project.cues = [];
      state.standbyIndex = 0;
      state.completedCueIds.clear();
      await STORAGE.saveProject(state.project);
      renderAll();
      closeModal('backupModal');
      toast('모든 큐를 비웠습니다.', 'warn');
    });

    // Global Keyboard Shortcuts
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
      const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
      const anyModalOpen = !($('editorModal').hidden && $('backupModal').hidden && $('guideModal').hidden && $('downloaderModal').hidden);

      if (e.key === 'Escape') {
        if (anyModalOpen) {
          closeModal('editorModal');
          closeModal('backupModal');
          closeModal('guideModal');
          closeModal('downloaderModal');
        } else {
          engine.panicStopAll();
          toast('전체 즉시 정지 (Esc)', 'warn');
        }
        return;
      }

      if (isTyping || anyModalOpen) return;

      if (e.code === 'Space' && state.mode === 'show') {
        e.preventDefault();
        triggerGoNext();
      } else if (e.key === 'p' || e.key === 'P') {
        engine.togglePauseBgm();
      } else if (e.key === 'f' || e.key === 'F') {
        const bgm = state.audioSnap.bgm;
        if (bgm) {
          engine.fadeOutBgm(bgm.fadeOut || 2.5);
          toast(`BGM ${bgm.fadeOut || 2.5}초 페이드 아웃`);
        }
      } else if (/^[1-9]$/.test(e.key)) {
        const cue = state.project.cues.find((c) => c.hotkey === e.key && c.type !== 'stop');
        if (cue) {
          e.preventDefault();
          triggerCueById(cue.id);
        }
      }
    });
  }

  /* ==================== YouTube BGM Downloader (local server only) ==================== */
  const dl = {
    available: false,
    info: null,
    pollTimer: null,
    polling: false,
    jobs: new Map(),
    handledJobIds: new Set(),
    activeByCue: new Map()
  };

  function dlReady() {
    return Boolean(dl.available && dl.info && dl.info.ytdlp && dl.info.ffmpeg);
  }

  async function dlFetchStatus() {
    try {
      const res = await fetch('./api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const info = await res.json();
      dl.available = Boolean(info && info.ok);
      dl.info = info;
    } catch (e) {
      dl.available = false;
      dl.info = null;
    }
    renderDlStatus();
  }

  function renderDlStatus() {
    const el = $('dlStatus');
    if (!dl.available) {
      el.className = 'info-banner';
      el.innerHTML = '⚠ 이 기능은 노트북에서 <strong>start-local.bat</strong>(로컬 서버)로 열었을 때만 쓸 수 있습니다. (배포된 사이트에서는 다운로드 불가)';
      $('btnDlAll').disabled = true;
      return;
    }
    const i = dl.info;
    el.className = 'info-banner';
    el.innerHTML = dlReady()
      ? `✅ 다운로더 준비됨 — yt-dlp ${escapeHtml(i.ytdlp)} · ffmpeg OK${i.jsRuntime ? ` · JS(${escapeHtml(i.jsRuntime)})` : ''}`
      : `⚠ ${!i.ytdlp ? 'yt-dlp' : 'ffmpeg'}가 없습니다. 폴더의 <strong>setup-downloader.bat</strong>을 실행한 뒤 start-local.bat을 다시 켜주세요.`;
    $('btnDlAll').disabled = !dlReady();
  }

  function dlTargetCues() {
    return state.project.cues
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c.type === 'bgm' || (c.type === 'sfx' && (!isCueAudioReady(c) || c.sourceUrl)));
  }

  function renderDlRows() {
    const rows = dlTargetCues();
    $('dlRows').innerHTML = rows.length
      ? rows.map(({ c, idx }) => {
        const linked = isCueAudioReady(c);
        const already = (c.audioUrl || '').includes('/bgm_');
        return `
        <div class="dl-row" data-id="${escapeHtml(c.id)}">
          <div>
            <div class="dl-cue-title">#${String(idx + 1).padStart(2, '0')} ${escapeHtml(c.title)}</div>
            <div class="dl-cue-sub">${linked ? `✅ 연결됨: ${escapeHtml(c.fileName || c.audioUrl || '로컬 파일')}` : '⚠ 음원 미연결'}</div>
          </div>
          <input class="text-input dl-url" data-field="sourceUrl" placeholder="https://www.youtube.com/watch?v=..." value="${escapeHtml(c.sourceUrl || '')}" />
          <input class="text-input mono-input" data-field="sourceStart" placeholder="시작 0:00" value="${escapeHtml(c.sourceStart || '')}" />
          <input class="text-input mono-input" data-field="sourceEnd" placeholder="끝 10:00" value="${escapeHtml(c.sourceEnd || '')}" />
          <button class="btn btn-primary btn-compact" data-dl="${escapeHtml(c.id)}">${already ? '↻ 다시 받기' : '⬇ 받기'}</button>
          <div class="dl-progress-line" hidden><div class="dl-bar"><div></div></div><span class="dl-msg"></span></div>
        </div>`;
      }).join('')
      : '<div class="pad-empty">BGM 큐가 없습니다.</div>';

    $('dlRows').querySelectorAll('[data-dl]').forEach((b) => (b.disabled = !dlReady()));
    for (const job of dl.jobs.values()) applyJobToRow(job);
  }

  function applyJobToRow(job) {
    if (dl.activeByCue.get(job.cueId) !== job.id) return;
    const row = $('dlRows').querySelector(`.dl-row[data-id="${CSS.escape(job.cueId)}"]`);
    if (!row) return;
    row.classList.remove('running', 'done', 'error');
    row.classList.add(job.status === 'queued' ? 'running' : job.status);
    const line = row.querySelector('.dl-progress-line');
    line.hidden = false;
    line.querySelector('.dl-bar > div').style.width = `${Math.round(job.progress || 0)}%`;
    line.querySelector('.dl-msg').textContent = job.message || '';
    const btn = row.querySelector('[data-dl]');
    const busy = job.status === 'queued' || job.status === 'running';
    btn.disabled = busy || !dlReady();
    btn.textContent = busy ? '⏳ 받는 중' : job.status === 'error' ? '↻ 재시도' : '↻ 다시 받기';
  }

  function dlSaveRowInputs(row) {
    const cue = state.project.cues.find((c) => c.id === row.dataset.id);
    if (!cue) return;
    row.querySelectorAll('input[data-field]').forEach((input) => {
      cue[input.dataset.field] = String(input.value || '').trim();
    });
    scheduleSave();
  }

  async function dlStart(cueId) {
    const cue = state.project.cues.find((c) => c.id === cueId);
    if (!cue) return false;
    const url = (cue.sourceUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      toast(`"${cue.title}" 유튜브 링크를 먼저 입력하세요.`, 'warn');
      return false;
    }
    for (const [label, v] of [['시작', cue.sourceStart], ['끝', cue.sourceEnd]]) {
      if (v && Number.isNaN(parseTimeInput(v))) {
        toast(`${label} 시간 형식 오류: ${v} (예: 1:25)`, 'err');
        return false;
      }
    }
    try {
      const res = await fetch('./api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CueDesk': '1' },
        body: JSON.stringify({ cueId: cue.id, url, start: cue.sourceStart || '', end: cue.sourceEnd || '' })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const job = { id: data.jobId, cueId: cue.id, status: 'queued', progress: 0, message: '대기 중...' };
      dl.jobs.set(job.id, job);
      dl.activeByCue.set(cue.id, job.id);
      applyJobToRow(job);
      dlStartPolling();
      return true;
    } catch (e) {
      toast(`다운로드 요청 실패: ${e.message}`, 'err');
      return false;
    }
  }

  function dlStartPolling() {
    if (dl.pollTimer) return;
    dl.pollTimer = setInterval(dlPoll, 1000);
    dlPoll();
  }

  async function dlPoll() {
    if (dl.polling) return;
    dl.polling = true;
    try {
      const res = await fetch('./api/jobs', { cache: 'no-store' });
      const data = await res.json();
      let pending = 0;
      for (const job of data.jobs || []) {
        if (!dl.jobs.has(job.id)) continue; // only jobs started from this page
        dl.jobs.set(job.id, job);
        applyJobToRow(job);
        if (job.status === 'queued' || job.status === 'running') pending++;
        if ((job.status === 'done' || job.status === 'error') && !dl.handledJobIds.has(job.id)) {
          dl.handledJobIds.add(job.id);
          if (job.status === 'done') await linkDownloadedAudio(job);
          else toast(`다운로드 실패: ${job.message}`, 'err');
        }
      }
      if (pending === 0) {
        clearInterval(dl.pollTimer);
        dl.pollTimer = null;
      }
    } catch (e) {
      // server temporarily unreachable; keep polling
    } finally {
      dl.polling = false;
    }
  }

  async function linkDownloadedAudio(job) {
    const cue = state.project.cues.find((c) => c.id === job.cueId);
    if (!cue || !job.audioUrl) return;
    const oldKey = cue.audioKey;
    cue.audioKey = '';
    cue.audioUrl = job.audioUrl;
    cue.fileName = job.title ? `${job.title}.mp3` : job.audioUrl.split('/').pop();
    cue.startTime = 0;
    cue.endTime = null;
    cue.duration = await probeDurationFromSrc(`${job.audioUrl}?v=${Date.now()}`);

    if (oldKey && !state.project.cues.some((c) => c.audioKey === oldKey)) {
      engine.revokeBlobUrl(oldKey);
      state.availableKeys.delete(oldKey);
      await STORAGE.deleteAudioFile(oldKey);
    }

    scheduleSave();
    renderAll();

    const row = $('dlRows').querySelector(`.dl-row[data-id="${CSS.escape(cue.id)}"]`);
    if (row) {
      row.querySelector('.dl-cue-sub').textContent = `✅ 연결됨: ${cue.fileName} (${formatTimeShort(cue.duration)})`;
    }
    toast(`"${cue.title}" 다운로드 완료 → 큐에 연결했습니다!`);

    // refresh the offline copy kept by the service worker
    fetch(job.audioUrl, { cache: 'reload' }).catch(() => {});
  }

  async function warmOfflineAudio() {
    if (!('caches' in window) || !navigator.serviceWorker || !navigator.serviceWorker.controller || !navigator.onLine) return;
    const urls = [...new Set(state.project.cues.map((c) => c.audioUrl).filter((u) => u && !/^https?:/i.test(u)))];
    for (const u of urls) {
      try {
        const hit = await caches.match(new URL(u, location.href).href);
        if (!hit) await fetch(u);
      } catch (e) {
        // ignore
      }
    }
  }

  function bindDownloader() {
    $('btnOpenDownloader').addEventListener('click', async () => {
      renderDlRows();
      openModal('downloaderModal');
      await dlFetchStatus();
      renderDlRows();
    });

    $('dlRows').addEventListener('change', (e) => {
      const input = e.target.closest('input[data-field]');
      if (input) dlSaveRowInputs(input.closest('.dl-row'));
    });

    $('dlRows').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dl]');
      if (!btn) return;
      dlSaveRowInputs(btn.closest('.dl-row'));
      dlStart(btn.dataset.dl);
    });

    $('btnDlAll').addEventListener('click', async () => {
      $('dlRows').querySelectorAll('.dl-row').forEach((row) => dlSaveRowInputs(row));
      let started = 0;
      let skipped = 0;
      for (const { c } of dlTargetCues()) {
        if (!c.sourceUrl) continue;
        const job = dl.jobs.get(dl.activeByCue.get(c.id));
        const busyOrDone = job && job.status !== 'error';
        const downloadedBefore = !job && (c.audioUrl || '').includes('/bgm_');
        if (busyOrDone || downloadedBefore) {
          skipped++;
          continue;
        }
        if (await dlStart(c.id)) started++;
      }
      if (started) {
        toast(`${started}개 다운로드를 시작했습니다 (순서대로 처리)${skipped ? ` · 이미 받은 ${skipped}개는 건너뜀` : ''}`);
      } else {
        toast(skipped ? '링크 있는 큐는 이미 모두 받았습니다. (다시 받으려면 줄별 ↻ 버튼)' : '링크가 입력된 큐가 없습니다.', 'warn');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
