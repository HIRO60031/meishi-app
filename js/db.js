/**
 * IndexedDB ローカルストレージ & 設定・エクスポート管理
 * 名刺メタデータ（cards）と画像データ（images）を分離して高速動作を実現します
 */
window.MeishiDB = (function () {
  const DB_NAME = 'MeishiHubDB';
  const DB_VERSION = 2;
  const SETTINGS_KEY = 'meishihub_settings_v1';

  let dbPromise = null;
  let memorySettings = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('cards')) {
          const store = db.createObjectStore('cards', { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
          store.createIndex('capturedAt', 'capturedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('images')) {
          db.createObjectStore('images', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function generateId() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'card_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }

  async function getAllCards(includeDeleted = false) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('cards', 'readonly');
      const req = tx.objectStore('cards').getAll();
      req.onsuccess = () => {
        const items = req.result || [];
        resolve(includeDeleted ? items : items.filter((c) => !c.deletedAt));
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function getCard(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('cards', 'readonly');
      const req = tx.objectStore('cards').get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  function buildCardRecord(card, images = null) {
    const now = new Date().toISOString();
    const record = {
      id: card.id || generateId(),
      category: card.category === 'sub' ? 'sub' : 'main',
      isCurrentRep: card.isCurrentRep !== false,
      name: (card.name || '').trim(),
      nameKana: (card.nameKana || '').trim(),
      company: (card.company || '').trim(),
      companyKana: (card.companyKana || '').trim(),
      industry: (card.industry || '').trim(),
      department: (card.department || '').trim(),
      title: (card.title || '').trim(),
      email: (card.email || '').trim(),
      phone: (card.phone || '').trim(),
      mobile: (card.mobile || '').trim(),
      fax: (card.fax || '').trim(),
      postalCode: (card.postalCode || '').trim(),
      address: (card.address || '').trim(),
      website: (card.website || '').trim(),
      metAt: (card.metAt || '').trim(),
      tags: Array.isArray(card.tags) ? card.tags : [],
      memos: Array.isArray(card.memos) ? card.memos : [],
      starred: Boolean(card.starred),
      hasFrontImage: Boolean(card.hasFrontImage),
      hasBackImage: Boolean(card.hasBackImage),
      frontImageHash: card.frontImageHash || '',
      backImageHash: card.backImageHash || '',
      capturedAt: card.capturedAt || now,
      createdAt: card.createdAt || now,
      updatedAt: card.updatedAt || now,
      deletedAt: card.deletedAt || null
    };

    if (images) {
      if (images.front !== undefined) {
        if (images.front) {
          record.hasFrontImage = true;
          record.frontImageHash = computeQuickHash(images.front);
        } else {
          record.hasFrontImage = false;
          record.frontImageHash = '';
        }
      }
      if (images.back !== undefined) {
        if (images.back) {
          record.hasBackImage = true;
          record.backImageHash = computeQuickHash(images.back);
        } else {
          record.hasBackImage = false;
          record.backImageHash = '';
        }
      }
    }

    return record;
  }

  async function saveCard(card, images = null) {
    const db = await openDB();
    const now = new Date().toISOString();
    const record = buildCardRecord(card, images);

    await new Promise((resolve, reject) => {
      const tx = db.transaction(['cards', 'images'], 'readwrite');
      tx.objectStore('cards').put(record);

      if (images) {
        const imgStore = tx.objectStore('images');
        if (images.front !== undefined) {
          const key = `${record.id}_front`;
          if (images.front) {
            imgStore.put({ key, dataUrl: images.front, updatedAt: now });
          } else {
            imgStore.delete(key);
          }
        }
        if (images.back !== undefined) {
          const key = `${record.id}_back`;
          if (images.back) {
            imgStore.put({ key, dataUrl: images.back, updatedAt: now });
          } else {
            imgStore.delete(key);
          }
        }
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return record;
  }

  async function softDeleteCard(id) {
    const existing = await getCard(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    existing.deletedAt = now;
    existing.updatedAt = now;
    return saveCard(existing);
  }

  async function getImage(cardId, side = 'front') {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readonly');
      const req = tx.objectStore('images').get(`${cardId}_${side}`);
      req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveImage(cardId, side, dataUrl) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readwrite');
      const store = tx.objectStore('images');
      if (dataUrl) {
        store.put({ key: `${cardId}_${side}`, dataUrl, updatedAt: new Date().toISOString() });
      } else {
        store.delete(`${cardId}_${side}`);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getAllImagesMap() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('images', 'readonly');
      const req = tx.objectStore('images').getAll();
      req.onsuccess = () => {
        const map = {};
        (req.result || []).forEach((item) => {
          map[item.key] = item.dataUrl;
        });
        resolve(map);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function clearAllData() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['cards', 'images'], 'readwrite');
      tx.objectStore('cards').clear();
      tx.objectStore('images').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getLocalCounts() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(['cards', 'images'], 'readonly');
        const cReq = tx.objectStore('cards').count();
        const iReq = tx.objectStore('images').count();
        let cardsCount = 0;
        let imagesCount = 0;
        cReq.onsuccess = () => { cardsCount = cReq.result || 0; };
        iReq.onsuccess = () => { imagesCount = iReq.result || 0; };
        tx.oncomplete = () => resolve({ cards: cardsCount, images: imagesCount });
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      return { cards: 0, images: 0 };
    }
  }

  function computeQuickHash(str) {
    if (!str) return '';
    let h = 5381;
    const step = Math.max(1, Math.floor(str.length / 500));
    for (let i = 0; i < str.length; i += step) {
      h = ((h << 5) + h) ^ str.charCodeAt(i);
    }
    return `${str.length}_${(h >>> 0).toString(16)}`;
  }

  // ========== 設定管理（メモリ＋localStorage＋IndexedDB 3層永続化） ==========
  function getDefaultSettings() {
    return {
      geminiApiKey: '',
      geminiModel: 'gemini-3.5-flash-lite',
      googleClientId: '',
      autoSyncDrive: true,
      driveOnlyMode: true, // Google Driveのみ保存（送信成功後に携帯データを自動消去）
      syncOcrSettingsToDrive: true,
      lastSyncAt: null,
      driveUserEmail: '',
      cameraMode: 'native', // 'native'（標準カメラ直接起動・推奨）| 'inapp'（アプリ内カメラ）
      ocrSavedAt: null,
      settingsUpdatedAt: null
    };
  }

  function getSettings() {
    const defaults = getDefaultSettings();
    let stored = null;
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch (_) {}
    return Object.assign(defaults, stored || {}, memorySettings || {});
  }

  async function persistSettingsToIDB(settingsObj) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put({ key: SETTINGS_KEY, value: settingsObj, updatedAt: new Date().toISOString() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function hydrateSettingsFromDB() {
    try {
      const db = await openDB();
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction('settings', 'readonly');
        const req = tx.objectStore('settings').get(SETTINGS_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (record && record.value) {
        let localRaw = null;
        try {
          localRaw = localStorage.getItem(SETTINGS_KEY);
        } catch (_) {}
        const localObj = localRaw ? JSON.parse(localRaw) : {};
        // localStorage にキーが消えていて IDB にある場合は自動復元
        const merged = Object.assign(getDefaultSettings(), record.value, localObj);
        if (!merged.geminiApiKey && record.value.geminiApiKey) {
          merged.geminiApiKey = record.value.geminiApiKey;
        }
        if (!merged.googleClientId && record.value.googleClientId) {
          merged.googleClientId = record.value.googleClientId;
        }
        memorySettings = merged;
        try {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
        } catch (_) {}
        return merged;
      }
    } catch (_) {}
    return getSettings();
  }

  function saveSettings(partial) {
    const prev = getSettings();
    const merged = Object.assign(prev, partial);
    if (
      (partial.geminiApiKey !== undefined || partial.geminiModel !== undefined) &&
      partial.settingsUpdatedAt === undefined
    ) {
      merged.settingsUpdatedAt = new Date().toISOString();
    }
    memorySettings = merged;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
    } catch (_) {}
    // 非同期でIndexedDBにも二重保存
    persistSettingsToIDB(merged);
    return merged;
  }

  /**
   * PC ⇄ 携帯 間で設定を一括移行するための設定コード生成・復元
   */
  function exportSettingsCode() {
    const s = getSettings();
    const payload = {
      v: 1,
      geminiApiKey: s.geminiApiKey || '',
      geminiModel: s.geminiModel || 'gemini-2.5-flash',
      googleClientId: s.googleClientId || ''
    };
    const json = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'MEISHI_CFG:' + btoa(bin);
  }

  function importSettingsCode(codeStr) {
    const trimmed = String(codeStr || '').trim();
    if (!trimmed.startsWith('MEISHI_CFG:')) {
      throw new Error('設定コードの形式が正しくありません（MEISHI_CFG: で始まる文字列を貼り付けてください）');
    }
    const b64 = trimmed.slice('MEISHI_CFG:'.length).trim();
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const json = new TextDecoder().decode(bytes);
    const data = JSON.parse(json);
    if (!data || typeof data !== 'object') {
      throw new Error('設定コードを読み込めませんでした');
    }
    const now = new Date().toISOString();
    const patch = {
      settingsUpdatedAt: now,
      ocrSavedAt: now
    };
    if (typeof data.geminiApiKey === 'string' && data.geminiApiKey.trim()) {
      patch.geminiApiKey = data.geminiApiKey.trim();
    }
    if (typeof data.geminiModel === 'string' && data.geminiModel.trim()) {
      patch.geminiModel = data.geminiModel.trim();
    }
    if (typeof data.googleClientId === 'string' && data.googleClientId.trim()) {
      patch.googleClientId = data.googleClientId.trim();
    }
    return saveSettings(patch);
  }

  // ========== エクスポート / インポート ==========
  async function exportFullBackupJson() {
    const cards = await getAllCards(false);
    const images = await getAllImagesMap();
    return JSON.stringify(
      {
        app: 'MeishiHub',
        version: 1,
        exportedAt: new Date().toISOString(),
        cards,
        images
      },
      null,
      2
    );
  }

  async function importFullBackupJson(jsonText) {
    const data = JSON.parse(jsonText);
    if (!data || !Array.isArray(data.cards)) {
      throw new Error('バックアップJSONの形式が正しくありません');
    }
    const images = data.images || {};
    let importedCount = 0;
    for (const card of data.cards) {
      const front = images[`${card.id}_front`];
      const back = images[`${card.id}_back`];
      const imgPayload = {};
      if (front) imgPayload.front = front;
      if (back) imgPayload.back = back;
      await saveCard(card, Object.keys(imgPayload).length ? imgPayload : null);
      importedCount++;
    }
    return importedCount;
  }

  function buildCsv(cards) {
    const headers = [
      '区分', '現担当', '氏名', '氏名ふりがな', '会社名', '会社ふりがな', '会社系統・業種', '部署', '役職',
      'メール', '携帯電話', '固定電話', 'FAX', '郵便番号', '住所',
      'Webサイト', '交換場所', 'タグ', 'メモ', '取り込み日時', 'お気に入り'
    ];
    const esc = (v) => {
      const s = String(v == null ? '' : v).replace(/"/g, '""');
      return `"${s}"`;
    };
    const rows = [headers.map(esc).join(',')];
    cards.forEach((c) => {
      const memoText = (c.memos || [])
        .map((m) => `[${window.MeishiKana.formatDateTime(m.createdAt)}] ${m.text}`)
        .join(' / ');
      rows.push(
        [
          c.category === 'sub' ? 'サブ' : 'メイン',
          c.isCurrentRep === false ? 'OFF(旧担当)' : 'ON(現担当)',
          c.name, c.nameKana, c.company, c.companyKana, c.industry || '', c.department, c.title,
          c.email, c.mobile, c.phone, c.fax, c.postalCode, c.address,
          c.website, c.metAt, (c.tags || []).join(' '), memoText,
          window.MeishiKana.formatDateTime(c.capturedAt), c.starred ? '★' : ''
        ]
          .map(esc)
          .join(',')
      );
    });
    return '\uFEFF' + rows.join('\r\n');
  }

  function buildVCard(card) {
    const lines = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${card.name || ''}`,
      `N:${card.name || ''};;;;`
    ];
    if (card.nameKana) lines.push(`X-PHONETIC-LAST-NAME:${card.nameKana}`);
    if (card.company) lines.push(`ORG:${card.company}${card.department ? ';' + card.department : ''}`);
    if (card.title) lines.push(`TITLE:${card.title}`);
    if (card.mobile) lines.push(`TEL;TYPE=CELL:${card.mobile}`);
    if (card.phone) lines.push(`TEL;TYPE=WORK,VOICE:${card.phone}`);
    if (card.fax) lines.push(`TEL;TYPE=WORK,FAX:${card.fax}`);
    if (card.email) lines.push(`EMAIL;TYPE=WORK:${card.email}`);
    if (card.address || card.postalCode) {
      lines.push(`ADR;TYPE=WORK:;;${card.address || ''};;;;${card.postalCode || ''}`);
    }
    if (card.website) lines.push(`URL:${card.website}`);
    if (card.memos && card.memos.length) {
      const note = card.memos.map((m) => m.text).join(' / ').replace(/\r?\n/g, '\\n');
      lines.push(`NOTE:${note}`);
    }
    lines.push('END:VCARD');
    return lines.join('\r\n');
  }

  return {
    generateId,
    buildCardRecord,
    getAllCards,
    getCard,
    saveCard,
    softDeleteCard,
    getImage,
    saveImage,
    getAllImagesMap,
    clearAllData,
    getLocalCounts,
    getSettings,
    saveSettings,
    hydrateSettingsFromDB,
    exportSettingsCode,
    importSettingsCode,
    exportFullBackupJson,
    importFullBackupJson,
    buildCsv,
    buildVCard
  };
})();
