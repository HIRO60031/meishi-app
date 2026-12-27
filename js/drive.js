/**
 * Google Drive 保存・双方向同期モジュール（Google Identity Services + Drive API v3）
 * 保存先: マイドライブ/MeishiHub_Data/
 *   - cards.json（名刺メタデータ・メモ・取り込み日時・削除履歴）
 *   - images/<cardId>_front.jpg, <cardId>_back.jpg
 */
window.MeishiDrive = (function () {
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const ROOT_FOLDER_NAME = 'MeishiHub_Data';
  const IMAGES_FOLDER_NAME = 'images';
  const DATA_FILE_NAME = 'cards.json';

  let tokenClient = null;
  let accessToken = null;
  let tokenExpiresAt = 0;
  let rootFolderId = null;
  let imagesFolderId = null;
  let isSyncing = false;

  function isConnected() {
    return Boolean(accessToken && Date.now() < tokenExpiresAt - 15000);
  }

  function disconnect() {
    if (accessToken && window.google && window.google.accounts && window.google.accounts.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(accessToken);
      } catch (_) {}
    }
    accessToken = null;
    tokenExpiresAt = 0;
    rootFolderId = null;
    imagesFolderId = null;
    window.MeishiDB.saveSettings({ driveUserEmail: '' });
  }

  function connect(clientId, promptMode = 'consent') {
    return new Promise((resolve, reject) => {
      const id = (clientId || '').trim();
      if (!id) {
        reject(new Error('Google OAuth クライアントIDを設定画面で入力してください。'));
        return;
      }
      if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
        reject(new Error('Google認証ライブラリを読み込めませんでした。インターネット接続とHTTP/HTTPSアクセスを確認してください。'));
        return;
      }

      try {
        tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: id,
          scope: SCOPE,
          callback: async (resp) => {
            if (resp.error) {
              reject(new Error(`Googleログイン失敗: ${resp.error}`));
              return;
            }
            accessToken = resp.access_token;
            tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3500) * 1000;
            rootFolderId = null;
            imagesFolderId = null;

            let email = '';
            try {
              const about = await driveFetchJson('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)');
              email = (about && about.user && about.user.emailAddress) || '';
              window.MeishiDB.saveSettings({ driveUserEmail: email });
            } catch (_) {}

            resolve({ email });
          }
        });
        tokenClient.requestAccessToken({ prompt: promptMode });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function driveFetch(url, options = {}) {
    if (!isConnected()) {
      throw new Error('Google Driveの認証が切れています。再度連携してください。');
    }
    const headers = Object.assign({}, options.headers || {}, {
      Authorization: `Bearer ${accessToken}`
    });
    const res = await fetch(url, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      accessToken = null;
      tokenExpiresAt = 0;
      throw new Error('Google Driveの認証期限が切れました。設定画面から再連携してください。');
    }
    if (!res.ok) {
      let msg = `Drive API HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch (_) {}
      throw new Error(msg);
    }
    return res;
  }

  async function driveFetchJson(url, options = {}) {
    const res = await driveFetch(url, options);
    return res.json();
  }

  async function findFile(query) {
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name,modifiedTime)&pageSize=100`;
    const data = await driveFetchJson(url);
    return data.files || [];
  }

  async function ensureFolder(name, parentId = null) {
    let q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    if (parentId) q += ` and '${parentId}' in parents`;
    const found = await findFile(q);
    if (found.length > 0) return found[0].id;

    const metadata = {
      name,
      mimeType: 'application/vnd.google-apps.folder'
    };
    if (parentId) metadata.parents = [parentId];

    const created = await driveFetchJson('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata)
    });
    return created.id;
  }

  async function ensureAppFolders() {
    if (!rootFolderId) {
      rootFolderId = await ensureFolder(ROOT_FOLDER_NAME, null);
    }
    if (!imagesFolderId) {
      imagesFolderId = await ensureFolder(IMAGES_FOLDER_NAME, rootFolderId);
    }
    return { rootFolderId, imagesFolderId };
  }

  async function uploadMultipart(existingFileId, metadata, blob, contentType) {
    const boundary = '-------meishihub_' + Date.now().toString(36);
    const metaPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
    const dataHeader = `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`;
    const closing = `\r\n--${boundary}--`;

    const bodyBlob = new Blob([metaPart, dataHeader, blob, closing], {
      type: `multipart/related; boundary=${boundary}`
    });

    const url = existingFileId
      ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart&fields=id,modifiedTime`
      : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime`;

    return driveFetchJson(url, {
      method: existingFileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: bodyBlob
    });
  }

  function dataUrlToBlob(dataUrl) {
    const parts = dataUrl.split(',');
    const mimeMatch = /:([^;]+);/.exec(parts[0]);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const bin = atob(parts[1]);
    const len = bin.length;
    const arr = new Uint8Array(len);
    for (let i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  /**
   * Google Drive との双方向同期（メタデータマージ＋画像差分アップロード/ダウンロード）
   */
  async function syncAll(onProgress) {
    if (isSyncing) return { skipped: true };
    if (!isConnected()) {
      throw new Error('Google Driveに接続されていません');
    }
    isSyncing = true;
    const report = (msg) => onProgress && onProgress(msg);

    try {
      report('Google Driveフォルダを確認中...');
      const { rootFolderId: rootId, imagesFolderId: imgFolderId } = await ensureAppFolders();

      // 暗号化設定を確認
      const secCfg = window.MeishiSecurity ? window.MeishiSecurity.getConfig() : {};
      const useEncrypt = Boolean(secCfg.driveEncryptEnabled && secCfg.driveEncryptPassphrase);
      if (secCfg.driveEncryptEnabled && !secCfg.driveEncryptPassphrase) {
        throw new Error('Google Drive暗号化がONですがパスフレーズが未設定です。「設定」で入力してください。');
      }

      // 1. Drive上の cards.json を検索・取得
      const dataFiles = await findFile(`name='${DATA_FILE_NAME}' and '${rootId}' in parents and trashed=false`);
      const remoteDataFile = dataFiles[0] || null;

      let remoteCards = [];
      let remoteSyncedSettings = null;
      if (remoteDataFile) {
        report('Google Driveの名刺データを読み込み中...');
        const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${remoteDataFile.id}?alt=media`);
        let json = await res.json();
        if (json && json.meishiEncrypted) {
          report('暗号化データを復号中...');
          const plain = await window.MeishiSecurity.decryptText(json, secCfg.driveEncryptPassphrase);
          json = JSON.parse(plain);
        }
        if (json && Array.isArray(json.cards)) {
          remoteCards = json.cards;
        }
        if (json && json.syncedSettings && typeof json.syncedSettings === 'object') {
          remoteSyncedSettings = json.syncedSettings;
        }
      }

      // 1.5 OCR設定（APIキー・モデル）のPC⇄携帯双方向マージ
      let ocrSettingsUpdated = false;
      const mergedOcrSettings = mergeSyncedOcrSettings(remoteSyncedSettings);
      if (mergedOcrSettings.appliedFromRemote) {
        ocrSettingsUpdated = true;
      }

      // 2. ローカル名刺データと updatedAt ベースでスマートマージ
      const localCards = await window.MeishiDB.getAllCards(true);
      const mergedMap = new Map();

      localCards.forEach((c) => mergedMap.set(c.id, c));
      let downloadedMeta = 0;

      remoteCards.forEach((rc) => {
        const lc = mergedMap.get(rc.id);
        if (!lc) {
          mergedMap.set(rc.id, rc);
          downloadedMeta++;
        } else {
          const lt = new Date(lc.updatedAt || 0).getTime();
          const rt = new Date(rc.updatedAt || 0).getTime();
          if (rt > lt) {
            mergedMap.set(rc.id, rc);
            downloadedMeta++;
          }
        }
      });

      const mergedCards = Array.from(mergedMap.values());

      // マージ結果をローカルDBに反映
      for (const card of mergedCards) {
        await window.MeishiDB.saveCard(card, null);
      }

      // 3. 画像フォルダの一覧を取得して差分同期（暗号化ON時は .enc として完全暗号化保存）
      report('名刺画像を同期中...');
      const remoteImageFiles = await findFile(`'${imgFolderId}' in parents and trashed=false`);
      const remoteImageByName = new Map();
      remoteImageFiles.forEach((f) => remoteImageByName.set(f.name, f));

      let uploadedImages = 0;
      let downloadedImages = 0;

      for (const card of mergedCards) {
        if (card.deletedAt) continue;

        for (const side of ['front', 'back']) {
          const hasFlag = side === 'front' ? card.hasFrontImage : card.hasBackImage;
          if (!hasFlag) continue;

          const encName = `${card.id}_${side}.enc`;
          const jpgName = `${card.id}_${side}.jpg`;
          const localImg = await window.MeishiDB.getImage(card.id, side);
          const remoteEnc = remoteImageByName.get(encName);
          const remoteJpg = remoteImageByName.get(jpgName);

          if (localImg) {
            if (useEncrypt && !remoteEnc) {
              const envelope = await window.MeishiSecurity.encryptText(localImg, secCfg.driveEncryptPassphrase);
              const blob = new Blob([JSON.stringify(envelope)], { type: 'application/json' });
              await uploadMultipart(null, { name: encName, parents: [imgFolderId] }, blob, 'application/json');
              uploadedImages++;
            } else if (!useEncrypt && !remoteJpg && !remoteEnc) {
              const blob = dataUrlToBlob(localImg);
              await uploadMultipart(null, { name: jpgName, parents: [imgFolderId] }, blob, blob.type || 'image/jpeg');
              uploadedImages++;
            }
          } else if (remoteEnc) {
            const imgRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${remoteEnc.id}?alt=media`);
            const envelope = await imgRes.json();
            const dataUrl = await window.MeishiSecurity.decryptText(envelope, secCfg.driveEncryptPassphrase);
            await window.MeishiDB.saveImage(card.id, side, dataUrl);
            downloadedImages++;
          } else if (remoteJpg) {
            const imgRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${remoteJpg.id}?alt=media`);
            const blob = await imgRes.blob();
            const dataUrl = await blobToDataUrl(blob);
            await window.MeishiDB.saveImage(card.id, side, dataUrl);
            downloadedImages++;
          }
        }
      }

      // 4. 最新 cards.json を Drive へ保存（暗号化ONならAES-256-GCMで暗号化）
      report(useEncrypt ? '名刺データを暗号化してGoogle Driveへ保存中...' : '名刺データをGoogle Driveへ保存中...');
      const payloadObj = {
        app: 'MeishiHub',
        version: 1,
        syncedAt: new Date().toISOString(),
        cards: mergedCards
      };
      if (mergedOcrSettings.outbound) {
        payloadObj.syncedSettings = mergedOcrSettings.outbound;
      }
      const outJsonText = useEncrypt
        ? JSON.stringify(await window.MeishiSecurity.encryptText(JSON.stringify(payloadObj), secCfg.driveEncryptPassphrase))
        : JSON.stringify(payloadObj, null, 2);

      const jsonBlob = new Blob([outJsonText], { type: 'application/json' });

      const meta = remoteDataFile
        ? { name: DATA_FILE_NAME }
        : { name: DATA_FILE_NAME, parents: [rootId] };

      await uploadMultipart(remoteDataFile ? remoteDataFile.id : null, meta, jsonBlob, 'application/json');

      const now = new Date().toISOString();
      window.MeishiDB.saveSettings({ lastSyncAt: now });

      return {
        totalCards: mergedCards.filter((c) => !c.deletedAt).length,
        downloadedMeta,
        uploadedImages,
        downloadedImages,
        ocrSettingsUpdated,
        syncedAt: now
      };
    } finally {
      isSyncing = false;
    }
  }

  /**
   * PC・携帯間でOCR設定（Gemini APIキー・モデル）を updatedAt ベースで双方向マージ
   */
  function mergeSyncedOcrSettings(remoteSynced) {
    const local = window.MeishiDB.getSettings();
    const syncEnabled = local.syncOcrSettingsToDrive !== false;
    if (!syncEnabled) {
      return { appliedFromRemote: false, outbound: remoteSynced || null };
    }

    const localHasKey = Boolean((local.geminiApiKey || '').trim());
    const remoteHasKey = Boolean(remoteSynced && (remoteSynced.geminiApiKey || '').trim());
    const localTs = new Date(local.settingsUpdatedAt || local.ocrSavedAt || 0).getTime();
    const remoteTs = new Date((remoteSynced && remoteSynced.updatedAt) || 0).getTime();

    // リモートにキーがあり、ローカルが空 or リモートの方が新しい場合はリモートを採用して携帯/PCに反映
    if (remoteSynced && ((!localHasKey && remoteHasKey) || (remoteTs > localTs && remoteHasKey))) {
      const updatedAt = remoteSynced.updatedAt || new Date().toISOString();
      window.MeishiDB.saveSettings({
        geminiApiKey: (remoteSynced.geminiApiKey || '').trim(),
        geminiModel: remoteSynced.geminiModel || local.geminiModel || 'gemini-2.5-flash',
        settingsUpdatedAt: updatedAt,
        ocrSavedAt: updatedAt
      });
      return {
        appliedFromRemote: true,
        outbound: {
          geminiApiKey: (remoteSynced.geminiApiKey || '').trim(),
          geminiModel: remoteSynced.geminiModel || 'gemini-2.5-flash',
          updatedAt
        }
      };
    }

    // ローカルにキーがあれば（リモートが空 or ローカルの方が新しい）リモートへ反映
    if (localHasKey) {
      return {
        appliedFromRemote: false,
        outbound: {
          geminiApiKey: local.geminiApiKey.trim(),
          geminiModel: local.geminiModel || 'gemini-2.5-flash',
          updatedAt: local.settingsUpdatedAt || local.ocrSavedAt || new Date().toISOString()
        }
      };
    }

    return { appliedFromRemote: false, outbound: remoteSynced || null };
  }

  return {
    isConnected,
    connect,
    disconnect,
    syncAll,
    _test: { mergeSyncedOcrSettings }
  };
})();
