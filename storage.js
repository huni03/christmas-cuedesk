/* IndexedDB persistence + JSON export/import + zero-dependency Store-only ZIP backup */
(function (global) {
  'use strict';

  const DB_NAME = 'cuedesk-stage-db';
  const DB_VERSION = 1;
  const STORE_META = 'meta';
  const STORE_AUDIO = 'audioFiles';
  const PROJECT_KEY = 'currentProject';
  const LS_FALLBACK_KEY = 'cuedesk_project_fallback_v1';

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB not supported'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
        if (!db.objectStoreNames.contains(STORE_AUDIO)) {
          db.createObjectStore(STORE_AUDIO);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveProject(project) {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put(project, PROJECT_KEY);
      await new Promise((res, rej) => {
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) {
      // Fallback
    }
    try {
      localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(project));
    } catch (e) {
      // Ignore quota
    }
  }

  async function loadProject() {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_META, 'readonly');
      const data = await reqToPromise(tx.objectStore(STORE_META).get(PROJECT_KEY));
      if (data) return data;
    } catch (e) {
      // Ignore and try localStorage
    }
    try {
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {
      // Ignore
    }
    return null;
  }

  async function saveAudioFile(key, record) {
    // record: { name, type, blob, duration }
    const db = await openDB();
    const tx = db.transaction(STORE_AUDIO, 'readwrite');
    tx.objectStore(STORE_AUDIO).put(
      {
        name: record.name || 'audio',
        type: record.type || (record.blob && record.blob.type) || 'audio/mpeg',
        blob: record.blob,
        duration: record.duration || 0
      },
      key
    );
    await new Promise((res, rej) => {
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
  }

  async function getAudioFile(key) {
    if (!key) return null;
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      return (await reqToPromise(tx.objectStore(STORE_AUDIO).get(key))) || null;
    } catch (e) {
      return null;
    }
  }

  async function listAudioKeys() {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      return (await reqToPromise(tx.objectStore(STORE_AUDIO).getAllKeys())) || [];
    } catch (e) {
      return [];
    }
  }

  async function deleteAudioFile(key) {
    if (!key) return;
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_AUDIO, 'readwrite');
      tx.objectStore(STORE_AUDIO).delete(key);
      await new Promise((res, rej) => {
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) {
      // Ignore
    }
  }

  async function clearAllAudioFiles() {
    try {
      const db = await openDB();
      const tx = db.transaction(STORE_AUDIO, 'readwrite');
      tx.objectStore(STORE_AUDIO).clear();
      await new Promise((res, rej) => {
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) {
      // Ignore
    }
  }

  /* ================= Zero-dependency CRC32 & Store-only ZIP ================= */
  const crcTable = (function () {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder('utf-8');

  function concatUint8(arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  function createZipBlob(entries) {
    // entries: [{ name: string, data: Uint8Array }]
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = textEncoder.encode(entry.name);
      const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
      const crc = crc32(data);
      const size = data.length;

      // Local File Header (30 bytes + name)
      const localHeader = new Uint8Array(30);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true); // signature
      lv.setUint16(4, 20, true);         // version needed
      lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
      lv.setUint16(8, 0, true);          // method 0 = STORE
      lv.setUint16(10, 0, true);         // mod time
      lv.setUint16(12, 0x5421, true);    // mod date (2022-01-01)
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);         // extra len

      localParts.push(localHeader, nameBytes, data);

      // Central Directory Header (46 bytes + name)
      const centralHeader = new Uint8Array(46);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);         // version made by
      cv.setUint16(6, 20, true);         // version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8
      cv.setUint16(10, 0, true);         // STORE
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x5421, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);         // extra
      cv.setUint16(32, 0, true);         // comment
      cv.setUint16(34, 0, true);         // disk
      cv.setUint16(36, 0, true);         // internal attr
      cv.setUint32(38, 0, true);         // external attr
      cv.setUint32(42, offset, true);    // local header offset

      centralParts.push(centralHeader, nameBytes);
      offset += localHeader.length + nameBytes.length + size;
    }

    const centralBytes = concatUint8(centralParts);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralBytes.length, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, centralBytes, eocd], { type: 'application/zip' });
  }

  function parseZipStore(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);

    // Find EOCD signature searching backwards from end
    let eocdOffset = -1;
    const minOff = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOff; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) {
      throw new Error('유효한 ZIP 파일이 아닙니다.');
    }

    const entryCount = view.getUint16(eocdOffset + 10, true);
    let cdOffset = view.getUint32(eocdOffset + 16, true);
    const files = new Map();

    for (let i = 0; i < entryCount; i++) {
      if (view.getUint32(cdOffset, true) !== 0x02014b50) {
        throw new Error('ZIP 디렉토리 구조가 손상되었습니다.');
      }
      const method = view.getUint16(cdOffset + 10, true);
      const compSize = view.getUint32(cdOffset + 20, true);
      const nameLen = view.getUint16(cdOffset + 28, true);
      const extraLen = view.getUint16(cdOffset + 30, true);
      const commentLen = view.getUint16(cdOffset + 32, true);
      const localOffset = view.getUint32(cdOffset + 42, true);

      const name = textDecoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
      if (method !== 0) {
        throw new Error(`압축된 ZIP 항목(${name})은 지원하지 않습니다. CueDesk에서 내보낸 .zip 백업을 사용하세요.`);
      }

      const lNameLen = view.getUint16(localOffset + 26, true);
      const lExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lNameLen + lExtraLen;
      const fileData = bytes.slice(dataStart, dataStart + compSize);
      files.set(name, fileData);

      cdOffset += 46 + nameLen + extraLen + commentLen;
    }

    return files;
  }

  function sanitizeFilename(name) {
    return String(name || 'audio').replace(/[\\/:*?"<>|]/g, '_');
  }

  function guessMime(fileName) {
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.wav')) return 'audio/wav';
    if (lower.endsWith('.ogg')) return 'audio/ogg';
    if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4';
    if (lower.endsWith('.flac')) return 'audio/flac';
    return 'audio/mpeg';
  }

  async function exportFullZip(project) {
    const manifest = {
      app: 'CueDesk',
      version: 1,
      exportedAt: new Date().toISOString(),
      project: JSON.parse(JSON.stringify(project)),
      audioMap: {}
    };

    const entries = [];
    const seenKeys = new Set();
    const urlKeyMap = new Map(); // audioUrl -> generated key

    for (const cue of project.cues || []) {
      // Files linked by path (./audio/...) are fetched and packed too, so the ZIP is self-contained
      if (!cue.audioKey && cue.audioUrl && !urlKeyMap.has(cue.audioUrl)) {
        try {
          const res = await fetch(cue.audioUrl);
          if (res.ok) {
            const blob = await res.blob();
            const key = `url-${urlKeyMap.size + 1}`;
            const baseName = sanitizeFilename(cue.audioUrl.split('/').pop().split('?')[0] || 'audio.mp3');
            const path = `audio/${key}__${baseName}`;
            entries.push({ name: path, data: new Uint8Array(await blob.arrayBuffer()) });
            manifest.audioMap[key] = {
              path,
              name: cue.fileName || baseName,
              type: blob.type || guessMime(baseName),
              duration: cue.duration || 0
            };
            urlKeyMap.set(cue.audioUrl, key);
          }
        } catch (e) {
          // file not reachable: keep the path link only
        }
      }

      if (!cue.audioKey || seenKeys.has(cue.audioKey)) continue;
      seenKeys.add(cue.audioKey);
      const rec = await getAudioFile(cue.audioKey);
      if (rec && rec.blob) {
        const safeName = `${cue.audioKey}__${sanitizeFilename(rec.name || cue.fileName || 'audio.mp3')}`;
        const path = `audio/${safeName}`;
        const arr = new Uint8Array(await rec.blob.arrayBuffer());
        entries.push({ name: path, data: arr });
        manifest.audioMap[cue.audioKey] = {
          path,
          name: rec.name || cue.fileName || safeName,
          type: rec.type || rec.blob.type || guessMime(safeName),
          duration: rec.duration || cue.duration || 0
        };
      }
    }

    for (const cue of manifest.project.cues || []) {
      if (!cue.audioKey && cue.audioUrl && urlKeyMap.has(cue.audioUrl)) {
        cue.audioKey = urlKeyMap.get(cue.audioUrl);
      }
    }

    const projectJsonBytes = textEncoder.encode(JSON.stringify(manifest, null, 2));
    entries.unshift({ name: 'project.json', data: projectJsonBytes });
    return createZipBlob(entries);
  }

  async function importFullZip(file) {
    const buf = await file.arrayBuffer();
    const files = parseZipStore(buf);
    if (!files.has('project.json')) {
      throw new Error('백업 파일 안에 project.json이 없습니다.');
    }
    const manifest = JSON.parse(textDecoder.decode(files.get('project.json')));
    if (!manifest || !manifest.project || !Array.isArray(manifest.project.cues)) {
      throw new Error('프로젝트 형식이 올바르지 않습니다.');
    }

    const audioMap = manifest.audioMap || {};
    let restoredCount = 0;

    for (const [audioKey, info] of Object.entries(audioMap)) {
      if (!info || !info.path || !files.has(info.path)) continue;
      const bytes = files.get(info.path);
      const mime = info.type || guessMime(info.name || info.path);
      const blob = new Blob([bytes], { type: mime });
      await saveAudioFile(audioKey, {
        name: info.name || info.path,
        type: mime,
        blob,
        duration: info.duration || 0
      });
      restoredCount++;
    }

    await saveProject(manifest.project);
    return { project: manifest.project, restoredCount };
  }

  global.CueStorage = {
    saveProject,
    loadProject,
    saveAudioFile,
    getAudioFile,
    listAudioKeys,
    deleteAudioFile,
    clearAllAudioFiles,
    exportFullZip,
    importFullZip,
    createZipBlob,
    parseZipStore
  };
})(window);
