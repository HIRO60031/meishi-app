/**
 * MeishiHub メインアプリケーション
 * Eight / MyBridge 風のモバイルファーストUI・五十音振分・カメラ・OCR・メモ・Google Drive同期を統合
 */
(function () {
  const state = {
    allCards: [], // メモリ上の全名刺（論理削除含む：Drive専用モード時の差分送信に使用）
    cards: [], // 表示対象のアクティブ名刺
    imageCache: new Map(), // `${cardId}_${side}` -> dataUrl（RAMキャッシュのみ）
    dirtyImageKeys: new Set(), // Drive未送信の画像キー
    view: 'cards', // 'cards' | 'companies' | 'favorites' | 'settings'
    sortBy: 'name', // 'name' | 'company' | 'capturedAt'
    sortDir: 'asc', // 'asc' | 'desc'
    searchQuery: '',
    activeTag: '',
    favMode: 'starred', // 'starred' | 'memos' | 'recent'
    expandedSections: new Set(), // 展開中のセクション（五十音行・月別）キー集合（初期はすべて折りたたみ）
    expandedCompanies: new Set(), // 展開中の会社カードキー集合（初期はすべて折りたたみ）
    expandedSubGroups: new Set(), // 展開中のグループ内「その他（サブ）」キー集合（画面移動で全自動折りたたみ）
    selectedCardId: null,
    detailSide: 'front',
    editor: {
      cardId: null,
      category: 'main',
      isCurrentRep: true,
      frontImage: null,
      backImage: null,
      origFrontImage: null,
      origBackImage: null,
      activeSide: 'front',
      existingMemos: [],
      existingStarred: false,
      existingCreatedAt: null,
      duplicateMatches: []
    },
    lightbox: {
      front: null,
      back: null,
      side: 'front'
    },
    deferredInstallPrompt: null,
    autoSyncTimer: null,
    loadingThumbIds: new Set(),
    remindedReconnectForImages: false
  };

  // ========== ユーティリティ ==========
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }
  window.MeishiAppToast = showToast;

  function isDesktopLayout() {
    return window.innerWidth >= 860;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 200);
  }

  function isDriveOnlyMode() {
    return window.MeishiDB.getSettings().driveOnlyMode !== false;
  }

  function collapseAllLists() {
    state.expandedSections.clear();
    state.expandedCompanies.clear();
    state.expandedSubGroups.clear();
  }

  const MAX_RAM_IMAGES = 24; // RAM圧迫によるAndroidカメラ復帰時のタブ強制再起動を防ぐLRU上限

  function setCachedImage(key, dataUrl) {
    if (!key) return;
    if (!dataUrl) {
      state.imageCache.delete(key);
      return;
    }
    if (state.imageCache.has(key)) {
      state.imageCache.delete(key);
    }
    state.imageCache.set(key, dataUrl);
    if (state.imageCache.size > MAX_RAM_IMAGES) {
      for (const oldKey of state.imageCache.keys()) {
        if (state.imageCache.size <= MAX_RAM_IMAGES) break;
        if (state.dirtyImageKeys.has(oldKey)) continue;
        state.imageCache.delete(oldKey);
      }
    }
  }

  function releaseMemoryForCamera(keepDirty = true) {
    let released = 0;
    for (const key of Array.from(state.imageCache.keys())) {
      if (keepDirty && state.dirtyImageKeys.has(key)) continue;
      state.imageCache.delete(key);
      released++;
    }
    // 画面上の展開サムネイルのデコード済みBitmapメモリも一時解放してAndroid LMKを回避
    if (state.expandedSections.size > 0 || state.expandedCompanies.size > 0 || state.expandedSubGroups.size > 0) {
      collapseAllLists();
      renderCurrentView();
    }
    updateStorageStats();
    return released;
  }

  async function getCachedImage(cardId, side = 'front') {
    const key = `${cardId}_${side}`;
    if (state.imageCache.has(key)) {
      const hit = state.imageCache.get(key);
      // LRU更新
      state.imageCache.delete(key);
      state.imageCache.set(key, hit);
      return hit;
    }
    let dataUrl = null;
    try {
      dataUrl = await window.MeishiDB.getImage(cardId, side);
    } catch (_) {}
    if (!dataUrl && window.MeishiDrive.isConnected()) {
      dataUrl = await window.MeishiDrive.fetchImageToMemory(cardId, side);
    }
    if (dataUrl) setCachedImage(key, dataUrl);
    return dataUrl;
  }

  async function preloadThumbnails(cards) {
    // 起動時にRAMを圧迫しないよう、ローカルIndexedDBからは最新12件のみ事前キャッシュ（残りは展開時にオンデマンド読込）
    const targets = (cards || [])
      .filter((c) => c.hasFrontImage && !state.imageCache.has(`${c.id}_front`))
      .slice(0, Math.min(12, MAX_RAM_IMAGES));
    await Promise.all(
      targets.map(async (c) => {
        try {
          const img = await window.MeishiDB.getImage(c.id, 'front');
          if (img) setCachedImage(`${c.id}_front`, img);
        } catch (_) {}
      })
    );
  }

  /**
   * 展開されて画面に表示中の名刺サムネイルをオンデマンド取得し、該当カードへ即時反映する
   * （31枚目以降やDrive専用保存モードの名刺も展開時に確実に写真を表示）
   */
  async function hydrateVisibleThumbnails(container) {
    if (!container) return;
    const thumbBoxes = Array.from(container.querySelectorAll('.card-thumb[data-thumb-card]')).filter(
      (box) => !box.closest('.hidden')
    );
    if (thumbBoxes.length === 0) return;

    const toFetch = [];
    const seenIds = new Set();
    let needsReconnectNotice = false;

    for (const thumbBox of thumbBoxes) {
      const id = thumbBox.dataset.thumbCard;
      if (!id) continue;
      const card = state.cards.find((c) => c.id === id);
      if (!card || !card.hasFrontImage) continue;

      const key = `${id}_front`;
      if (state.imageCache.has(key)) {
        // キャッシュ済みだがまだ<img>になっていない場合は即差し替え
        if (!thumbBox.querySelector('img')) {
          thumbBox.classList.remove('thumb-loading');
          thumbBox.innerHTML = `<img src="${state.imageCache.get(key)}" alt="${escapeHtml(card.name)}" loading="lazy" />`;
        }
        continue;
      }

      if (state.loadingThumbIds.has(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      toFetch.push(card);
    }

    if (toFetch.length === 0) return;

    const CONCURRENCY = 6;
    let cursor = 0;

    async function worker() {
      while (cursor < toFetch.length) {
        const card = toFetch[cursor++];
        state.loadingThumbIds.add(card.id);
        try {
          const dataUrl = await getCachedImage(card.id, 'front');
          const boxes = document.querySelectorAll(`.card-thumb[data-thumb-card="${CSS.escape(card.id)}"]`);
          if (dataUrl) {
            boxes.forEach((box) => {
              box.classList.remove('thumb-loading');
              box.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(card.name)}" loading="lazy" />`;
            });
          } else {
            boxes.forEach((box) => box.classList.remove('thumb-loading'));
            if (!window.MeishiDrive.isConnected() && window.MeishiDB.getSettings().googleClientId) {
              needsReconnectNotice = true;
            }
          }
        } finally {
          state.loadingThumbIds.delete(card.id);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, worker));

    if (needsReconnectNotice && !state.remindedReconnectForImages) {
      state.remindedReconnectForImages = true;
      showToast('未表示の名刺写真を読み込むには、右上の「再連携」をタップしてください');
    }
  }

  function refreshUIFromMemory() {
    state.cards = state.allCards.filter((c) => !c.deletedAt);
    document.getElementById('card-count-badge').textContent = `${state.cards.length}枚`;
    updateStorageStats();
    updateDuplicateBanner();
    renderTagFilterBar();
    renderCurrentView();

    const dupModal = document.getElementById('modal-duplicates');
    if (dupModal && !dupModal.classList.contains('hidden')) {
      renderDuplicatesModal();
    }

    if (state.selectedCardId) {
      const exists = state.cards.find((c) => c.id === state.selectedCardId);
      if (exists) {
        if (isDesktopLayout() || !document.getElementById('modal-detail').classList.contains('hidden')) {
          renderDetail(exists);
        }
      } else {
        state.selectedCardId = null;
        closeMobileDetail();
        renderDesktopEmptyDetail();
      }
    }
  }

  // ========== データ読み込み & フィルタ ==========
  async function loadCards() {
    let localAll = [];
    try {
      localAll = await window.MeishiDB.getAllCards(true);
    } catch (_) {}

    // Drive専用モードで既にメモリ上にDrive由来の名刺がある場合はローカル未送信分とマージ
    if (isDriveOnlyMode() && window.MeishiDrive.isConnected() && state.allCards.length > 0) {
      const map = new Map();
      state.allCards.forEach((c) => map.set(c.id, c));
      localAll.forEach((c) => {
        const cur = map.get(c.id);
        if (!cur || new Date(c.updatedAt || 0).getTime() > new Date(cur.updatedAt || 0).getTime()) {
          map.set(c.id, c);
        }
      });
      state.allCards = Array.from(map.values());
    } else {
      state.allCards = localAll;
    }

    state.cards = state.allCards.filter((c) => !c.deletedAt);
    await preloadThumbnails(state.cards);
    refreshUIFromMemory();
  }

  /**
   * 名刺の追加・更新・削除を保存する統合ハンドラ
   * Driveのみ保存モード＋連携中: メモリ更新 → 即座にGoogle Drive送信 → 送信完了後に携帯端末データを自動消去
   * 未連携または送信失敗時: 安全のため一時保存し、次回Drive送信成功時に携帯から消去
   */
  async function persistCardMutation(cardInput, imagesPayload = null, toastMessage = '') {
    const record = window.MeishiDB.buildCardRecord(cardInput, imagesPayload);

    // メモリ上の全名刺一覧を更新
    const idx = state.allCards.findIndex((c) => c.id === record.id);
    if (idx >= 0) state.allCards[idx] = record;
    else state.allCards.unshift(record);

    if (imagesPayload) {
      if (imagesPayload.front !== undefined) {
        if (imagesPayload.front) {
          setCachedImage(`${record.id}_front`, imagesPayload.front);
          state.dirtyImageKeys.add(`${record.id}_front`);
        } else {
          state.imageCache.delete(`${record.id}_front`);
        }
      }
      if (imagesPayload.back !== undefined) {
        if (imagesPayload.back) {
          setCachedImage(`${record.id}_back`, imagesPayload.back);
          state.dirtyImageKeys.add(`${record.id}_back`);
        } else {
          state.imageCache.delete(`${record.id}_back`);
        }
      }
    }

    if (isDriveOnlyMode() && window.MeishiDrive.isConnected()) {
      refreshUIFromMemory();
      const syncOk = await runDriveSync(true, { suppressErrorToast: true });
      if (syncOk) {
        if (toastMessage) {
          showToast(`${toastMessage}（Google Driveへ送信し携帯データは消去しました）`, 'success');
        }
        return record;
      }
      // 送信失敗時はデータ消失を防ぐため一時退避
      await window.MeishiDB.saveCard(record, imagesPayload);
      updateStorageStats();
      showToast('Drive送信に失敗したため一時保存しました。次回同期時に送信して携帯データを消去します', 'error');
      return record;
    }

    // Drive未連携時またはローカル保存モード時
    await window.MeishiDB.saveCard(record, imagesPayload);
    await loadCards();
    if (toastMessage) {
      if (isDriveOnlyMode()) {
        showToast(`${toastMessage}（Drive未連携のため一時保存中・送信完了後に携帯から自動消去されます）`, 'success');
      } else {
        showToast(toastMessage, 'success');
      }
    }
    scheduleAutoSync();
    return record;
  }

  /**
   * 複数名刺の更新・削除をまとめて1回の同期で永続化（重複統合用）
   */
  async function persistBatchCardMutations(mutations, toastMessage = '') {
    const savedRecords = [];
    for (const item of mutations) {
      const record = window.MeishiDB.buildCardRecord(item.card, item.images || null);
      savedRecords.push({ record, images: item.images || null });
      const idx = state.allCards.findIndex((c) => c.id === record.id);
      if (idx >= 0) state.allCards[idx] = record;
      else state.allCards.unshift(record);

      if (item.images) {
        if (item.images.front !== undefined) {
          if (item.images.front) {
            setCachedImage(`${record.id}_front`, item.images.front);
            state.dirtyImageKeys.add(`${record.id}_front`);
          } else {
            state.imageCache.delete(`${record.id}_front`);
          }
        }
        if (item.images.back !== undefined) {
          if (item.images.back) {
            setCachedImage(`${record.id}_back`, item.images.back);
            state.dirtyImageKeys.add(`${record.id}_back`);
          } else {
            state.imageCache.delete(`${record.id}_back`);
          }
        }
      }
    }

    if (isDriveOnlyMode() && window.MeishiDrive.isConnected()) {
      refreshUIFromMemory();
      const syncOk = await runDriveSync(true, { suppressErrorToast: true });
      if (syncOk) {
        if (toastMessage) {
          showToast(`${toastMessage}（Google Driveへ送信し携帯データは消去しました）`, 'success');
        }
        return savedRecords.map((s) => s.record);
      }
      for (const s of savedRecords) {
        await window.MeishiDB.saveCard(s.record, s.images);
      }
      updateStorageStats();
      showToast('Drive送信に失敗したため一時保存しました。次回同期時に送信して携帯データを消去します', 'error');
      return savedRecords.map((s) => s.record);
    }

    for (const s of savedRecords) {
      await window.MeishiDB.saveCard(s.record, s.images);
    }
    await loadCards();
    if (toastMessage) {
      showToast(toastMessage, 'success');
    }
    scheduleAutoSync();
    return savedRecords.map((s) => s.record);
  }

  // ========== 重複名刺の自動検出・確認・統合 ==========
  function updateDuplicateBanner() {
    const banner = document.getElementById('dup-alert-banner');
    const textEl = document.getElementById('dup-alert-text');
    if (!banner || !textEl) return;
    const groups = window.MeishiKana.findDuplicateGroups(state.cards);
    if (groups.length === 0) {
      banner.classList.add('hidden');
      return;
    }
    const totalDupCards = groups.reduce((acc, g) => acc + g.cards.length, 0);
    textEl.textContent = `会社名・氏名が一致する重複名刺が ${groups.length}組（${totalDupCards}枚）あります`;
    banner.classList.remove('hidden');
  }

  function openDuplicatesModal() {
    const modal = document.getElementById('modal-duplicates');
    if (!modal) return;
    renderDuplicatesModal();
    modal.classList.remove('hidden');
  }

  function closeDuplicatesModal() {
    const modal = document.getElementById('modal-duplicates');
    if (modal) modal.classList.add('hidden');
  }

  function buildMergedCardPayload(cards) {
    // cards は新しい順（capturedAt / updatedAt 降順）にソート済み
    const primary = cards[0];
    const others = cards.slice(1);
    const pickFirst = (field) => {
      for (const c of cards) {
        const v = c && c[field] ? String(c[field]).trim() : '';
        if (v) return v;
      }
      return '';
    };

    const tags = Array.from(
      new Set(cards.flatMap((c) => (Array.isArray(c.tags) ? c.tags : [])).filter(Boolean))
    );

    const seenMemoKeys = new Set();
    const mergedMemos = [];
    cards.forEach((c) => {
      (c.memos || []).forEach((m) => {
        if (!m || !m.text) return;
        const mKey = m.id || `${m.createdAt || ''}|${m.text}`;
        const contentKey = `${m.createdAt || ''}|${m.text}`;
        if (seenMemoKeys.has(mKey) || seenMemoKeys.has(contentKey)) return;
        seenMemoKeys.add(mKey);
        seenMemoKeys.add(contentKey);
        mergedMemos.push(m);
      });
    });
    mergedMemos.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    const earliestCreatedAt = cards.reduce((minIso, c) => {
      if (!c.createdAt) return minIso;
      if (!minIso) return c.createdAt;
      return new Date(c.createdAt).getTime() < new Date(minIso).getTime() ? c.createdAt : minIso;
    }, primary.createdAt || new Date().toISOString());

    const now = new Date().toISOString();
    const merged = Object.assign({}, primary, {
      category: cards.some((c) => c.category !== 'sub') ? 'main' : 'sub',
      isCurrentRep: cards.some((c) => c.isCurrentRep !== false),
      name: pickFirst('name'),
      nameKana: pickFirst('nameKana'),
      company: pickFirst('company'),
      companyKana: pickFirst('companyKana'),
      industry: pickFirst('industry'),
      department: pickFirst('department'),
      title: pickFirst('title'),
      email: pickFirst('email'),
      mobile: pickFirst('mobile'),
      phone: pickFirst('phone'),
      fax: pickFirst('fax'),
      postalCode: pickFirst('postalCode'),
      address: pickFirst('address'),
      website: pickFirst('website'),
      metAt: pickFirst('metAt'),
      tags,
      memos: mergedMemos,
      starred: cards.some((c) => Boolean(c.starred)),
      capturedAt: primary.capturedAt || now,
      createdAt: earliestCreatedAt,
      updatedAt: now,
      deletedAt: null
    });

    return { merged, primary, others };
  }

  async function prepareMergeMutations(group) {
    const { merged, primary, others } = buildMergedCardPayload(group.cards);
    const imagesPayload = {};
    let hasImageOverride = false;

    if (!primary.hasFrontImage) {
      const donor = others.find((c) => c.hasFrontImage);
      if (donor) {
        const img = await getCachedImage(donor.id, 'front');
        if (img) {
          imagesPayload.front = img;
          hasImageOverride = true;
        }
      }
    }
    if (!primary.hasBackImage) {
      const donor = others.find((c) => c.hasBackImage);
      if (donor) {
        const img = await getCachedImage(donor.id, 'back');
        if (img) {
          imagesPayload.back = img;
          hasImageOverride = true;
        }
      }
    }

    const now = new Date().toISOString();
    const mutations = [{ card: merged, images: hasImageOverride ? imagesPayload : null }];
    others.forEach((o) => {
      mutations.push({
        card: Object.assign({}, o, { deletedAt: now, updatedAt: now }),
        images: null
      });
    });
    return mutations;
  }

  async function mergeDuplicateGroup(groupKey) {
    const groups = window.MeishiKana.findDuplicateGroups(state.cards);
    const group = groups.find((g) => g.key === groupKey);
    if (!group || group.cards.length < 2) return;
    const mutations = await prepareMergeMutations(group);
    await persistBatchCardMutations(
      mutations,
      `「${group.name}（${group.company}）」の重複${group.cards.length}枚を1枚に統合しました`
    );
  }

  async function mergeAllDuplicateGroups() {
    const groups = window.MeishiKana.findDuplicateGroups(state.cards);
    if (groups.length === 0) return;
    const totalCards = groups.reduce((acc, g) => acc + g.cards.length, 0);
    if (!confirm(`重複している ${groups.length}組（計${totalCards}枚）を、最新の名刺をベースに各1枚へ一括統合しますか？\n（メモ・タグ・不足項目・画像は自動で引き継がれます）`)) {
      return;
    }
    const allMutations = [];
    for (const g of groups) {
      const m = await prepareMergeMutations(g);
      allMutations.push(...m);
    }
    await persistBatchCardMutations(
      allMutations,
      `${groups.length}組の重複名刺をすべて統合しました`
    );
  }

  function renderDuplicatesModal() {
    const summaryBar = document.getElementById('duplicates-summary-bar');
    const container = document.getElementById('duplicates-list-container');
    if (!summaryBar || !container) return;

    const groups = window.MeishiKana.findDuplicateGroups(state.cards);
    if (groups.length === 0) {
      summaryBar.innerHTML = '<span>✅ 重複している名刺はありません</span>';
      container.innerHTML = `
        <div class="empty-state">
          <h3>重複はありません</h3>
          <p>会社名と氏名が一致する重複名刺は見つかりませんでした。</p>
        </div>
      `;
      return;
    }

    const totalCards = groups.reduce((acc, g) => acc + g.cards.length, 0);
    summaryBar.innerHTML = `
      <span>⚠️ ${groups.length}組（計${totalCards}枚）の重複を検出（法人格・空白の表記ゆれも吸収）</span>
      <button type="button" id="btn-merge-all-dups" class="btn btn-primary btn-sm">✨ すべて一括統合</button>
    `;

    container.innerHTML = groups
      .map((g) => {
        const itemsHtml = g.cards
          .map((card, idx) => {
            const thumb = state.imageCache.get(`${card.id}_front`);
            const needsThumbLoad = Boolean(card.hasFrontImage && !thumb);
            const avatarBg = window.MeishiKana.pickAvatarColor(card.company || card.name);
            const initial = (card.name || card.company || '?').trim().charAt(0);
            const roleText = [card.department, card.title].filter(Boolean).join(' / ');
            const contactText = [card.mobile || card.phone, card.email].filter(Boolean).join(' · ');
            const memoCount = (card.memos || []).length;
            return `
              <div class="dup-item-row" data-dup-card-id="${escapeHtml(card.id)}">
                <div class="card-thumb ${needsThumbLoad ? 'thumb-loading' : ''}" data-thumb-card="${escapeHtml(card.id)}">
                  ${
                    thumb
                      ? `<img src="${thumb}" alt="${escapeHtml(card.name)}" loading="lazy" />`
                      : `<div class="card-avatar-fallback" style="background:${avatarBg}">${escapeHtml(initial)}</div>`
                  }
                </div>
                <div class="dup-item-body">
                  <div class="dup-item-top">
                    ${idx === 0 ? '<span class="dup-badge-latest">最新</span>' : ''}
                    <span class="meta-badge">🕒 ${escapeHtml(window.MeishiKana.formatDateTime(card.capturedAt))}</span>
                    ${card.isCurrentRep === false ? '<span class="meta-badge former-badge">旧担当</span>' : ''}
                    ${card.category === 'sub' ? '<span class="meta-badge sub-badge">サブ</span>' : ''}
                    ${memoCount > 0 ? `<span class="meta-badge memo">📝 メモ ${memoCount}</span>` : ''}
                  </div>
                  <div class="dup-item-meta">
                    <div>${escapeHtml(card.company || '会社未設定')}${roleText ? ` / ${escapeHtml(roleText)}` : ''}</div>
                    ${contactText ? `<div>${escapeHtml(contactText)}</div>` : ''}
                  </div>
                  <div class="dup-item-actions">
                    <button type="button" class="btn-ghost-sm" data-dup-view="${escapeHtml(card.id)}">詳細を見る</button>
                    <button type="button" class="btn-ghost-sm danger" data-dup-delete="${escapeHtml(card.id)}">この1枚を削除</button>
                  </div>
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="dup-group-card">
            <div class="dup-group-header">
              <div class="dup-group-title-wrap">
                <div class="dup-group-name">
                  ${escapeHtml(g.name)}
                  <span class="dup-group-badge">${g.cards.length}枚重複</span>
                </div>
                <div class="dup-group-company">${escapeHtml(g.company)}</div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-dup-merge="${escapeHtml(g.key)}">✨ 1枚へ統合</button>
            </div>
            <div class="dup-group-items">${itemsHtml}</div>
          </div>
        `;
      })
      .join('');

    const mergeAllBtn = summaryBar.querySelector('#btn-merge-all-dups');
    if (mergeAllBtn) {
      mergeAllBtn.addEventListener('click', mergeAllDuplicateGroups);
    }

    container.querySelectorAll('[data-dup-merge]').forEach((btn) => {
      btn.addEventListener('click', () => mergeDuplicateGroup(btn.dataset.dupMerge));
    });

    container.querySelectorAll('[data-dup-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.dupView;
        if (isDesktopLayout()) closeDuplicatesModal();
        openCardDetail(id);
      });
    });

    container.querySelectorAll('[data-dup-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.dupDelete;
        const card = state.cards.find((c) => c.id === id);
        if (!card) return;
        if (!confirm(`「${card.name}（${card.company}）」のこの1枚（${window.MeishiKana.formatDateTime(card.capturedAt)} 取込）を削除しますか？`)) {
          return;
        }
        const now = new Date().toISOString();
        const deleted = Object.assign({}, card, { deletedAt: now, updatedAt: now });
        await persistCardMutation(deleted, null, '重複名刺を1枚削除しました');
      });
    });

    hydrateVisibleThumbnails(container);
  }

  function checkEditorDuplicates() {
    const alertBox = document.getElementById('editor-dup-alert');
    const summaryEl = document.getElementById('editor-dup-summary');
    if (!alertBox || !summaryEl) return [];

    const name = (document.getElementById('field-name').value || '').trim();
    const company = (document.getElementById('field-company').value || '').trim();
    const matches = window.MeishiKana.findDuplicatesForCandidate(
      state.cards,
      company,
      name,
      state.editor.cardId
    );
    state.editor.duplicateMatches = matches;

    if (matches.length === 0) {
      alertBox.classList.add('hidden');
      return matches;
    }

    const first = matches[0];
    const roleText = [first.department, first.title].filter(Boolean).join(' / ');
    const memoCount = (first.memos || []).length;
    const moreText = matches.length > 1 ? `（ほか${matches.length - 1}件の一致あり）` : '';
    summaryEl.innerHTML = `
      <strong>${escapeHtml(first.name)}</strong> / ${escapeHtml(first.company)} ${escapeHtml(moreText)}<br/>
      ${roleText ? `${escapeHtml(roleText)} · ` : ''}取込: ${escapeHtml(window.MeishiKana.formatDateTime(first.capturedAt))}${memoCount > 0 ? ` · メモ${memoCount}件` : ''}
    `;
    alertBox.classList.remove('hidden');
    return matches;
  }

  async function mergeEditorIntoExistingCard() {
    const matches = checkEditorDuplicates();
    if (!matches || matches.length === 0) {
      showToast('統合対象の既存名刺が見つかりません', 'error');
      return;
    }
    const existing = matches[0];
    const getVal = (id) => document.getElementById(id).value.trim();

    const formTagsRaw = getVal('field-tags');
    const formTags = formTagsRaw
      ? formTagsRaw.split(/[,、\s　]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean)
      : [];
    const mergedTags = Array.from(new Set([...(existing.tags || []), ...formTags]));

    const mergedMemos = (existing.memos || []).slice();
    if (state.editor.existingMemos && state.editor.existingMemos.length > 0) {
      const ids = new Set(mergedMemos.map((m) => m.id));
      state.editor.existingMemos.forEach((m) => {
        if (m && m.text && !ids.has(m.id)) mergedMemos.push(m);
      });
    }
    const initialMemo = getVal('field-initialMemo');
    if (initialMemo) {
      mergedMemos.unshift({
        id: 'memo_' + Date.now().toString(36),
        text: initialMemo,
        createdAt: new Date().toISOString()
      });
    }
    mergedMemos.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    const capturedInput = getVal('field-capturedAt');
    const capturedAt = capturedInput ? new Date(capturedInput).toISOString() : (existing.capturedAt || new Date().toISOString());
    const now = new Date().toISOString();

    const pick = (formVal, existingVal) => (formVal ? formVal : (existingVal || ''));
    const mergedCard = Object.assign({}, existing, {
      category: getVal('field-category') === 'sub' ? 'sub' : (existing.category || 'main'),
      isCurrentRep: getVal('field-isCurrentRep') !== 'false',
      name: pick(getVal('field-name'), existing.name),
      nameKana: pick(window.MeishiKana.romajiToHiragana(getVal('field-nameKana')), existing.nameKana),
      company: pick(getVal('field-company'), existing.company),
      companyKana: pick(window.MeishiKana.normalizeToHiragana(getVal('field-companyKana')), existing.companyKana),
      industry: pick(getVal('field-industry'), existing.industry),
      department: pick(getVal('field-department'), existing.department),
      title: pick(getVal('field-title'), existing.title),
      email: pick(getVal('field-email'), existing.email),
      mobile: pick(getVal('field-mobile'), existing.mobile),
      phone: pick(getVal('field-phone'), existing.phone),
      fax: pick(getVal('field-fax'), existing.fax),
      postalCode: pick(getVal('field-postalCode'), existing.postalCode),
      address: pick(getVal('field-address'), existing.address),
      website: pick(getVal('field-website'), existing.website),
      metAt: pick(getVal('field-metAt'), existing.metAt),
      tags: mergedTags,
      memos: mergedMemos,
      starred: Boolean(existing.starred || state.editor.existingStarred),
      capturedAt,
      updatedAt: now
    });

    // 画像はエディタ側に新しい画像がある場合のみ上書きし、無い側は既存の画像を維持
    const imgPayload = {};
    let hasImgChanges = false;
    if (state.editor.frontImage) {
      imgPayload.front = state.editor.frontImage;
      hasImgChanges = true;
    }
    if (state.editor.backImage) {
      imgPayload.back = state.editor.backImage;
      hasImgChanges = true;
    }

    const mutations = [{ card: mergedCard, images: hasImgChanges ? imgPayload : null }];
    // 既存名刺を編集中に別の重複名刺へ統合した場合は、元の編集名刺を論理削除
    if (state.editor.cardId && state.editor.cardId !== existing.id) {
      const editingOrig = state.cards.find((c) => c.id === state.editor.cardId);
      if (editingOrig) {
        mutations.push({
          card: Object.assign({}, editingOrig, { deletedAt: now, updatedAt: now }),
          images: null
        });
      }
    }

    closeEditor();
    await persistBatchCardMutations(
      mutations,
      `既存名刺「${mergedCard.name}（${mergedCard.company}）」へ統合しました`
    );
    state.selectedCardId = mergedCard.id;
    refreshUIFromMemory();
  }

  function getFilteredCards() {
    const q = window.MeishiKana.normalizeToHiragana(state.searchQuery).toLowerCase();
    return state.cards.filter((card) => {
      if (state.activeTag && !(card.tags || []).includes(state.activeTag)) {
        return false;
      }
      if (!q) return true;
      const haystack = window.MeishiKana.normalizeToHiragana(
        [
          card.name,
          card.nameKana,
          card.company,
          card.companyKana,
          card.industry,
          card.department,
          card.title,
          card.email,
          card.phone,
          card.mobile,
          card.address,
          card.metAt,
          (card.tags || []).join(' '),
          (card.memos || []).map((m) => m.text).join(' ')
        ].join(' ')
      ).toLowerCase();
      return haystack.includes(q);
    });
  }

  // ========== タグフィルタバー ==========
  function renderTagFilterBar() {
    const bar = document.getElementById('tag-filter-bar');
    const tagCount = new Map();
    state.cards.forEach((c) => {
      (c.tags || []).forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1));
    });

    if (tagCount.size === 0) {
      bar.classList.add('hidden');
      state.activeTag = '';
      return;
    }

    bar.classList.remove('hidden');
    const sortedTags = Array.from(tagCount.entries()).sort((a, b) => b[1] - a[1]);
    bar.innerHTML = [
      `<button class="tag-chip-filter ${!state.activeTag ? 'active' : ''}" data-tag="">すべて</button>`,
      ...sortedTags.map(
        ([tag, count]) =>
          `<button class="tag-chip-filter ${state.activeTag === tag ? 'active' : ''}" data-tag="${escapeHtml(tag)}">#${escapeHtml(tag)} (${count})</button>`
      )
    ].join('');

    bar.querySelectorAll('.tag-chip-filter').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTag = btn.dataset.tag || '';
        renderTagFilterBar();
        renderCurrentView();
      });
    });
  }

  // ========== ビュー切り替え ==========
  function switchView(viewName) {
    if (state.view !== viewName) {
      collapseAllLists();
    }
    state.view = viewName;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('.nav-item').forEach((n) => {
      n.classList.toggle('active', n.dataset.view === viewName);
    });

    const searchArea = document.getElementById('search-area');
    const sortBar = document.getElementById('sort-bar');
    searchArea.classList.toggle('hidden', viewName === 'settings');
    sortBar.classList.toggle('hidden', viewName !== 'cards');

    renderCurrentView();
  }

  function renderCurrentView() {
    if (state.view === 'cards') renderCardsView();
    else if (state.view === 'companies') renderCompaniesView();
    else if (state.view === 'favorites') renderFavoritesView();
    else if (state.view === 'settings') renderSettingsView();
  }

  // ========== 名刺行HTML生成 ==========
  function buildCardRowHtml(card) {
    const thumb = state.imageCache.get(`${card.id}_front`);
    const needsThumbLoad = Boolean(card.hasFrontImage && !thumb);
    const avatarBg = window.MeishiKana.pickAvatarColor(card.company || card.name);
    const initial = (card.name || card.company || '?').trim().charAt(0);
    const roleText = [card.department, card.title].filter(Boolean).join(' / ');
    const memoCount = (card.memos || []).length;
    const capturedShort = window.MeishiKana.formatDateTime(card.capturedAt);
    const selectedCls = card.id === state.selectedCardId && isDesktopLayout() ? 'selected' : '';

    return `
      <div class="card-row ${selectedCls}" data-card-id="${escapeHtml(card.id)}">
        <div class="card-thumb ${needsThumbLoad ? 'thumb-loading' : ''}" data-thumb-card="${escapeHtml(card.id)}">
          ${
            thumb
              ? `<img src="${thumb}" alt="${escapeHtml(card.name)}" loading="lazy" />`
              : `<div class="card-avatar-fallback" style="background:${avatarBg}">${escapeHtml(initial)}</div>`
          }
        </div>
        <div class="card-row-info">
          <div class="card-row-top">
            <span class="card-name">${escapeHtml(card.name || '（氏名未入力）')}</span>
            ${card.nameKana ? `<span class="card-kana">${escapeHtml(card.nameKana)}</span>` : ''}
          </div>
          <div class="card-company">${escapeHtml(card.company || '会社未設定')}</div>
          ${roleText ? `<div class="card-role">${escapeHtml(roleText)}</div>` : ''}
          <div class="card-meta-line">
            ${card.industry ? `<span class="meta-badge industry-badge">🏢 ${escapeHtml(card.industry)}</span>` : ''}
            ${card.isCurrentRep === false ? '<span class="meta-badge former-badge">旧担当</span>' : ''}
            ${card.category === 'sub' ? '<span class="meta-badge sub-badge">サブ</span>' : ''}
            <span class="meta-badge">🕒 ${escapeHtml(capturedShort)}</span>
            ${memoCount > 0 ? `<span class="meta-badge memo">📝 メモ ${memoCount}</span>` : ''}
            ${(card.tags || []).slice(0, 2).map((t) => `<span class="meta-badge tag">#${escapeHtml(t)}</span>`).join('')}
          </div>
        </div>
        <button class="card-star-btn ${card.starred ? 'starred' : ''}" data-star-id="${escapeHtml(card.id)}" aria-label="お気に入り切替">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="${card.starred ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
      </div>
    `;
  }

  function bindCardRowEvents(container) {
    container.querySelectorAll('.card-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.card-star-btn')) return;
        const id = row.dataset.cardId;
        openCardDetail(id);
      });
    });

    container.querySelectorAll('.card-star-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.starId;
        const card = state.cards.find((c) => c.id === id);
        if (!card) return;
        const updated = Object.assign({}, card, {
          starred: !card.starred,
          updatedAt: new Date().toISOString()
        });
        await persistCardMutation(updated, null, '');
      });
    });
  }

  // ========== 五十音インデックスバー描画＆ジャンプ ==========
  function renderKanaIndexBar(barEl, availableKeys, sectionPrefix, scrollContainer, sectionKeyPrefix = '', rerenderFn = null) {
    if (!availableKeys) {
      barEl.classList.add('hidden');
      return;
    }
    barEl.classList.remove('hidden');
    const keys = window.MeishiKana.KANA_GROUPS;
    barEl.innerHTML = keys
      .map((k) => {
        const label = k === 'A-Z' ? 'A' : k;
        const has = availableKeys.has(k);
        return `<button type="button" class="kana-index-btn ${has ? 'has-items' : ''}" data-key="${k}" aria-label="${k}行へ移動">${label}</button>`;
      })
      .join('');

    const jumpTo = (key, autoExpand = false) => {
      if (autoExpand && sectionKeyPrefix && availableKeys.has(key)) {
        const secKey = `${sectionKeyPrefix}${sectionPrefix}${key}`;
        if (!state.expandedSections.has(secKey)) {
          state.expandedSections.add(secKey);
          if (rerenderFn) rerenderFn();
        }
      }
      const target = document.getElementById(`${sectionPrefix}${key}`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };

    barEl.querySelectorAll('.kana-index-btn').forEach((btn) => {
      btn.addEventListener('click', () => jumpTo(btn.dataset.key, true));
    });

    // スマホでの指スライドジャンプ対応
    barEl.ontouchmove = (e) => {
      const touch = e.touches[0];
      const el = document.elementFromPoint(touch.clientX, touch.clientY);
      if (el && el.classList.contains('kana-index-btn')) {
        jumpTo(el.dataset.key, false);
      }
    };
  }

  // ========== グループ内インライン「その他（サブ）」折りたたみ ==========
  function buildInlineSubToggleHtml(groupKey, subCards) {
    if (!subCards || subCards.length === 0) return '';
    const expanded = state.expandedSubGroups.has(groupKey);
    return `
      <div class="inline-sub-box" data-sub-box="${escapeHtml(groupKey)}">
        <button type="button" class="inline-sub-header" data-sub-toggle="${escapeHtml(groupKey)}" aria-expanded="${expanded}">
          <span class="sub-other-title">
            <span>その他（サブ）</span>
            <span class="sub-other-count">${subCards.length}名</span>
          </span>
          <span class="sub-other-toggle-pill">${expanded ? '▾ 折りたたむ' : '▸ 開く'}</span>
        </button>
        <div class="inline-sub-body ${expanded ? '' : 'hidden'}" data-sub-body="${escapeHtml(groupKey)}">
          ${subCards.map(buildCardRowHtml).join('')}
          <button type="button" class="sub-collapse-footer-btn" data-sub-collapse="${escapeHtml(groupKey)}">▲ 折りたたむ</button>
        </div>
      </div>
    `;
  }

  function bindInlineSubEvents(container, rerenderFn) {
    container.querySelectorAll('[data-sub-toggle]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.subToggle;
        if (state.expandedSubGroups.has(key)) state.expandedSubGroups.delete(key);
        else state.expandedSubGroups.add(key);
        rerenderFn();
      });
    });
    container.querySelectorAll('[data-sub-collapse]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.dataset.subCollapse;
        state.expandedSubGroups.delete(key);
        rerenderFn();
      });
    });
  }

  function bindSectionToggleEvents(container, rerenderFn) {
    container.querySelectorAll('[data-section-toggle]').forEach((hdr) => {
      hdr.addEventListener('click', () => {
        const key = hdr.dataset.sectionToggle;
        if (state.expandedSections.has(key)) state.expandedSections.delete(key);
        else state.expandedSections.add(key);
        rerenderFn();
      });
    });
  }

  // ========== 会社カード共通HTML生成（セクション＆会社カードともに初期折りたたみ） ==========
  function buildCompanySectionsHtml(sections, idPrefix = 'comp-kana-', sectionScope = 'compTab:') {
    return sections
      .map((sec) => {
        const domId = idPrefix + sec.indexKey;
        const secKey = sectionScope + domId;
        const secExpanded = state.expandedSections.has(secKey);
        return `
        <div class="section-group" id="${escapeHtml(domId)}">
          <button type="button" class="section-header section-header-toggle" data-section-toggle="${escapeHtml(secKey)}" aria-expanded="${secExpanded}">
            <span>${escapeHtml(sec.label)}</span>
            <span class="section-count">${sec.companies.length}社 ${secExpanded ? '▾' : '▸'}</span>
          </button>
          <div class="section-body ${secExpanded ? '' : 'hidden'}" data-section-body="${escapeHtml(secKey)}">
          ${sec.companies
            .map((comp) => {
              const color = window.MeishiKana.pickAvatarColor(comp.name);
              const initial = window.MeishiKana.stripCorporateTitle(comp.name).charAt(0) || '会';
              const toggleKey = sectionScope + 'comp:' + comp.name;
              const compExpanded = state.expandedCompanies.has(toggleKey);
              const { mainCards, subCards } = window.MeishiKana.splitMainAndSub(comp.cards);
              const countLabel =
                subCards.length > 0
                  ? mainCards.length > 0
                    ? `${mainCards.length}名 (+サブ${subCards.length})`
                    : `サブ${subCards.length}名`
                  : `${mainCards.length}名`;
              return `
                <div class="company-card" data-company-name="${escapeHtml(comp.name)}">
                  <div class="company-header" data-company-toggle="${escapeHtml(toggleKey)}" aria-expanded="${compExpanded}">
                    <div class="company-header-left">
                      <div class="company-icon-box" style="background:${color}">${escapeHtml(initial)}</div>
                      <div style="min-width:0">
                        <div class="company-title">${escapeHtml(comp.name)}</div>
                        ${comp.kana ? `<div class="company-kana-sub">${escapeHtml(comp.kana)}</div>` : ''}
                        ${comp.industry ? `<span class="company-industry-tag">${escapeHtml(comp.industry)}</span>` : ''}
                      </div>
                    </div>
                    <span class="company-count-badge">${escapeHtml(countLabel)} ${compExpanded ? '▾' : '▸'}</span>
                  </div>
                  <div class="company-members ${compExpanded ? '' : 'hidden'}">
                    ${mainCards.map(buildCardRowHtml).join('')}
                    ${buildInlineSubToggleHtml(sectionScope + 'comp:' + comp.name, subCards)}
                  </div>
                </div>
              `;
            })
            .join('')}
          </div>
        </div>
      `;
      })
      .join('');
  }

  function bindCompanyToggleEvents(container, rerenderFn) {
    container.querySelectorAll('[data-company-toggle]').forEach((hdr) => {
      hdr.addEventListener('click', () => {
        const key = hdr.dataset.companyToggle;
        if (state.expandedCompanies.has(key)) state.expandedCompanies.delete(key);
        else state.expandedCompanies.add(key);
        rerenderFn();
      });
    });
  }

  // ========== 1. 名刺一覧ビュー ==========
  function renderCardsView() {
    const container = document.getElementById('cards-list-container');
    const indexBar = document.getElementById('kana-index-bar');
    const filtered = getFilteredCards();

    if (state.cards.length === 0) {
      indexBar.classList.add('hidden');
      container.classList.add('no-index');
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-illustration">
            <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
              <circle cx="12" cy="13" r="4"/>
            </svg>
          </div>
          <h3>名刺をスキャンして始めましょう</h3>
          <p>スマホカメラで名刺を撮影すると、高性能AI OCRで自動切り抜き・向き補正・氏名ふりがな登録を行い、Google Driveへ安全に保存します。</p>
          <div class="empty-actions">
            <button id="btn-empty-scan" class="btn btn-primary">📷 カメラで名刺を撮影</button>
            <button id="btn-empty-sample" class="btn btn-secondary">✨ サンプル名刺(7枚)で試す</button>
            <button id="btn-empty-manual" class="btn btn-secondary">✏️ 手入力で登録</button>
          </div>
        </div>
      `;
      document.getElementById('btn-empty-scan').addEventListener('click', startScanFlow);
      document.getElementById('btn-empty-sample').addEventListener('click', handleSeedSamples);
      document.getElementById('btn-empty-manual').addEventListener('click', () => openEditor(null));
      return;
    }

    if (filtered.length === 0) {
      indexBar.classList.add('hidden');
      container.classList.add('no-index');
      container.innerHTML = `
        <div class="empty-state">
          <h3>一致する名刺が見つかりません</h3>
          <p>検索キーワードやタグ条件を変えてお試しください。</p>
        </div>
      `;
      return;
    }

    // 会社名順（あ〜）：五十音セクション・会社カードともに初期折りたたみ
    if (state.sortBy === 'company') {
      const compSections = window.MeishiKana.groupByCompany(filtered, state.sortDir);
      container.classList.remove('no-index');
      container.innerHTML = buildCompanySectionsHtml(compSections, 'kana-', 'cards-company:');
      bindSectionToggleEvents(container, renderCardsView);
      bindCompanyToggleEvents(container, renderCardsView);
      bindCardRowEvents(container);
      bindInlineSubEvents(container, renderCardsView);
      hydrateVisibleThumbnails(container);

      const avail = new Set(compSections.map((s) => s.indexKey));
      renderKanaIndexBar(indexBar, avail, 'kana-', document.getElementById('view-cards'), 'cards-company:', renderCardsView);
      return;
    }

    // 名前順（あ〜）または 取込日時順（月別）：各セクション初期折りたたみ
    const groups = window.MeishiKana.sortAndGroupCards(filtered, state.sortBy, state.sortDir);
    const useKanaIndex = state.sortBy === 'name';
    container.classList.toggle('no-index', !useKanaIndex);

    const scopePrefix = `cards-${state.sortBy}:`;
    container.innerHTML = groups
      .map((g) => {
        const { mainCards, subCards } = window.MeishiKana.splitMainAndSub(g.cards);
        const countLabel =
          subCards.length > 0
            ? mainCards.length > 0
              ? `${mainCards.length}名 (+サブ${subCards.length})`
              : `サブ${subCards.length}名`
            : `${mainCards.length}名`;
        const secKey = scopePrefix + g.id;
        const secExpanded = state.expandedSections.has(secKey);
        const subKey = `${state.sortBy}:${g.id}`;
        return `
          <div class="section-group" id="${escapeHtml(g.id)}">
            <button type="button" class="section-header section-header-toggle" data-section-toggle="${escapeHtml(secKey)}" aria-expanded="${secExpanded}">
              <span>${escapeHtml(g.label)}</span>
              <span class="section-count">${escapeHtml(countLabel)} ${secExpanded ? '▾' : '▸'}</span>
            </button>
            <div class="section-body ${secExpanded ? '' : 'hidden'}" data-section-body="${escapeHtml(secKey)}">
              ${mainCards.map(buildCardRowHtml).join('')}
              ${buildInlineSubToggleHtml(subKey, subCards)}
            </div>
          </div>
        `;
      })
      .join('');

    bindSectionToggleEvents(container, renderCardsView);
    bindCardRowEvents(container);
    bindInlineSubEvents(container, renderCardsView);
    hydrateVisibleThumbnails(container);

    if (useKanaIndex) {
      const avail = new Set(groups.map((g) => g.indexKey));
      renderKanaIndexBar(indexBar, avail, 'kana-', document.getElementById('view-cards'), scopePrefix, renderCardsView);
    } else {
      indexBar.classList.add('hidden');
    }
  }

  // ========== 2. 会社別一覧ビュー ==========
  function renderCompaniesView() {
    const container = document.getElementById('companies-list-container');
    const indexBar = document.getElementById('company-kana-index-bar');
    const filtered = getFilteredCards();

    if (filtered.length === 0) {
      indexBar.classList.add('hidden');
      container.innerHTML = `
        <div class="empty-state">
          <h3>表示できる会社がありません</h3>
          <p>名刺を登録すると、会社ごとに「あ〜わ行」で自動的に整理されます。</p>
        </div>
      `;
      return;
    }

    const sections = window.MeishiKana.groupByCompany(filtered, 'asc');
    container.innerHTML = buildCompanySectionsHtml(sections, 'comp-kana-', 'compTab:');

    bindSectionToggleEvents(container, renderCompaniesView);
    bindCompanyToggleEvents(container, renderCompaniesView);
    bindCardRowEvents(container);
    bindInlineSubEvents(container, renderCompaniesView);
    hydrateVisibleThumbnails(container);

    const avail = new Set(sections.map((s) => s.indexKey));
    renderKanaIndexBar(indexBar, avail, 'comp-kana-', document.getElementById('view-companies'), 'compTab:', renderCompaniesView);
  }

  // ========== 3. お気に入り・メモ・最近ビュー ==========
  function renderFavoritesView() {
    const container = document.getElementById('favorites-list-container');
    container.classList.add('no-index');
    let list = getFilteredCards();

    if (state.favMode === 'starred') {
      list = list.filter((c) => c.starred);
    } else if (state.favMode === 'memos') {
      list = list.filter((c) => (c.memos || []).length > 0);
      list.sort((a, b) => {
        const ma = a.memos[0] ? new Date(a.memos[0].createdAt).getTime() : 0;
        const mb = b.memos[0] ? new Date(b.memos[0].createdAt).getTime() : 0;
        return mb - ma;
      });
    } else {
      list = list
        .slice()
        .sort((a, b) => new Date(b.capturedAt || 0).getTime() - new Date(a.capturedAt || 0).getTime())
        .slice(0, 30);
    }

    if (list.length === 0) {
      const msgMap = {
        starred: '★ お気に入りの名刺はまだありません。名刺の星マークをタップして追加できます。',
        memos: '📝 メモ付きの名刺はまだありません。名刺詳細から商談メモを追加できます。',
        recent: '🕒 取り込んだ名刺がまだありません。'
      };
      container.innerHTML = `<div class="empty-state"><p>${msgMap[state.favMode]}</p></div>`;
      return;
    }

    container.innerHTML = list.map(buildCardRowHtml).join('');
    bindCardRowEvents(container);
    hydrateVisibleThumbnails(container);
  }

  // ========== 名刺詳細画面（モバイル＆デスクトップ共通レンダリング） ==========
  async function openCardDetail(cardId) {
    const card = state.cards.find((c) => c.id === cardId);
    if (!card) return;
    if (!isDesktopLayout()) {
      collapseAllLists();
    }
    state.selectedCardId = cardId;
    state.detailSide = 'front';
    renderCurrentView();
    await renderDetail(card);

    if (!isDesktopLayout()) {
      document.getElementById('modal-detail').classList.remove('hidden');
    }
  }

  function closeMobileDetail() {
    document.getElementById('modal-detail').classList.add('hidden');
  }

  function renderDesktopEmptyDetail() {
    const pane = document.getElementById('desktop-detail-pane');
    pane.innerHTML = `
      <div class="desktop-empty-detail">
        <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.4">
          <rect x="2" y="4" width="20" height="16" rx="2"/>
          <circle cx="8" cy="10" r="2"/>
          <path d="M5 16c0-1.7 1.3-3 3-3s3 1.3 3 3"/>
          <line x1="14" y1="9" x2="19" y2="9"/>
          <line x1="14" y1="13" x2="19" y2="13"/>
        </svg>
        <p>名刺を選択すると詳細・画像・メモが表示されます</p>
      </div>
    `;
  }

  async function renderDetail(card) {
    const frontImg = card.hasFrontImage ? await getCachedImage(card.id, 'front') : null;
    const backImg = card.hasBackImage ? await getCachedImage(card.id, 'back') : null;
    if (state.detailSide === 'back' && !backImg) state.detailSide = 'front';
    const currentImg = state.detailSide === 'back' ? backImg : frontImg;

    const primaryPhone = card.mobile || card.phone || '';
    const mapUrl = card.address
      ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((card.postalCode ? `〒${card.postalCode} ` : '') + card.address)}`
      : '';
    const safeWeb = card.website
      ? (/^https?:\/\//i.test(card.website) ? card.website : `https://${card.website}`)
      : '';

    const host = isDesktopLayout()
      ? document.getElementById('desktop-detail-pane')
      : document.getElementById('mobile-detail-host');

    const roleStr = [card.department, card.title].filter(Boolean).join(' / ');
    const memosSorted = (card.memos || [])
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    host.innerHTML = `
      <div class="sheet-header">
        ${isDesktopLayout() ? '<span style="font-size:13px;font-weight:700;color:var(--text-muted)">名刺詳細</span>' : '<button class="text-btn" id="btn-detail-back">← 戻る</button>'}
        <div style="display:flex;gap:6px;align-items:center">
          <button class="text-btn" id="btn-detail-star" title="お気に入り">${card.starred ? '★' : '☆'}</button>
          <button class="text-btn primary" id="btn-detail-edit">編集</button>
          <button class="text-btn danger" id="btn-detail-delete">削除</button>
        </div>
      </div>

      <div class="detail-scroll">
        <!-- 名刺画像ビューア -->
        <div class="detail-card-viewer">
          <div class="detail-card-stage" id="detail-card-stage">
            ${
              currentImg
                ? `<img src="${currentImg}" alt="名刺画像" />`
                : `<div class="detail-card-placeholder">
                    <div class="ph-company">${escapeHtml(card.company || '会社未設定')}</div>
                    <div class="ph-name">${escapeHtml(card.name || '氏名未入力')}</div>
                    <div class="ph-role">${escapeHtml(roleStr)}</div>
                  </div>`
            }
            ${currentImg ? `<span class="card-side-pill">${state.detailSide === 'front' ? '表面' : '裏面'} · タップで拡大</span>` : ''}
          </div>
          <div class="detail-viewer-bar">
            <div style="display:flex;gap:6px">
              ${
                frontImg && backImg
                  ? `<button class="btn-ghost-sm" id="btn-detail-flip">🔄 ${state.detailSide === 'front' ? '裏面を見る' : '表面を見る'}</button>`
                  : ''
              }
              ${
                frontImg || backImg
                  ? `<button class="btn-ghost-sm" id="btn-detail-reocr">✨ AI再読み取り</button>`
                  : `<button class="btn-ghost-sm" id="btn-detail-add-photo">📷 名刺画像を撮影</button>`
              }
            </div>
            <button class="btn-ghost-sm" id="btn-detail-vcard">👤 連絡先保存(.vcf)</button>
          </div>
        </div>

        <!-- 氏名・会社・取り込み日時 -->
        <div class="detail-identity">
          <div class="detail-name-row">
            <div>
              <h2 class="detail-name">${escapeHtml(card.name || '（氏名未入力）')}</h2>
              ${card.nameKana ? `<div class="detail-kana">${escapeHtml(card.nameKana)}</div>` : ''}
            </div>
            <div class="detail-status-pills">
              <button type="button" class="btn-ghost-sm" id="btn-detail-toggle-cat" title="メイン／サブを切り替え">
                ${card.category === 'sub' ? 'サブ' : 'メイン'}
              </button>
              <button type="button" class="btn-ghost-sm ${card.isCurrentRep === false ? 'rep-off' : 'rep-on'}" id="btn-detail-toggle-rep" title="現担当 ON/OFF を切り替え">
                ${card.isCurrentRep === false ? '現担当 OFF' : '現担当 ON'}
              </button>
            </div>
          </div>
          <div class="detail-company-block">
            <div class="detail-company">${escapeHtml(card.company || '会社未設定')}</div>
            ${card.companyKana ? `<div class="detail-kana">${escapeHtml(card.companyKana)}</div>` : ''}
            ${card.industry ? `<span class="company-industry-tag" style="margin-top:4px">🏢 ${escapeHtml(card.industry)}</span>` : ''}
            ${roleStr ? `<div class="detail-dept-title">${escapeHtml(roleStr)}</div>` : ''}
          </div>
          <div class="detail-captured-badge">
            🕒 取り込み日時: ${escapeHtml(window.MeishiKana.formatDateTime(card.capturedAt))}
          </div>
          ${card.metAt ? `<div class="detail-kana" style="margin-top:6px">📍 交換場所・きっかけ: ${escapeHtml(card.metAt)}</div>` : ''}
          ${
            (card.tags || []).length
              ? `<div class="tags-list">${card.tags.map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('')}</div>`
              : ''
          }
        </div>

        <!-- ワンタップ連絡アクション -->
        <div class="quick-actions-grid">
          <a class="quick-action-btn ${primaryPhone ? '' : 'disabled'}" href="${primaryPhone ? `tel:${encodeURIComponent(primaryPhone)}` : '#'}">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
            電話
          </a>
          <a class="quick-action-btn ${card.email ? '' : 'disabled'}" href="${card.email ? `mailto:${encodeURIComponent(card.email)}` : '#'}">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
            メール
          </a>
          <a class="quick-action-btn ${mapUrl ? '' : 'disabled'}" href="${mapUrl || '#'}" target="_blank" rel="noopener">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
            地図
          </a>
          <a class="quick-action-btn ${safeWeb ? '' : 'disabled'}" href="${safeWeb || '#'}" target="_blank" rel="noopener">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
            Web
          </a>
        </div>

        <!-- 連絡先詳細 -->
        <div class="detail-section">
          <h3 class="detail-section-title">連絡先情報</h3>
          ${buildInfoRow('メールアドレス', card.email, card.email ? `mailto:${card.email}` : null)}
          ${buildInfoRow('携帯電話', card.mobile, card.mobile ? `tel:${card.mobile}` : null)}
          ${buildInfoRow('固定・代表電話', card.phone, card.phone ? `tel:${card.phone}` : null)}
          ${buildInfoRow('FAX', card.fax)}
          ${buildInfoRow('住所', (card.postalCode ? `〒${card.postalCode} ` : '') + (card.address || ''), mapUrl || null, true)}
          ${buildInfoRow('Webサイト', card.website, safeWeb || null, true)}
        </div>

        <!-- タイムラインメモ（商談・やり取り記録） -->
        <div class="detail-section">
          <h3 class="detail-section-title">
            <span>📝 メモ (${memosSorted.length}件)</span>
          </h3>
          <div class="memo-composer">
            <textarea id="detail-new-memo" placeholder="商談内容・次回予定・印象などをメモ..."></textarea>
            <button id="btn-detail-add-memo" class="btn btn-primary">メモを追加</button>
          </div>
          <div class="memo-list">
            ${
              memosSorted.length === 0
                ? '<p style="font-size:13px;color:var(--text-muted);margin:4px 0">まだメモはありません。</p>'
                : memosSorted
                    .map(
                      (m) => `
                  <div class="memo-item">
                    <div class="memo-item-head">
                      <span class="memo-time">${escapeHtml(window.MeishiKana.formatDateTime(m.createdAt))}</span>
                      <button class="memo-del-btn" data-del-memo="${escapeHtml(m.id)}">削除</button>
                    </div>
                    <p class="memo-text">${escapeHtml(m.text)}</p>
                  </div>
                `
                    )
                    .join('')
            }
          </div>
        </div>
      </div>
    `;

    // 詳細画面イベントバインド
    const btnBack = host.querySelector('#btn-detail-back');
    if (btnBack) btnBack.addEventListener('click', closeMobileDetail);

    host.querySelector('#btn-detail-star').addEventListener('click', async () => {
      const updated = Object.assign({}, card, {
        starred: !card.starred,
        updatedAt: new Date().toISOString()
      });
      await persistCardMutation(updated, null, '');
    });

    const btnCat = host.querySelector('#btn-detail-toggle-cat');
    if (btnCat) {
      btnCat.addEventListener('click', async () => {
        const nextCat = card.category === 'sub' ? 'main' : 'sub';
        const updated = Object.assign({}, card, {
          category: nextCat,
          updatedAt: new Date().toISOString()
        });
        await persistCardMutation(
          updated,
          null,
          nextCat === 'sub' ? '「サブ（その他）」へ移動しました' : '「メイン」に設定しました'
        );
      });
    }

    const btnRep = host.querySelector('#btn-detail-toggle-rep');
    if (btnRep) {
      btnRep.addEventListener('click', async () => {
        const nextRep = card.isCurrentRep === false;
        const updated = Object.assign({}, card, {
          isCurrentRep: nextRep,
          updatedAt: new Date().toISOString()
        });
        await persistCardMutation(
          updated,
          null,
          nextRep ? '「現担当 ON」に変更しました' : '「現担当 OFF」にし、サブ欄へ移動しました'
        );
      });
    }

    host.querySelector('#btn-detail-edit').addEventListener('click', () => openEditor(card));

    host.querySelector('#btn-detail-delete').addEventListener('click', async () => {
      if (!confirm(`「${card.name || 'この名刺'}」を削除しますか？`)) return;
      const now = new Date().toISOString();
      const deleted = Object.assign({}, card, { deletedAt: now, updatedAt: now });
      state.selectedCardId = null;
      closeMobileDetail();
      renderDesktopEmptyDetail();
      await persistCardMutation(deleted, null, '名刺を削除しました');
    });

    const stage = host.querySelector('#detail-card-stage');
    if (stage && currentImg) {
      stage.addEventListener('click', () => openLightbox(frontImg, backImg, state.detailSide));
    }

    const btnFlip = host.querySelector('#btn-detail-flip');
    if (btnFlip) {
      btnFlip.addEventListener('click', () => {
        state.detailSide = state.detailSide === 'front' ? 'back' : 'front';
        renderDetail(card);
      });
    }

    const btnReocr = host.querySelector('#btn-detail-reocr');
    if (btnReocr) {
      btnReocr.addEventListener('click', async () => {
        await openEditor(card);
        runEditorOCR();
      });
    }

    const btnAddPhoto = host.querySelector('#btn-detail-add-photo');
    if (btnAddPhoto) {
      btnAddPhoto.addEventListener('click', () => {
        window.MeishiCamera.openSmart({
          capturedAt: card.capturedAt,
          onComplete: async (result) => {
            await openEditor(card, { front: result.front, back: result.back });
            if (window.MeishiDB.getSettings().geminiApiKey) {
              runEditorOCR();
            }
          }
        });
      });
    }

    host.querySelector('#btn-detail-vcard').addEventListener('click', () => {
      const vcf = window.MeishiDB.buildVCard(card);
      const blob = new Blob([vcf], { type: 'text/vcard;charset=utf-8' });
      downloadBlob(blob, `${card.name || 'meishi'}.vcf`);
      showToast('連絡先ファイル(.vcf)を保存しました', 'success');
    });

    // メモ追加
    host.querySelector('#btn-detail-add-memo').addEventListener('click', async () => {
      const input = host.querySelector('#detail-new-memo');
      const text = (input.value || '').trim();
      if (!text) return;
      const newMemo = {
        id: 'memo_' + Date.now().toString(36),
        text,
        createdAt: new Date().toISOString()
      };
      const updated = Object.assign({}, card, {
        memos: [newMemo, ...(card.memos || [])],
        updatedAt: new Date().toISOString()
      });
      await persistCardMutation(updated, null, 'メモを追加しました');
    });

    // メモ削除
    host.querySelectorAll('[data-del-memo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const memoId = btn.dataset.delMemo;
        const updated = Object.assign({}, card, {
          memos: (card.memos || []).filter((m) => m.id !== memoId),
          updatedAt: new Date().toISOString()
        });
        await persistCardMutation(updated, null, 'メモを削除しました');
      });
    });
  }

  function buildInfoRow(label, value, href = null, external = false) {
    if (!value || !String(value).trim()) return '';
    const content = href
      ? `<a href="${escapeHtml(href)}" ${external ? 'target="_blank" rel="noopener"' : ''}>${escapeHtml(value)}</a>`
      : escapeHtml(value);
    return `
      <div class="info-row">
        <span class="info-label">${escapeHtml(label)}</span>
        <span class="info-value">${content}</span>
      </div>
    `;
  }

  // ========== ライトボックス ==========
  function openLightbox(front, back, side = 'front') {
    state.lightbox = { front, back, side };
    const modal = document.getElementById('modal-lightbox');
    const flipBtn = document.getElementById('btn-lightbox-flip');
    flipBtn.classList.toggle('hidden', !(front && back));
    updateLightboxImage();
    modal.classList.remove('hidden');
  }

  function updateLightboxImage() {
    const img = document.getElementById('lightbox-img');
    img.src = state.lightbox.side === 'back' ? state.lightbox.back : state.lightbox.front;
  }

  // ========== スキャン → OCR → 登録フロー ==========
  async function handleNewScanCapture(result) {
    await openEditor(null, {
      front: result.front,
      back: result.back,
      capturedAt: result.capturedAt
    });
    const settings = window.MeishiDB.getSettings();
    if (settings.geminiApiKey) {
      await runEditorOCR();
    } else {
      // APIキー未設定時はローカル自動切り抜きを適用
      await applyLocalAutoCropToEditor(false);
      showToast('名刺を自動切り抜きしました（設定タブでGemini APIキーを登録すると自動OCRと向き補正も有効になります）');
    }
  }

  function startScanFlow() {
    collapseAllLists();
    renderCurrentView();
    window.MeishiCamera.openSmart({
      onComplete: handleNewScanCapture
    });
  }

  function setEditorCategory(cat) {
    const val = cat === 'sub' ? 'sub' : 'main';
    state.editor.category = val;
    const hiddenEl = document.getElementById('field-category');
    if (hiddenEl) hiddenEl.value = val;
    document.querySelectorAll('.cat-seg-btn[data-category]').forEach((btn) => {
      const active = btn.dataset.category === val;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function setEditorCurrentRep(isCurrent) {
    const val = isCurrent !== false;
    state.editor.isCurrentRep = val;
    const hiddenEl = document.getElementById('field-isCurrentRep');
    if (hiddenEl) hiddenEl.value = String(val);
    const btn = document.getElementById('btn-toggle-current-rep');
    const lbl = document.getElementById('label-current-rep');
    const sub = document.getElementById('sub-current-rep');
    if (btn) {
      btn.classList.toggle('active', val);
      btn.setAttribute('aria-pressed', String(val));
    }
    if (lbl) lbl.textContent = val ? '現担当 ON' : '現担当 OFF';
    if (sub) sub.textContent = val ? 'OFFでサブ欄へ' : 'サブ欄へ移動';
  }

  // ========== エディタモーダル ==========
  async function openEditor(card = null, overrideMedia = null) {
    collapseAllLists();
    renderCurrentView();
    const isEdit = Boolean(card && card.id);
    document.getElementById('editor-title').textContent = isEdit ? '名刺を編集' : '名刺を登録';

    const frontImg =
      overrideMedia && overrideMedia.front !== undefined
        ? overrideMedia.front
        : isEdit && card.hasFrontImage
          ? await getCachedImage(card.id, 'front')
          : null;
    const backImg =
      overrideMedia && overrideMedia.back !== undefined
        ? overrideMedia.back
        : isEdit && card.hasBackImage
          ? await getCachedImage(card.id, 'back')
          : null;

    const initialCat = isEdit && card.category === 'sub' ? 'sub' : 'main';
    const initialRep = isEdit ? card.isCurrentRep !== false : true;

    state.editor = {
      cardId: isEdit ? card.id : null,
      category: initialCat,
      isCurrentRep: initialRep,
      frontImage: frontImg,
      backImage: backImg,
      origFrontImage: frontImg,
      origBackImage: backImg,
      activeSide: 'front',
      existingMemos: isEdit ? (card.memos || []).slice() : [],
      existingStarred: isEdit ? Boolean(card.starred) : false,
      existingCreatedAt: isEdit ? card.createdAt : null,
      duplicateMatches: []
    };

    setEditorCategory(initialCat);
    setEditorCurrentRep(initialRep);

    const setVal = (id, v) => {
      document.getElementById(id).value = v || '';
    };

    setVal('field-id', state.editor.cardId || '');
    setVal('field-name', card ? card.name : '');
    setVal('field-nameKana', card ? card.nameKana : '');
    setVal('field-company', card ? card.company : '');
    setVal('field-companyKana', card ? card.companyKana : '');
    setVal('field-industry', card ? card.industry : '');
    setVal('field-department', card ? card.department : '');
    setVal('field-title', card ? card.title : '');
    setVal('field-email', card ? card.email : '');
    setVal('field-mobile', card ? card.mobile : '');
    setVal('field-phone', card ? card.phone : '');
    setVal('field-fax', card ? card.fax : '');
    setVal('field-postalCode', card ? card.postalCode : '');
    setVal('field-address', card ? card.address : '');
    setVal('field-website', card ? card.website : '');
    setVal('field-metAt', card ? card.metAt : '');
    setVal('field-tags', card && card.tags ? card.tags.join(', ') : '');
    setVal('field-initialMemo', '');

    const capturedIso =
      (overrideMedia && overrideMedia.capturedAt) ||
      (card && card.capturedAt) ||
      new Date().toISOString();
    setVal('field-capturedAt', window.MeishiKana.toDateTimeLocalValue(capturedIso));

    updateEditorImagePreview();
    checkEditorDuplicates();
    document.getElementById('modal-editor').classList.remove('hidden');
  }

  function closeEditor() {
    document.getElementById('modal-editor').classList.add('hidden');
    // 編集用の一時画像参照を解放してRAM使用量を抑える
    state.editor.frontImage = null;
    state.editor.backImage = null;
    state.editor.origFrontImage = null;
    state.editor.origBackImage = null;
    const prevImg = document.getElementById('editor-preview-img');
    if (prevImg) prevImg.removeAttribute('src');
  }

  function updateEditorImagePreview() {
    const imgEl = document.getElementById('editor-preview-img');
    const noImgEl = document.getElementById('editor-no-img');
    const removeBtn = document.getElementById('btn-editor-remove-img');
    const rotateBtn = document.getElementById('btn-editor-rotate');
    const autocropBtn = document.getElementById('btn-editor-autocrop');
    const restoreBtn = document.getElementById('btn-editor-restore-orig');
    const ocrBtn = document.getElementById('btn-run-ocr');

    document.querySelectorAll('.img-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.side === state.editor.activeSide);
    });

    const isFront = state.editor.activeSide === 'front';
    const current = isFront ? state.editor.frontImage : state.editor.backImage;
    const orig = isFront ? state.editor.origFrontImage : state.editor.origBackImage;

    if (current) {
      imgEl.src = current;
      imgEl.classList.remove('hidden');
      noImgEl.classList.add('hidden');
      removeBtn.classList.remove('hidden');
      if (rotateBtn) rotateBtn.classList.remove('hidden');
      if (autocropBtn) autocropBtn.classList.remove('hidden');
      if (restoreBtn) restoreBtn.classList.toggle('hidden', !orig || orig === current);
    } else {
      imgEl.classList.add('hidden');
      noImgEl.classList.remove('hidden');
      removeBtn.classList.add('hidden');
      if (rotateBtn) rotateBtn.classList.add('hidden');
      if (autocropBtn) autocropBtn.classList.add('hidden');
      if (restoreBtn) restoreBtn.classList.add('hidden');
    }

    ocrBtn.disabled = !(state.editor.frontImage || state.editor.backImage);
  }

  async function applyLocalAutoCropToEditor(onlyActiveSide = true) {
    if (!window.MeishiCropper) return false;
    let anyChanged = false;
    const sides = onlyActiveSide ? [state.editor.activeSide] : ['front', 'back'];
    for (const side of sides) {
      const img = side === 'front' ? state.editor.frontImage : state.editor.backImage;
      if (!img) continue;
      const res = await window.MeishiCropper.autoDetectAndCropLocal(img);
      if (res.changed) {
        if (side === 'front') state.editor.frontImage = res.dataUrl;
        else state.editor.backImage = res.dataUrl;
        anyChanged = true;
      }
    }
    if (anyChanged) updateEditorImagePreview();
    return anyChanged;
  }

  async function runEditorOCR() {
    const srcFront = state.editor.origFrontImage || state.editor.frontImage;
    const srcBack = state.editor.origBackImage || state.editor.backImage;
    if (!srcFront && !srcBack) {
      showToast('先に名刺画像を撮影または選択してください', 'error');
      return;
    }

    const overlay = document.getElementById('ocr-scanning-overlay');
    const btn = document.getElementById('btn-run-ocr');
    overlay.classList.remove('hidden');
    btn.disabled = true;

    try {
      const settings = window.MeishiDB.getSettings();
      const extracted = await window.MeishiOCR.extractCardInfo(srcFront, srcBack, settings);

      const fill = (id, val) => {
        if (val) document.getElementById(id).value = val;
      };

      fill('field-name', extracted.name);
      fill('field-nameKana', extracted.nameKana);
      fill('field-company', extracted.company);
      fill('field-companyKana', extracted.companyKana);
      fill('field-industry', extracted.industry);
      fill('field-department', extracted.department);
      fill('field-title', extracted.title);
      fill('field-email', extracted.email);
      fill('field-mobile', extracted.mobile);
      fill('field-phone', extracted.phone);
      fill('field-fax', extracted.fax);
      fill('field-postalCode', extracted.postalCode);
      fill('field-address', extracted.address);
      fill('field-website', extracted.website);

      // 名刺の自動検出・余白切り取り・向き自動補正（表・裏それぞれ適用）
      let imageAdjusted = false;
      if (window.MeishiCropper) {
        if (srcFront) {
          let frontRes = extracted.frontTransform
            ? await window.MeishiCropper.cropAndOrientImage(srcFront, extracted.frontTransform)
            : { dataUrl: srcFront, changed: false, cropped: false };
          if (!frontRes.cropped) {
            const localRes = await window.MeishiCropper.autoDetectAndCropLocal(frontRes.dataUrl);
            if (localRes.changed) frontRes = { dataUrl: localRes.dataUrl, changed: true };
          }
          if (frontRes.changed) {
            state.editor.frontImage = frontRes.dataUrl;
            imageAdjusted = true;
          }
        }
        if (srcBack) {
          let backRes = extracted.backTransform
            ? await window.MeishiCropper.cropAndOrientImage(srcBack, extracted.backTransform)
            : { dataUrl: srcBack, changed: false, cropped: false };
          if (!backRes.cropped) {
            const localRes = await window.MeishiCropper.autoDetectAndCropLocal(backRes.dataUrl);
            if (localRes.changed) backRes = { dataUrl: localRes.dataUrl, changed: true };
          }
          if (backRes.changed) {
            state.editor.backImage = backRes.dataUrl;
            imageAdjusted = true;
          }
        }
        if (imageAdjusted) updateEditorImagePreview();
      }

      const dupMatches = checkEditorDuplicates();
      if (dupMatches.length > 0) {
        showToast(
          `⚠️ 同じ会社名・氏名の既存名刺が見つかりました（画面内の「既存名刺に統合して保存」が使えます）`,
          'info'
        );
      } else {
        showToast(
          imageAdjusted
            ? '名刺を自動切り抜き・向き補正し、文字情報を入力しました！'
            : '高性能OCRで名刺情報を自動入力しました！内容を確認して保存してください',
          'success'
        );
      }
    } catch (err) {
      showToast(err.message || 'OCR読み取りに失敗しました', 'error');
    } finally {
      overlay.classList.add('hidden');
      btn.disabled = false;
    }
  }

  async function saveEditorForm() {
    const getVal = (id) => document.getElementById(id).value.trim();
    const name = getVal('field-name');
    const company = getVal('field-company');

    if (!name && !company) {
      showToast('氏名または会社名を入力してください', 'error');
      document.getElementById('field-name').focus();
      return;
    }

    // 新規登録時に会社名・氏名が一致する既存名刺がある場合は確認ダイアログで通知
    if (!state.editor.cardId) {
      const dups = window.MeishiKana.findDuplicatesForCandidate(state.cards, company, name, null);
      if (dups.length > 0) {
        const proceed = confirm(
          `同じ会社名・氏名（${company} / ${name}）の名刺がすでに${dups.length}件登録されています。\n` +
            `このまま別の名刺として新規保存しますか？\n\n` +
            `※「キャンセル」して「✨ 既存名刺に統合して保存」を押すと重複せずに統合できます。`
        );
        if (!proceed) return;
      }
    }

    const tagsRaw = getVal('field-tags');
    const tags = tagsRaw
      ? Array.from(new Set(tagsRaw.split(/[,、\s　]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean)))
      : [];

    const memos = state.editor.existingMemos.slice();
    const initialMemo = getVal('field-initialMemo');
    if (initialMemo) {
      memos.unshift({
        id: 'memo_' + Date.now().toString(36),
        text: initialMemo,
        createdAt: new Date().toISOString()
      });
    }

    const capturedInput = getVal('field-capturedAt');
    const capturedAt = capturedInput ? new Date(capturedInput).toISOString() : new Date().toISOString();
    const category = getVal('field-category') === 'sub' ? 'sub' : 'main';
    const isCurrentRep = getVal('field-isCurrentRep') !== 'false';

    const now = new Date().toISOString();
    const cardPayload = {
      id: state.editor.cardId || undefined,
      category,
      isCurrentRep,
      name,
      nameKana: window.MeishiKana.romajiToHiragana(getVal('field-nameKana')),
      company,
      companyKana: window.MeishiKana.normalizeToHiragana(getVal('field-companyKana')),
      industry: getVal('field-industry'),
      department: getVal('field-department'),
      title: getVal('field-title'),
      email: getVal('field-email'),
      mobile: getVal('field-mobile'),
      phone: getVal('field-phone'),
      fax: getVal('field-fax'),
      postalCode: getVal('field-postalCode'),
      address: getVal('field-address'),
      website: getVal('field-website'),
      metAt: getVal('field-metAt'),
      tags,
      memos,
      starred: state.editor.existingStarred,
      capturedAt,
      createdAt: state.editor.existingCreatedAt || now,
      updatedAt: now
    };
    const imgPayload = {
      front: state.editor.frontImage,
      back: state.editor.backImage
    };

    closeEditor();
    const saved = await persistCardMutation(cardPayload, imgPayload, '名刺を保存しました');
    state.selectedCardId = saved.id;
    refreshUIFromMemory();
  }

  // ========== Google Drive 同期 ==========
  function updateDriveUI() {
    const settings = window.MeishiDB.getSettings();
    const connected = window.MeishiDrive.isConnected();

    const dot = document.getElementById('sync-dot');
    const label = document.getElementById('sync-label');
    const statusText = document.getElementById('drive-status-text');
    const connectedBox = document.getElementById('drive-connected-controls');
    const userEmailEl = document.getElementById('drive-user-email');
    const lastSyncEl = document.getElementById('drive-last-sync');

    dot.classList.remove('online', 'offline', 'pending', 'error');
    if (connected) {
      dot.classList.add('online');
      label.textContent = 'Drive同期';
      statusText.textContent = 'Google Driveと連携済み（MeishiHub_Data）';
      connectedBox.classList.remove('hidden');
      userEmailEl.textContent = settings.driveUserEmail ? `👤 ${settings.driveUserEmail}` : '👤 Google連携中';
    } else {
      dot.classList.add('offline');
      label.textContent = settings.googleClientId ? '再連携' : '未連携';
      statusText.textContent = settings.googleClientId
        ? '未ログイン（ボタンを押してGoogle Driveに接続）'
        : '未連携（現在は端末内に保存中）';
      connectedBox.classList.add('hidden');
    }

    lastSyncEl.textContent = settings.lastSyncAt
      ? `最終同期: ${window.MeishiKana.formatDateTime(settings.lastSyncAt)}`
      : '最終同期: なし';
  }

  async function runDriveSync(silent = false, opts = {}) {
    if (!window.MeishiDrive.isConnected()) {
      const settings = window.MeishiDB.getSettings();
      if (!settings.googleClientId) {
        if (!silent) {
          switchView('settings');
          showToast('設定画面でGoogle OAuthクライアントIDを登録してください');
        }
        return false;
      }
      if (!silent) {
        await handleDriveConnect();
      }
      return false;
    }

    const chip = document.getElementById('btn-sync-header');
    chip.classList.add('syncing');
    try {
      const res = await window.MeishiDrive.syncAll({
        memoryCards: state.allCards,
        memoryImages: state.imageCache,
        dirtyImageKeys: state.dirtyImageKeys
      });
      if (!res.skipped) {
        state.dirtyImageKeys.clear();
        if (res.allMergedCards) {
          state.allCards = res.allMergedCards;
        }
        if (isDriveOnlyMode()) {
          // 送信成功により携帯端末内データは消去済み → メモリ上で最新表示＋サムネイル読込
          state.cards = state.allCards.filter((c) => !c.deletedAt);
          await preloadThumbnails(state.cards);
          refreshUIFromMemory();
        } else {
          state.imageCache.clear();
          await loadCards();
        }
        renderSettingsView();
        if (!silent) {
          const ocrNote = res.ocrSettingsUpdated ? ' / OCR設定も反映' : '';
          const clearNote = res.localCleared ? ' / 携帯データ消去済み' : '';
          showToast(
            `Google Drive同期完了（名刺 ${res.totalCards}枚 / 画像UP ${res.uploadedImages}${ocrNote}${clearNote}）`,
            'success'
          );
        }
      }
      return true;
    } catch (err) {
      document.getElementById('sync-dot').classList.add('error');
      if (!silent && !opts.suppressErrorToast) {
        showToast(err.message || 'Google Drive同期に失敗しました', 'error');
      }
      return false;
    } finally {
      chip.classList.remove('syncing');
    }
  }

  function scheduleAutoSync() {
    const settings = window.MeishiDB.getSettings();
    if (!settings.autoSyncDrive || !window.MeishiDrive.isConnected()) return;
    if (state.autoSyncTimer) clearTimeout(state.autoSyncTimer);
    state.autoSyncTimer = setTimeout(() => {
      runDriveSync(true);
    }, 1200);
  }

  async function handleDriveConnect() {
    const input = document.getElementById('input-google-client-id');
    const clientId = (input.value || window.MeishiDB.getSettings().googleClientId || '').trim();
    if (!clientId) {
      showToast('Google OAuthクライアントIDを入力してください', 'error');
      return;
    }
    window.MeishiDB.saveSettings({ googleClientId: clientId });

    try {
      await window.MeishiDrive.connect(clientId, 'consent');
      state.remindedReconnectForImages = false;
      updateDriveUI();
      showToast('Google Driveに接続しました！データを同期します...', 'success');
      await runDriveSync(false);
    } catch (err) {
      showToast(err.message || 'Google連携に失敗しました', 'error');
    }
  }

  // ========== 設定画面 ==========
  function renderSecuritySettingsUI() {
    if (!window.MeishiSecurity) return;
    const sec = window.MeishiSecurity.getConfig();
    const statusText = document.getElementById('security-status-text');
    const setupBox = document.getElementById('security-setup-box');
    const activeBox = document.getElementById('security-active-box');
    const bioBtn = document.getElementById('btn-toggle-biometric');
    const bioStatus = document.getElementById('biometric-status-text');

    if (sec.lockEnabled) {
      statusText.textContent = sec.biometricEnabled
        ? '🔒 パスコード＋生体認証ロック有効（保護中）'
        : '🔒 パスコードロック有効（保護中）';
      setupBox.classList.add('hidden');
      activeBox.classList.remove('hidden');
    } else {
      statusText.textContent = 'アプリロック未設定（パスコード設定を推奨）';
      setupBox.classList.remove('hidden');
      activeBox.classList.add('hidden');
    }

    document.getElementById('select-autolock').value = sec.autoLockMode || 'immediate';
    document.getElementById('toggle-privacy-shield').checked = sec.privacyShield !== false;

    if (sec.biometricEnabled) {
      bioBtn.textContent = '無効にする';
      bioStatus.textContent = 'Face ID / 指紋認証が有効です';
    } else {
      bioBtn.textContent = '有効にする';
      bioStatus.textContent = '対応スマホでパスコード入力を省略して解除できます';
    }

    const encToggle = document.getElementById('toggle-drive-encrypt');
    const encFields = document.getElementById('drive-encrypt-fields');
    encToggle.checked = Boolean(sec.driveEncryptEnabled);
    encFields.classList.toggle('hidden', !sec.driveEncryptEnabled);
    document.getElementById('input-encrypt-passphrase').value = sec.driveEncryptPassphrase || '';
    window.MeishiSecurity.updateHeaderLockButton();
  }

  function maskApiKey(key) {
    const k = String(key || '').trim();
    if (!k) return '';
    if (k.length <= 10) return '****';
    return `${k.slice(0, 6)}...${k.slice(-4)}`;
  }

  function updateOcrStatusUI() {
    const el = document.getElementById('ocr-saved-status');
    if (!el) return;
    const s = window.MeishiDB.getSettings();
    const camLabel = (s.cameraMode || 'native') === 'native' ? '標準カメラ' : 'アプリ内カメラ';
    if (s.geminiApiKey) {
      const timeText = s.ocrSavedAt ? ` / ${window.MeishiKana.formatDateTime(s.ocrSavedAt)} 保存` : '';
      el.className = 'ocr-saved-status saved';
      el.textContent = `✅ 保存済み（APIキー: ${maskApiKey(s.geminiApiKey)} / モデル: ${s.geminiModel} / ${camLabel}${timeText}）`;
    } else {
      el.className = 'ocr-saved-status unset';
      el.textContent = `⚠️ Gemini APIキー未設定（モデル: ${s.geminiModel} / ${camLabel}）`;
    }
  }

  function renderSettingsView() {
    const s = window.MeishiDB.getSettings();
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    setVal('input-google-client-id', s.googleClientId || '');
    setVal('input-gemini-key', s.geminiApiKey || '');
    setVal('select-gemini-model', s.geminiModel || 'gemini-3.5-flash-lite');
    setVal('select-camera-mode', s.cameraMode || 'native');
    const autoSyncEl = document.getElementById('toggle-auto-sync');
    if (autoSyncEl) autoSyncEl.checked = s.autoSyncDrive !== false;
    const driveOnlyEl = document.getElementById('toggle-drive-only-mode');
    if (driveOnlyEl) driveOnlyEl.checked = s.driveOnlyMode !== false;
    const syncOcrEl = document.getElementById('toggle-sync-ocr-drive');
    if (syncOcrEl) syncOcrEl.checked = s.syncOcrSettingsToDrive !== false;
    updateOcrStatusUI();
    renderSecuritySettingsUI();
    updateDriveUI();
    updateStorageStats();
  }

  async function updateStorageStats() {
    const el = document.getElementById('storage-stats-text');
    if (!el) return;
    const local = await window.MeishiDB.getLocalCounts();
    const ramCount = state.imageCache.size;
    if (isDriveOnlyMode()) {
      el.textContent = `表示中: ${state.cards.length}枚 / メモリ画像キャッシュ: ${ramCount}枚(上限${MAX_RAM_IMAGES}) / 携帯内の残留データ: 名刺${local.cards}件・画像${local.images}件`;
    } else {
      const imgCount = state.cards.filter((c) => c.hasFrontImage || c.hasBackImage).length;
      el.textContent = `登録名刺: ${state.cards.length}枚（うち画像付き ${imgCount}枚 / メモリキャッシュ ${ramCount}枚 / 端末保存 ${local.cards}件）`;
    }
  }

  async function handleSeedSamples() {
    const count = await window.MeishiSample.seedSampleCards();
    showToast(`サンプル名刺を${count}枚追加しました`, 'success');
    await loadCards();
    if (state.view === 'settings') switchView('cards');
    scheduleAutoSync();
  }

  // null安全なイベント登録ヘルパー（万が一DOM不整合があっても後続ボタン登録を止めない）
  function bindById(id, eventName, handler) {
    const el = document.getElementById(id);
    if (el) el.addEventListener(eventName, handler);
  }

  function saveOcrSettingsFromUI(showButtonFeedback = true) {
    const keyEl = document.getElementById('input-gemini-key');
    const modelEl = document.getElementById('select-gemini-model');
    const camEl = document.getElementById('select-camera-mode');

    const key = keyEl ? window.MeishiOCR.sanitizeApiKey(keyEl.value) : '';
    if (keyEl && keyEl.value !== key) keyEl.value = key;
    const model = modelEl ? modelEl.value : 'gemini-3.5-flash-lite';
    const cameraMode = camEl ? camEl.value : 'native';
    const syncOcrEl = document.getElementById('toggle-sync-ocr-drive');
    const syncOcrSettingsToDrive = syncOcrEl ? syncOcrEl.checked : true;
    const savedAt = new Date().toISOString();

    window.MeishiDB.saveSettings({
      geminiApiKey: key,
      geminiModel: model,
      cameraMode,
      syncOcrSettingsToDrive,
      ocrSavedAt: savedAt,
      settingsUpdatedAt: savedAt
    });

    // 読み戻し検証
    const verified = window.MeishiDB.getSettings();
    const ok = verified.geminiApiKey === key && verified.geminiModel === model && verified.cameraMode === cameraMode;
    updateOcrStatusUI();

    if (ok && syncOcrSettingsToDrive && window.MeishiDrive.isConnected()) {
      scheduleAutoSync();
    }

    if (showButtonFeedback) {
      const btn = document.getElementById('btn-save-ocr-config');
      if (btn && ok) {
        const orig = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = orig;
        btn.textContent = '✓ 保存しました';
        clearTimeout(btn._feedbackTimer);
        btn._feedbackTimer = setTimeout(() => {
          btn.textContent = orig;
        }, 1800);
      }
      if (!ok) {
        showToast('設定の保存検証に失敗しました。ブラウザのストレージ設定をご確認ください', 'error');
      } else if (!key) {
        showToast('モデル・カメラ設定を保存しました（APIキーは未入力です）');
      } else if (syncOcrSettingsToDrive && window.MeishiDrive.isConnected()) {
        showToast('OCR設定を保存しました（Google Driveにも自動同期します）', 'success');
      } else {
        showToast('OCR設定を保存しました（携帯へ反映するにはDrive同期または「設定コピー」をご利用ください）', 'success');
      }
    }
    return ok;
  }

  // ========== 初期化 & イベント登録 ==========
  function bindEvents() {
    // ボトムナビゲーション
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // ヘッダーアクション
    document.getElementById('btn-scan-fab').addEventListener('click', startScanFlow);
    document.getElementById('btn-manual-add').addEventListener('click', () => openEditor(null));
    document.getElementById('btn-sync-header').addEventListener('click', () => runDriveSync(false));

    // 検索入力
    const searchInput = document.getElementById('search-input');
    const searchClear = document.getElementById('btn-search-clear');
    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      searchClear.classList.toggle('hidden', !state.searchQuery);
      renderCurrentView();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      state.searchQuery = '';
      searchClear.classList.add('hidden');
      renderCurrentView();
    });

    // 並び替えピル（名前順あ〜 / 会社名順あ〜 / 取込日時順）
    document.querySelectorAll('.sort-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const nextSort = pill.dataset.sort;
        if (state.sortBy !== nextSort) {
          collapseAllLists();
        }
        state.sortBy = nextSort;
        // 取り込み日時順はデフォルト降順（新しい順）、五十音は昇順（あ〜）
        state.sortDir = nextSort === 'capturedAt' ? 'desc' : 'asc';
        document.querySelectorAll('.sort-pill').forEach((p) => {
          const active = p.dataset.sort === nextSort;
          p.classList.toggle('active', active);
          p.setAttribute('aria-selected', String(active));
        });
        document.getElementById('btn-sort-dir').classList.toggle('desc', state.sortDir === 'desc');
        renderCardsView();
      });
    });

    document.getElementById('btn-sort-dir').addEventListener('click', () => {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      document.getElementById('btn-sort-dir').classList.toggle('desc', state.sortDir === 'desc');
      renderCardsView();
    });

    // エディタ：メイン / サブ区分切替＆現担当ON/OFFボタン
    document.querySelectorAll('.cat-seg-btn[data-category]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setEditorCategory(btn.dataset.category);
      });
    });
    bindById('btn-toggle-current-rep', 'click', () => {
      setEditorCurrentRep(!state.editor.isCurrentRep);
    });

    // 画面がバックグラウンドに切り替わったら展開リストをすべて自動で折りたたむ
    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'hidden' &&
        (state.expandedSections.size > 0 || state.expandedCompanies.size > 0 || state.expandedSubGroups.size > 0)
      ) {
        collapseAllLists();
        renderCurrentView();
      }
    });

    // お気に入りサブタブ
    document.querySelectorAll('.sub-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.favMode = tab.dataset.favmode;
        document.querySelectorAll('.sub-tab').forEach((t) => t.classList.toggle('active', t === tab));
        renderFavoritesView();
      });
    });

    // 重複確認・整理モーダル＆登録時重複リアルタイム検出
    bindById('btn-open-duplicates', 'click', openDuplicatesModal);
    bindById('btn-check-duplicates', 'click', openDuplicatesModal);
    bindById('btn-duplicates-close', 'click', closeDuplicatesModal);
    bindById('btn-clear-ram-cache', 'click', () => {
      const n = releaseMemoryForCamera(true);
      showToast(
        n > 0
          ? `メモリ上の画像キャッシュ ${n}件を解放して軽量化しました`
          : 'メモリ上の画像キャッシュはすでに軽量な状態です',
        'success'
      );
    });
    bindById('btn-recovery-dismiss', 'click', () => {
      const b = document.getElementById('capture-recovery-banner');
      if (b) b.classList.add('hidden');
    });
    bindById('btn-recovery-inapp', 'click', () => {
      const b = document.getElementById('capture-recovery-banner');
      if (b) b.classList.add('hidden');
      collapseAllLists();
      renderCurrentView();
      window.MeishiCamera.open({ onComplete: handleNewScanCapture });
    });
    bindById('btn-recovery-gallery', 'click', () => {
      const b = document.getElementById('capture-recovery-banner');
      if (b) b.classList.add('hidden');
      window.MeishiCamera.openGalleryDirect({ onComplete: handleNewScanCapture });
    });
    bindById('field-name', 'input', checkEditorDuplicates);
    bindById('field-company', 'input', checkEditorDuplicates);
    bindById('btn-editor-merge-dup', 'click', mergeEditorIntoExistingCard);
    bindById('btn-editor-view-dup', 'click', () => {
      const first = state.editor.duplicateMatches && state.editor.duplicateMatches[0];
      if (!first) return;
      closeEditor();
      openCardDetail(first.id);
    });

    // エディタモーダル
    document.getElementById('btn-editor-cancel').addEventListener('click', closeEditor);
    document.getElementById('btn-editor-save').addEventListener('click', saveEditorForm);
    document.getElementById('btn-run-ocr').addEventListener('click', runEditorOCR);

    document.querySelectorAll('.img-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        state.editor.activeSide = tab.dataset.side;
        updateEditorImagePreview();
      });
    });

    document.getElementById('btn-editor-retake').addEventListener('click', () => {
      window.MeishiCamera.openSmart({
        initialFront: state.editor.frontImage,
        initialBack: state.editor.backImage,
        startSide: state.editor.activeSide,
        onComplete: (res) => {
          if (res.front !== state.editor.frontImage) {
            state.editor.frontImage = res.front;
            state.editor.origFrontImage = res.front;
          }
          if (res.back !== state.editor.backImage) {
            state.editor.backImage = res.back;
            state.editor.origBackImage = res.back;
          }
          updateEditorImagePreview();
        }
      });
    });

    const editorImgInput = document.getElementById('input-editor-img');
    document.getElementById('btn-editor-upload').addEventListener('click', () => {
      if (window.MeishiSecurity && typeof window.MeishiSecurity.suspendAutoLock === 'function') {
        window.MeishiSecurity.suspendAutoLock(180000);
      }
      editorImgInput.value = '';
      editorImgInput.click();
    });
    editorImgInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      window.MeishiCamera.showCaptureLoading('名刺画像を読み込み中...');
      try {
        const opt = await window.MeishiCamera.optimizeImageFile(file);
        if (state.editor.activeSide === 'front') {
          state.editor.frontImage = opt;
          state.editor.origFrontImage = opt;
        } else {
          state.editor.backImage = opt;
          state.editor.origBackImage = opt;
        }
        updateEditorImagePreview();
      } catch (err) {
        showToast(err && err.message ? err.message : '画像の読み込みに失敗しました', 'error');
      } finally {
        window.MeishiCamera.hideCaptureLoading();
        try {
          editorImgInput.value = '';
        } catch (_) {}
        if (window.MeishiSecurity && typeof window.MeishiSecurity.resumeAutoLock === 'function') {
          setTimeout(() => window.MeishiSecurity.resumeAutoLock(), 500);
        }
      }
    });

    bindById('btn-editor-rotate', 'click', async () => {
      const isFront = state.editor.activeSide === 'front';
      const cur = isFront ? state.editor.frontImage : state.editor.backImage;
      if (!cur || !window.MeishiCropper) return;
      const res = await window.MeishiCropper.rotateImage(cur, 90);
      if (res.changed) {
        if (isFront) state.editor.frontImage = res.dataUrl;
        else state.editor.backImage = res.dataUrl;
        updateEditorImagePreview();
      }
    });

    bindById('btn-editor-autocrop', 'click', async () => {
      const changed = await applyLocalAutoCropToEditor(true);
      showToast(changed ? '名刺の余白を切り抜きました' : '切り抜く余白は検出されませんでした', changed ? 'success' : 'info');
    });

    bindById('btn-editor-restore-orig', 'click', () => {
      const isFront = state.editor.activeSide === 'front';
      if (isFront && state.editor.origFrontImage) state.editor.frontImage = state.editor.origFrontImage;
      if (!isFront && state.editor.origBackImage) state.editor.backImage = state.editor.origBackImage;
      updateEditorImagePreview();
      showToast('元の画像に戻しました');
    });

    document.getElementById('btn-editor-remove-img').addEventListener('click', () => {
      if (state.editor.activeSide === 'front') {
        state.editor.frontImage = null;
        state.editor.origFrontImage = null;
      } else {
        state.editor.backImage = null;
        state.editor.origBackImage = null;
      }
      updateEditorImagePreview();
    });

    // ライトボックス
    document.getElementById('btn-lightbox-close').addEventListener('click', () => {
      document.getElementById('modal-lightbox').classList.add('hidden');
    });
    document.getElementById('modal-lightbox').addEventListener('click', (e) => {
      if (e.target.id === 'modal-lightbox' || e.target.classList.contains('lightbox-stage')) {
        document.getElementById('modal-lightbox').classList.add('hidden');
      }
    });
    document.getElementById('btn-lightbox-flip').addEventListener('click', () => {
      state.lightbox.side = state.lightbox.side === 'front' ? 'back' : 'front';
      updateLightboxImage();
    });

    // 設定画面：セキュリティ・プライバシー（null安全バインド）
    bindById('btn-enable-pin', 'click', () => {
      window.MeishiSecurity.startSetupPin(renderSecuritySettingsUI);
    });
    bindById('btn-change-pin', 'click', () => {
      window.MeishiSecurity.startChangePin(renderSecuritySettingsUI);
    });
    bindById('btn-disable-pin', 'click', () => {
      window.MeishiSecurity.startDisablePin(renderSecuritySettingsUI);
    });
    bindById('select-autolock', 'change', (e) => {
      window.MeishiSecurity.saveConfig({ autoLockMode: e.target.value });
      showToast('自動ロック設定を更新しました', 'success');
    });
    bindById('toggle-privacy-shield', 'change', (e) => {
      window.MeishiSecurity.saveConfig({ privacyShield: e.target.checked });
    });
    bindById('btn-toggle-biometric', 'click', async () => {
      const sec = window.MeishiSecurity.getConfig();
      if (sec.biometricEnabled) {
        window.MeishiSecurity.saveConfig({ biometricEnabled: false, biometricCredId: '' });
        renderSecuritySettingsUI();
        showToast('生体認証を無効にしました');
        return;
      }
      try {
        await window.MeishiSecurity.registerBiometric();
        renderSecuritySettingsUI();
        showToast('生体認証（Face ID / 指紋認証）を有効にしました', 'success');
      } catch (err) {
        showToast(err.message || '生体認証の登録に失敗しました', 'error');
      }
    });

    bindById('toggle-drive-encrypt', 'change', (e) => {
      const enabled = e.target.checked;
      const fields = document.getElementById('drive-encrypt-fields');
      if (fields) fields.classList.toggle('hidden', !enabled);
      if (!enabled) {
        window.MeishiSecurity.saveConfig({ driveEncryptEnabled: false });
        showToast('Google Drive暗号化をOFFにしました');
      } else {
        window.MeishiSecurity.saveConfig({ driveEncryptEnabled: true });
      }
    });
    bindById('btn-toggle-enc-vis', 'click', () => {
      const inp = document.getElementById('input-encrypt-passphrase');
      const btn = document.getElementById('btn-toggle-enc-vis');
      if (!inp || !btn) return;
      const isPw = inp.type === 'password';
      inp.type = isPw ? 'text' : 'password';
      btn.textContent = isPw ? '隠す' : '表示';
    });
    bindById('btn-save-encrypt-config', 'click', () => {
      const pass = document.getElementById('input-encrypt-passphrase').value.trim();
      if (!pass || pass.length < 6) {
        showToast('暗号化パスフレーズは6文字以上で設定してください', 'error');
        return;
      }
      if (!window.MeishiSecurity.hasWebCrypto()) {
        showToast('暗号化を利用するにはHTTPSまたはlocalhostで開いてください', 'error');
        return;
      }
      window.MeishiSecurity.saveConfig({
        driveEncryptEnabled: true,
        driveEncryptPassphrase: pass
      });
      showToast('Google DriveのAES-256暗号化を保存しました（次回同期から適用）', 'success');
    });

    // 設定画面：Google Drive
    bindById('btn-save-drive-config', 'click', () => {
      const id = document.getElementById('input-google-client-id').value.trim();
      window.MeishiDB.saveSettings({ googleClientId: id });
      updateDriveUI();
      showToast('クライアントIDを保存しました', 'success');
    });
    bindById('btn-drive-connect', 'click', handleDriveConnect);
    bindById('btn-drive-sync-now', 'click', () => runDriveSync(false));
    bindById('btn-drive-disconnect', 'click', async () => {
      window.MeishiDrive.disconnect();
      if (isDriveOnlyMode()) {
        // Drive専用モード時は連携解除でメモリ上の名刺も消去して携帯に何も残さない
        state.allCards = [];
        state.cards = [];
        state.imageCache.clear();
        state.dirtyImageKeys.clear();
        state.selectedCardId = null;
        renderDesktopEmptyDetail();
        await loadCards();
      }
      updateDriveUI();
      showToast('Google Driveとの連携を解除しました');
    });
    bindById('toggle-auto-sync', 'change', (e) => {
      window.MeishiDB.saveSettings({ autoSyncDrive: e.target.checked });
    });
    bindById('toggle-drive-only-mode', 'change', (e) => {
      window.MeishiDB.saveSettings({ driveOnlyMode: e.target.checked });
      updateStorageStats();
      showToast(
        e.target.checked
          ? 'Google Driveのみ保存モードをONにしました（送信完了後に携帯データを自動消去します）'
          : 'Google Driveのみ保存モードをOFFにしました（端末内にもキャッシュ保持します）',
        'success'
      );
    });

    // 設定画面：OCR & カメラ方式
    bindById('btn-toggle-key-vis', 'click', () => {
      const inp = document.getElementById('input-gemini-key');
      const btn = document.getElementById('btn-toggle-key-vis');
      if (!inp || !btn) return;
      const isPw = inp.type === 'password';
      inp.type = isPw ? 'text' : 'password';
      btn.textContent = isPw ? '隠す' : '表示';
    });

    bindById('select-gemini-model', 'change', () => {
      saveOcrSettingsFromUI(false);
      showToast('使用モデルを保存しました', 'success');
    });

    bindById('select-camera-mode', 'change', (e) => {
      saveOcrSettingsFromUI(false);
      showToast(
        e.target.value === 'native'
          ? '標準カメラ直接起動に設定しました（自動マクロ対応）'
          : 'アプリ内カメラ（ガイド枠付き）に設定しました',
        'success'
      );
    });

    bindById('btn-save-ocr-config', 'click', () => {
      saveOcrSettingsFromUI(true);
    });

    bindById('toggle-sync-ocr-drive', 'change', (e) => {
      window.MeishiDB.saveSettings({ syncOcrSettingsToDrive: e.target.checked });
      if (e.target.checked && window.MeishiDrive.isConnected()) {
        scheduleAutoSync();
        showToast('OCR設定のGoogle Drive同期をONにしました（自動同期します）', 'success');
      } else {
        showToast(e.target.checked ? 'OCR設定のDrive同期をONにしました' : 'OCR設定のDrive同期をOFFにしました');
      }
    });

    bindById('btn-copy-settings-code', 'click', async () => {
      saveOcrSettingsFromUI(false);
      const clientInput = document.getElementById('input-google-client-id');
      if (clientInput && clientInput.value.trim()) {
        window.MeishiDB.saveSettings({ googleClientId: clientInput.value.trim() });
      }
      const code = window.MeishiDB.exportSettingsCode();
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(code);
          showToast('設定コードをコピーしました！携帯側で「設定コードを取込」に貼り付けてください', 'success');
          return;
        }
      } catch (_) {}
      window.prompt('以下の設定コードをコピーして、携帯側の「設定コードを取込」に貼り付けてください:', code);
    });

    bindById('btn-import-settings-code', 'click', () => {
      const code = window.prompt('PCでコピーした設定コード（MEISHI_CFG:...）を貼り付けてください:');
      if (!code || !code.trim()) return;
      try {
        window.MeishiDB.importSettingsCode(code);
        renderSettingsView();
        showToast('設定コードからOCR・クライアントIDを反映しました！', 'success');
        if (window.MeishiDrive.isConnected()) scheduleAutoSync();
      } catch (err) {
        showToast(err.message || '設定コードの取り込みに失敗しました', 'error');
      }
    });

    bindById('btn-test-ocr-config', 'click', async () => {
      const keyInput = document.getElementById('input-gemini-key');
      const modelSelect = document.getElementById('select-gemini-model');
      const statusEl = document.getElementById('ocr-saved-status');
      const key = window.MeishiOCR.sanitizeApiKey(keyInput ? keyInput.value : '');
      if (keyInput) keyInput.value = key;
      const model = modelSelect ? modelSelect.value : 'gemini-3.5-flash-lite';
      const btn = document.getElementById('btn-test-ocr-config');
      btn.disabled = true;
      btn.textContent = 'テスト中...';
      if (statusEl) {
        statusEl.className = 'ocr-saved-status';
        statusEl.textContent = '🔄 Gemini API への接続と利用可能モデルを確認中...';
      }
      try {
        const res = await window.MeishiOCR.testConnection(key, model);
        if (modelSelect && res.usedModel) {
          // プルダウンに無いモデルへ自動フォールバックした場合は動的に選択肢を追加
          if (!Array.from(modelSelect.options).some((o) => o.value === res.usedModel)) {
            const opt = document.createElement('option');
            opt.value = res.usedModel;
            opt.textContent = `${res.usedModel}（自動検出）`;
            modelSelect.appendChild(opt);
          }
          modelSelect.value = res.usedModel;
        }
        saveOcrSettingsFromUI(false);
        const switchNote = res.switched ? `（自動で ${res.usedModel} へ切替）` : `（${res.usedModel}）`;
        showToast(`Gemini API 接続成功！${switchNote}`, 'success');
      } catch (err) {
        const errMsg = err.message || '接続エラーが発生しました';
        if (statusEl) {
          statusEl.className = 'ocr-saved-status error';
          statusEl.textContent = `❌ ${errMsg}`;
        }
        showToast(`接続エラー: ${errMsg}`, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '接続テスト';
      }
    });

    // 設定画面：バックアップ・CSV・サンプル・初期化
    document.getElementById('btn-export-json').addEventListener('click', async () => {
      const json = await window.MeishiDB.exportFullBackupJson();
      const blob = new Blob([json], { type: 'application/json' });
      const dateStr = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `meishihub_backup_${dateStr}.json`);
      showToast('画像込みJSONバックアップを保存しました', 'success');
    });

    const importFileInput = document.getElementById('file-import-json');
    document.getElementById('btn-import-json').addEventListener('click', () => {
      importFileInput.value = '';
      importFileInput.click();
    });
    importFileInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const count = await window.MeishiDB.importFullBackupJson(text);
        state.imageCache.clear();
        await loadCards();
        showToast(`${count}枚の名刺データを復元しました`, 'success');
      } catch (err) {
        showToast(err.message || '復元に失敗しました', 'error');
      }
    });

    document.getElementById('btn-export-csv').addEventListener('click', () => {
      const csv = window.MeishiDB.buildCsv(state.cards);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const dateStr = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `meishihub_${dateStr}.csv`);
      showToast('CSVファイルを出力しました', 'success');
    });

    document.getElementById('btn-load-sample').addEventListener('click', handleSeedSamples);

    document.getElementById('btn-clear-all').addEventListener('click', async () => {
      if (!confirm('この端末に保存されている全ての名刺データと画像を削除します。よろしいですか？')) return;
      await window.MeishiDB.clearAllData();
      state.imageCache.clear();
      state.selectedCardId = null;
      renderDesktopEmptyDetail();
      await loadCards();
      showToast('ローカルデータを初期化しました');
    });

    // PWA インストールプロンプト
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      document.getElementById('btn-install-pwa').classList.remove('hidden');
    });

    bindById('btn-install-pwa', 'click', async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      document.getElementById('btn-install-pwa').classList.add('hidden');
    });

    bindById('btn-force-update-app', 'click', async () => {
      showToast('最新版のキャッシュを確認・再読込しています...');
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
        }
      } catch (_) {}
      const sep = location.search ? '&' : '?';
      location.replace(location.pathname + location.search + sep + 'refresh=' + Date.now());
    });

    // ウィンドウリサイズ対応（モバイル↔デスクトップ2ペイン）
    window.addEventListener('resize', () => {
      if (state.selectedCardId && isDesktopLayout()) {
        const card = state.cards.find((c) => c.id === state.selectedCardId);
        if (card) {
          closeMobileDetail();
          renderDetail(card);
        }
      }
    });
  }

  function registerServiceWorker() {
    if (
      'serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    ) {
      let reloadedForSw = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloadedForSw) return;
        reloadedForSw = true;
        location.reload();
      });
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          if (reg && typeof reg.update === 'function') reg.update().catch(() => {});
        })
        .catch(() => {});
    }
  }

  async function boot() {
    window.MeishiSecurity.init();
    window.MeishiCamera.init();
    window.MeishiCamera.setDefaultCaptureHandler(handleNewScanCapture);
    window.MeishiCamera.setBeforeNativeCaptureHook(() => releaseMemoryForCamera(true));
    bindEvents();
    registerServiceWorker();
    await window.MeishiDB.hydrateSettingsFromDB();
    renderSettingsView();
    try {
      await loadCards();
    } catch (_) {
      renderCurrentView();
    }
    // 標準カメラ撮影中にOSのメモリ不足でタブが強制再起動された場合を検知し、救済バナーを表示
    if (window.MeishiCamera.consumeInterruptedCaptureFlag()) {
      const banner = document.getElementById('capture-recovery-banner');
      if (banner) banner.classList.remove('hidden');
      showToast('撮影中にメモリ不足で画面が再読み込みされました。アプリ内カメラまたはアルバム選択をお試しください', 'error');
    }
  }

  // 自動検証用内部フック
  window.MeishiAppDebug = {
    getMemoryStats() {
      return {
        allCards: state.allCards.length,
        activeCards: state.cards.length,
        ramImages: state.imageCache.size,
        dirtyImages: state.dirtyImageKeys.size,
        maxRamImages: MAX_RAM_IMAGES
      };
    },
    seedRamImage(key, val, dirty = false) {
      if (dirty) state.dirtyImageKeys.add(key);
      setCachedImage(key, val);
    },
    releaseMemoryForCamera
  };

  document.addEventListener('DOMContentLoaded', boot);
})();
