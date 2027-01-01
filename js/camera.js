/**
 * スマホカメラ撮影 & 高精度ピント制御モジュール
 * - 制約分離適用: 未対応制約(pointsOfInterest等)でfocusMode全体が失敗する問題を解消
 * - 強制リフォーカス: single-shot単独適用 / manual(distance微調整)→continuous切替でAFモーターを確実に駆動
 * - 正確な座標変換: object-fit:cover およびデジタルズームを考慮したセンサー座標(0..1)算出
 * - AF対応背面レンズ自動選定: 固定焦点のサブレンズを掴んだ場合にAF対応背面レンズへ自動切替
 * - OS標準カメラ直接起動（デフォルト）とアプリ内カメラの切替対応
 */
window.MeishiCamera = (function () {
  let stream = null;
  let videoTrack = null;
  let capabilities = {};
  let videoDevices = [];
  let currentDeviceIndex = -1;
  let facingMode = 'environment';
  let currentZoom = 1.5;
  let hardwareZoomSupported = false;
  let torchEnabled = false;
  let manualFocusActive = false;
  let focusInFlight = false;
  let focusResetTimer = null;

  let activeSide = 'front'; // 'front' | 'back'
  let capturedFront = null;
  let capturedBack = null;
  let capturedAt = null;
  let onCompleteCallback = null;
  let directNativeSession = null;
  let defaultCaptureHandler = null;
  let beforeNativeCaptureHook = null;
  let pendingFilePicker = false;
  let isProcessingFile = false;
  let focusCheckTimers = [];
  const processedFiles = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  let lastProcessedSig = '';
  let lastProcessedAt = 0;

  function getFileSig(file) {
    if (!file) return '';
    return `${file.name || ''}:${file.size || 0}:${file.lastModified || 0}`;
  }

  function isAlreadyProcessed(file) {
    if (!file) return true;
    if (processedFiles && processedFiles.has(file)) return true;
    const sig = getFileSig(file);
    if (sig && sig === lastProcessedSig && Date.now() - lastProcessedAt < 5000) {
      return true;
    }
    return false;
  }

  function markProcessed(file) {
    if (!file) return;
    if (processedFiles) processedFiles.add(file);
    lastProcessedSig = getFileSig(file);
    lastProcessedAt = Date.now();
  }

  const PENDING_CAPTURE_KEY = 'meishihub_pending_capture_at';
  const MAX_EDGE = 1400;
  const JPEG_QUALITY = 0.82;
  const HIGH_RES_FILE_THRESHOLD = 400 * 1024; // 400KB超の高画素スマホ写真はデコード時に縮小展開

  function markPendingCaptureSession() {
    try {
      sessionStorage.setItem(PENDING_CAPTURE_KEY, String(Date.now()));
    } catch (_) {}
  }

  function clearPendingCaptureSession() {
    try {
      sessionStorage.removeItem(PENDING_CAPTURE_KEY);
    } catch (_) {}
  }

  function consumeInterruptedCaptureFlag(maxAgeMs = 300000) {
    try {
      const raw = sessionStorage.getItem(PENDING_CAPTURE_KEY);
      if (!raw) return false;
      sessionStorage.removeItem(PENDING_CAPTURE_KEY);
      const ts = Number(raw);
      return Number.isFinite(ts) && ts > 0 && Date.now() - ts < maxAgeMs;
    } catch (_) {
      return false;
    }
  }

  function setBeforeNativeCaptureHook(fn) {
    beforeNativeCaptureHook = typeof fn === 'function' ? fn : null;
  }

  function showCaptureLoading(message = '撮影した名刺画像を読み込み中...') {
    const overlay = document.getElementById('capture-loading-overlay');
    const txt = document.getElementById('capture-loading-text');
    if (txt) txt.textContent = message;
    if (overlay) overlay.classList.remove('hidden');
  }

  function hideCaptureLoading() {
    const overlay = document.getElementById('capture-loading-overlay');
    if (overlay) overlay.classList.add('hidden');
  }

  function clearFocusCheckTimers() {
    focusCheckTimers.forEach((t) => clearTimeout(t));
    focusCheckTimers = [];
  }

  function setDefaultCaptureHandler(fn) {
    defaultCaptureHandler = typeof fn === 'function' ? fn : null;
  }

  function triggerFileInput(inputEl) {
    if (!inputEl) return;
    if (isProcessingFile) {
      window.MeishiAppToast && window.MeishiAppToast('前の画像を読み込み中です。少しお待ちください');
      return;
    }
    clearFocusCheckTimers();
    pendingFilePicker = true;
    markPendingCaptureSession();
    // OS標準カメラ起動前にRAM上の画像キャッシュを解放し、Androidのメモリ不足によるタブ強制再起動を防ぐ
    if (beforeNativeCaptureHook) {
      try {
        beforeNativeCaptureHook();
      } catch (_) {}
    }
    if (window.MeishiSecurity && typeof window.MeishiSecurity.suspendAutoLock === 'function') {
      window.MeishiSecurity.suspendAutoLock(180000);
    }
    try {
      inputEl.value = '';
    } catch (_) {}
    inputEl.click();
  }

  function inspectPendingInputsOnReturn() {
    if (!pendingFilePicker || isProcessingFile) return;
    const e = els();
    const candidates = [e.inputNative, e.inputGallery];
    for (const inp of candidates) {
      const file = inp && inp.files && inp.files[0];
      if (file && !isAlreadyProcessed(file)) {
        processSelectedFile(file, inp);
        return;
      }
    }
  }

  function scheduleReturnChecks() {
    if (!pendingFilePicker || isProcessingFile) return;
    clearFocusCheckTimers();
    // Android Chrome / 高画素カメラ復帰時はファイル書出・change発火が最大数秒遅れることがあるため段階的に点検
    [120, 450, 1000, 1800, 3000].forEach((delay) => {
      focusCheckTimers.push(setTimeout(inspectPendingInputsOnReturn, delay));
    });
    // 3.5秒待ってもファイルが無ければ自動ロック猶予だけ解除（directNativeSessionは遅延changeに備え保持）
    focusCheckTimers.push(
      setTimeout(() => {
        if (pendingFilePicker && !isProcessingFile) {
          inspectPendingInputsOnReturn();
          if (pendingFilePicker && !isProcessingFile) {
            pendingFilePicker = false;
            clearPendingCaptureSession();
            if (window.MeishiSecurity && typeof window.MeishiSecurity.resumeAutoLock === 'function') {
              window.MeishiSecurity.resumeAutoLock();
            }
          }
        }
      }, 3500)
    );
  }

  function els() {
    return {
      modal: document.getElementById('modal-camera'),
      viewport: document.getElementById('camera-viewport'),
      video: document.getElementById('camera-video'),
      canvas: document.getElementById('camera-canvas'),
      guideOverlay: document.getElementById('camera-guide-overlay'),
      focusReticle: document.getElementById('camera-focus-reticle'),
      afStatus: document.getElementById('camera-af-status'),
      fallback: document.getElementById('camera-fallback'),
      fallbackMsg: document.getElementById('camera-fallback-msg'),
      stepBadge: document.getElementById('camera-step-badge'),
      guideHint: document.getElementById('camera-guide-hint'),
      btnTorch: document.getElementById('btn-camera-torch'),
      btnSwitch: document.getElementById('btn-camera-switch'),
      controlsOverlay: document.getElementById('camera-focus-controls'),
      focusSliderWrap: document.getElementById('camera-mf-wrap'),
      focusSlider: document.getElementById('camera-mf-slider'),
      btnAfReset: document.getElementById('btn-camera-af-reset'),
      slotFront: document.getElementById('slot-front'),
      slotBack: document.getElementById('slot-back'),
      thumbFront: document.getElementById('thumb-front'),
      thumbBack: document.getElementById('thumb-back'),
      btnProceed: document.getElementById('btn-camera-proceed'),
      inputNative: document.getElementById('input-native-camera'),
      inputGallery: document.getElementById('input-gallery-file')
    };
  }

  function init() {
    const e = els();

    document.getElementById('btn-camera-close').addEventListener('click', close);
    e.btnSwitch.addEventListener('click', switchCameraLens);
    e.btnTorch.addEventListener('click', toggleTorch);
    document.getElementById('btn-shutter').addEventListener('click', captureFromVideo);

    e.slotFront.addEventListener('click', () => setActiveSide('front'));
    e.slotBack.addEventListener('click', () => setActiveSide('back'));

    const triggerNative = () => {
      directNativeSession = null;
      triggerFileInput(e.inputNative);
    };
    const triggerGallery = () => {
      directNativeSession = null;
      triggerFileInput(e.inputGallery);
    };

    document.getElementById('btn-native-camera').addEventListener('click', triggerNative);
    document.getElementById('btn-native-camera-bar').addEventListener('click', triggerNative);
    document.getElementById('btn-native-camera-tip').addEventListener('click', triggerNative);
    document.getElementById('btn-pick-gallery').addEventListener('click', triggerGallery);
    document.getElementById('btn-pick-gallery-fallback').addEventListener('click', triggerGallery);

    e.inputNative.addEventListener('change', handleFileSelected);
    e.inputNative.addEventListener('input', handleFileSelected);
    e.inputGallery.addEventListener('change', handleFileSelected);
    e.inputGallery.addEventListener('input', handleFileSelected);

    // OS標準カメラから戻った際の change 取りこぼし対策（Android Chrome / Galaxy対策）
    window.addEventListener('focus', scheduleReturnChecks);
    window.addEventListener('pageshow', scheduleReturnChecks);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleReturnChecks();
      }
    });

    // ズームプリセット（1.0x / 1.5x / 2.0x）
    document.querySelectorAll('.zoom-pill').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const z = parseFloat(btn.dataset.zoom || '1');
        applyZoom(z);
      });
    });

    // マニュアルフォーカス距離スライダー（対応端末用）
    e.focusSlider.addEventListener('input', () => {
      applyManualFocus(parseFloat(e.focusSlider.value));
    });
    e.btnAfReset.addEventListener('click', (ev) => {
      ev.stopPropagation();
      enableContinuousAutoFocus(true);
    });

    // プレビュー画面タップでピント再合わせ（Tap-to-Focus）
    e.viewport.addEventListener('click', (ev) => {
      if (
        ev.target.closest('.camera-focus-controls') ||
        ev.target.closest('.camera-fallback') ||
        ev.target.closest('button') ||
        ev.target.closest('input')
      ) {
        return;
      }
      if (!videoTrack) return;
      handleTapToFocus(ev);
    });

    e.btnProceed.addEventListener('click', () => {
      const result = {
        front: capturedFront,
        back: capturedBack,
        capturedAt: capturedAt || new Date().toISOString()
      };
      const cb = onCompleteCallback;
      close();
      if (cb) cb(result);
    });
  }

  /**
   * 設定に応じて最適なカメラを起動
   * デフォルト（cameraMode: 'native'）ではOSの標準カメラを直接起動してくっきり撮影
   */
  function openSmart(options = {}) {
    const settings = window.MeishiDB ? window.MeishiDB.getSettings() : {};
    if ((settings.cameraMode || 'native') === 'native') {
      openNativeDirect(options);
    } else {
      open(options);
    }
  }

  /**
   * ユーザージェスチャー内で同期的にOS標準カメラを直接起動
   */
  function openNativeDirect(options = {}) {
    const e = els();
    directNativeSession = {
      initialFront: options.initialFront || null,
      initialBack: options.initialBack || null,
      startSide: options.startSide || 'front',
      capturedAt: options.capturedAt || null,
      onComplete: options.onComplete || null
    };
    triggerFileInput(e.inputNative);
  }

  /**
   * アルバム（ギャラリー）から直接名刺画像を選択
   */
  function openGalleryDirect(options = {}) {
    const e = els();
    directNativeSession = {
      initialFront: options.initialFront || null,
      initialBack: options.initialBack || null,
      startSide: options.startSide || 'front',
      capturedAt: options.capturedAt || null,
      onComplete: options.onComplete || null
    };
    triggerFileInput(e.inputGallery);
  }

  async function open(options = {}) {
    directNativeSession = null;
    capturedFront = options.initialFront || null;
    capturedBack = options.initialBack || null;
    capturedAt = options.capturedAt || null;
    activeSide = options.startSide || (capturedFront ? 'back' : 'front');
    onCompleteCallback = options.onComplete || null;
    currentZoom = 1.5;
    torchEnabled = false;
    manualFocusActive = false;

    const e = els();
    e.modal.classList.remove('hidden');
    updateSlotsUI();
    await startStream(null, true);
  }

  function close() {
    stopStream();
    els().modal.classList.add('hidden');
    onCompleteCallback = null;
  }

  function setActiveSide(side) {
    activeSide = side;
    updateSlotsUI();
  }

  function setAfStatus(text, tone = 'info') {
    const el = els().afStatus;
    if (!el) return;
    el.textContent = text;
    el.className = `camera-af-status ${tone}`;
    el.classList.remove('hidden');
  }

  function updateSlotsUI() {
    const e = els();
    e.stepBadge.textContent = activeSide === 'front' ? '表面を撮影' : '裏面を撮影（任意）';
    e.guideHint.textContent =
      activeSide === 'front'
        ? '20cmほど離して枠に合わせ、画面タップでピント調整'
        : '名刺の「裏面」を20cmほど離して枠内に合わせてください';

    e.slotFront.classList.toggle('active-slot', activeSide === 'front');
    e.slotBack.classList.toggle('active-slot', activeSide === 'back');

    if (capturedFront) {
      e.thumbFront.src = capturedFront;
      e.thumbFront.classList.remove('hidden');
      e.slotFront.querySelector('.slot-empty').classList.add('hidden');
    } else {
      e.thumbFront.classList.add('hidden');
      e.slotFront.querySelector('.slot-empty').classList.remove('hidden');
    }

    if (capturedBack) {
      e.thumbBack.src = capturedBack;
      e.thumbBack.classList.remove('hidden');
      e.slotBack.querySelector('.slot-empty').classList.add('hidden');
    } else {
      e.thumbBack.classList.add('hidden');
      e.slotBack.querySelector('.slot-empty').classList.remove('hidden');
    }

    e.btnProceed.classList.toggle('hidden', !capturedFront && !capturedBack);
  }

  async function refreshDeviceList() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const videos = all.filter((d) => d.kind === 'videoinput');
      const rear = videos.filter((d) =>
        /back|rear|environment|背面|広角|ultra|macro|tele|camera2\s+0/i.test(d.label)
      );
      const others = videos.filter((d) => !rear.includes(d));
      videoDevices = rear.length ? [...rear, ...others] : videos;

      if (videoTrack) {
        const activeId = videoTrack.getSettings && videoTrack.getSettings().deviceId;
        const idx = videoDevices.findIndex((d) => d.deviceId === activeId);
        if (idx >= 0) currentDeviceIndex = idx;
      }
    } catch (_) {}
  }

  function hasAnyFocusCapability(caps) {
    return Boolean(
      caps &&
      Array.isArray(caps.focusMode) &&
      caps.focusMode.some((m) => m === 'continuous' || m === 'single-shot' || m === 'manual')
    );
  }

  async function startStream(explicitDeviceId = null, allowAutoSelectAfLens = false) {
    stopStream();
    const e = els();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showFallback('このブラウザではライブカメラを利用できないため、標準カメラまたはアルバムをご利用ください。');
      return;
    }

    const videoConstraints = explicitDeviceId
      ? {
          deviceId: { exact: explicitDeviceId },
          width: { ideal: 2560 },
          height: { ideal: 1920 }
        }
      : {
          facingMode: { ideal: facingMode },
          width: { ideal: 2560 },
          height: { ideal: 1920 }
        };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false
      });
      e.video.srcObject = stream;
      await e.video.play();

      videoTrack = stream.getVideoTracks()[0] || null;
      capabilities =
        videoTrack && typeof videoTrack.getCapabilities === 'function'
          ? videoTrack.getCapabilities() || {}
          : {};

      await refreshDeviceList();

      // 初回起動で固定焦点（AF非対応）のサブレンズを掴んだ場合、他の背面レンズからAF対応レンズを自動探索
      if (allowAutoSelectAfLens && !explicitDeviceId && !hasAnyFocusCapability(capabilities) && videoDevices.length > 1) {
        const currentId = videoTrack && videoTrack.getSettings ? videoTrack.getSettings().deviceId : '';
        const candidates = videoDevices
          .filter((d) => d.deviceId && d.deviceId !== currentId && !/front|user|前面/i.test(d.label))
          .slice(0, 3);

        for (const cand of candidates) {
          try {
            const testStream = await navigator.mediaDevices.getUserMedia({
              video: { deviceId: { exact: cand.deviceId }, width: { ideal: 2560 }, height: { ideal: 1920 } },
              audio: false
            });
            const testTrack = testStream.getVideoTracks()[0];
            const testCaps = testTrack && typeof testTrack.getCapabilities === 'function' ? testTrack.getCapabilities() || {} : {};
            if (hasAnyFocusCapability(testCaps)) {
              // AF対応レンズに切り替え
              stream.getTracks().forEach((t) => t.stop());
              stream = testStream;
              videoTrack = testTrack;
              capabilities = testCaps;
              e.video.srcObject = stream;
              await e.video.play();
              await refreshDeviceList();
              break;
            } else {
              testStream.getTracks().forEach((t) => t.stop());
            }
          } catch (_) {}
        }
      }

      e.fallback.classList.add('hidden');
      e.guideOverlay.classList.remove('hidden');
      e.controlsOverlay.classList.remove('hidden');

      setupTrackCapabilities();
    } catch (err) {
      showFallback('カメラ権限が許可されていないか、HTTPS接続が必要です。下の「標準カメラで撮影」を使うと高画質＆自動マクロで撮影できます。');
    }
  }

  function setupTrackCapabilities() {
    const e = els();

    // 1. 連続オートフォーカスを有効化
    enableContinuousAutoFocus(false);

    // AFステータス初期表示
    const modes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const lensSuffix = videoDevices.length > 1 && currentDeviceIndex >= 0
      ? ` (レンズ ${currentDeviceIndex + 1}/${videoDevices.length})`
      : '';
    if (modes.includes('continuous') || modes.includes('single-shot')) {
      setAfStatus(`AF有効 · タップでピント再調整${lensSuffix}`, 'ready');
    } else if (modes.includes('manual') && capabilities.focusDistance) {
      setAfStatus(`手動ピント対応 · スライダーで調整${lensSuffix}`, 'info');
    } else {
      setAfStatus(`このブラウザはタップAF非対応 · 下の「標準カメラ」推奨${lensSuffix}`, 'warn');
    }

    // 2. トーチ（ライト）対応確認
    torchEnabled = false;
    e.btnTorch.classList.toggle('hidden', !capabilities.torch);
    e.btnTorch.classList.remove('active');

    // 3. ズーム対応確認（ハードウェアズーム優先、非対応時はデジタルズーム）
    hardwareZoomSupported = Boolean(
      capabilities.zoom &&
      typeof capabilities.zoom.min === 'number' &&
      typeof capabilities.zoom.max === 'number' &&
      capabilities.zoom.max > capabilities.zoom.min
    );
    applyZoom(currentZoom);

    // 4. マニュアルフォーカス距離（対応Android等では微調整スライダーを表示）
    const hasManualFocus = Boolean(
      capabilities.focusDistance &&
      modes.includes('manual')
    );
    if (hasManualFocus) {
      e.focusSliderWrap.classList.remove('hidden');
      e.focusSlider.min = capabilities.focusDistance.min;
      e.focusSlider.max = capabilities.focusDistance.max;
      e.focusSlider.step = capabilities.focusDistance.step || 0.01;
      const settings = videoTrack && videoTrack.getSettings ? videoTrack.getSettings() : {};
      e.focusSlider.value =
        typeof settings.focusDistance === 'number'
          ? settings.focusDistance
          : capabilities.focusDistance.min;
    } else {
      e.focusSliderWrap.classList.add('hidden');
    }
  }

  /**
   * 個別制約を安全に単独適用するヘルパー
   * （他の未対応制約の巻き添えでapplyConstraints全体が失敗するのを防ぐ）
   */
  async function safeApplyConstraint(constraintObj) {
    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') return false;
    try {
      await videoTrack.applyConstraints({ advanced: [constraintObj] });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function enableContinuousAutoFocus(showFeedback) {
    manualFocusActive = false;
    const modes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const targetMode = modes.includes('continuous')
      ? 'continuous'
      : modes.includes('single-shot')
        ? 'single-shot'
        : null;

    if (!targetMode) {
      if (showFeedback) {
        window.MeishiAppToast && window.MeishiAppToast('このブラウザはAF制御非対応です。下の「標準カメラ」をご利用ください');
      }
      return false;
    }

    const ok = await safeApplyConstraint({ focusMode: targetMode });
    if (ok && showFeedback) {
      setAfStatus('AF: 連続オートフォーカスに戻しました', 'ready');
      window.MeishiAppToast && window.MeishiAppToast('オートフォーカス（AF）を再設定しました');
    }
    return ok;
  }

  async function applyManualFocus(distance) {
    manualFocusActive = true;
    const ok = await safeApplyConstraint({ focusMode: 'manual', focusDistance: distance });
    if (ok) {
      setAfStatus(`MF手動ピント調整中 (${Number(distance).toFixed(2)})`, 'info');
    }
    return ok;
  }

  async function applyZoom(zoomValue) {
    currentZoom = zoomValue;
    document.querySelectorAll('.zoom-pill').forEach((btn) => {
      const z = parseFloat(btn.dataset.zoom || '1');
      btn.classList.toggle('active', Math.abs(z - zoomValue) < 0.05);
    });

    const e = els();
    if (hardwareZoomSupported && videoTrack && typeof videoTrack.applyConstraints === 'function') {
      const clamped = Math.min(capabilities.zoom.max, Math.max(capabilities.zoom.min, zoomValue));
      const ok = await safeApplyConstraint({ zoom: clamped });
      if (ok) {
        e.video.style.transform = '';
        return;
      }
    }

    // ハードウェアズーム非対応機種向け：プレビューを高解像度デジタルズーム
    e.video.style.transform = zoomValue > 1 ? `scale(${zoomValue})` : '';
  }

  /**
   * タップ座標を object-fit:cover & デジタルズームを考慮した正確なセンサー正規化座標 (0..1) へ変換
   */
  function computeSensorPoint(clientX, clientY, viewportRect, videoW, videoH, digitalScale) {
    const viewW = viewportRect.width || 1;
    const viewH = viewportRect.height || 1;
    const relX = (clientX - viewportRect.left) / viewW;
    const relY = (clientY - viewportRect.top) / viewH;

    // デジタルズーム補正（画面中央基準で拡大されているため中心側へ引き戻す）
    const scale = digitalScale > 1 ? digitalScale : 1;
    const unzoomedX = 0.5 + (relX - 0.5) / scale;
    const unzoomedY = 0.5 + (relY - 0.5) / scale;

    if (!videoW || !videoH) {
      return {
        x: Math.max(0, Math.min(1, unzoomedX)),
        y: Math.max(0, Math.min(1, unzoomedY))
      };
    }

    // object-fit: cover 補正
    const viewAspect = viewW / viewH;
    const videoAspect = videoW / videoH;
    let normX = unzoomedX;
    let normY = unzoomedY;

    if (videoAspect > viewAspect) {
      // 横長の映像が左右クロップされている
      const visibleWidthRatio = viewAspect / videoAspect;
      const offsetX = (1 - visibleWidthRatio) / 2;
      normX = offsetX + unzoomedX * visibleWidthRatio;
    } else if (videoAspect < viewAspect) {
      // 縦長の映像が上下クロップされている
      const visibleHeightRatio = videoAspect / viewAspect;
      const offsetY = (1 - visibleHeightRatio) / 2;
      normY = offsetY + unzoomedY * visibleHeightRatio;
    }

    return {
      x: Math.max(0, Math.min(1, normX)),
      y: Math.max(0, Math.min(1, normY))
    };
  }

  /**
   * タップ位置に対する確実なリフォーカス実行エンジン
   * 戻り値: { supported: boolean, method: string, poiApplied: boolean, point: {x,y} }
   */
  async function triggerFocusAt(normX, normY) {
    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') {
      return { supported: false, method: 'no-track', poiApplied: false, point: { x: normX, y: normY } };
    }

    const modes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const expModes = Array.isArray(capabilities.exposureMode) ? capabilities.exposureMode : [];
    let poiApplied = false;

    // Step 1: pointsOfInterest を対応端末のみ単独適用（他制約と混ぜない！）
    if ('pointsOfInterest' in capabilities) {
      poiApplied = await safeApplyConstraint({ pointsOfInterest: [{ x: normX, y: normY }] });
    }

    // Step 2: フォーカスモーターを確実に駆動する方式を優先順に実行
    if (modes.includes('single-shot')) {
      const ok = await safeApplyConstraint({ focusMode: 'single-shot' });
      if (ok) {
        if (expModes.includes('single-shot')) {
          safeApplyConstraint({ exposureMode: 'single-shot' });
        }
        if (modes.includes('continuous') && !manualFocusActive) {
          clearTimeout(focusResetTimer);
          focusResetTimer = setTimeout(() => {
            if (videoTrack && !manualFocusActive) {
              safeApplyConstraint({ focusMode: 'continuous' });
              if (expModes.includes('continuous')) {
                safeApplyConstraint({ exposureMode: 'continuous' });
              }
            }
          }, 1000);
        }
        return { supported: true, method: 'single-shot', poiApplied, point: { x: normX, y: normY } };
      }
    }

    // 方式B: single-shot 非対応だが manual + focusDistance + continuous がある場合
    // → 一瞬だけ focusDistance をずらして manual にし、直後に continuous へ戻してAFを再探索させる！
    if (modes.includes('manual') && modes.includes('continuous') && capabilities.focusDistance) {
      const minD = Number(capabilities.focusDistance.min);
      const maxD = Number(capabilities.focusDistance.max);
      const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
      const curD = typeof settings.focusDistance === 'number' ? settings.focusDistance : minD;
      const span = Math.max(0.01, maxD - minD);
      const nudge = curD + span * 0.15 <= maxD ? curD + span * 0.15 : Math.max(minD, curD - span * 0.15);

      const kicked = await safeApplyConstraint({ focusMode: 'manual', focusDistance: nudge });
      if (kicked) {
        await new Promise((r) => setTimeout(r, 140));
        const restored = await safeApplyConstraint({ focusMode: 'continuous' });
        if (restored) {
          return { supported: true, method: 'manual-kick-continuous', poiApplied, point: { x: normX, y: normY } };
        }
      }
    }

    // 方式C: continuous のみ対応（none があれば一瞬解除してから再適用）
    if (modes.includes('continuous')) {
      if (modes.includes('none')) {
        await safeApplyConstraint({ focusMode: 'none' });
        await new Promise((r) => setTimeout(r, 90));
      }
      const ok = await safeApplyConstraint({ focusMode: 'continuous' });
      if (ok) {
        return { supported: true, method: 'continuous-retrigger', poiApplied, point: { x: normX, y: normY } };
      }
    }

    return { supported: false, method: 'unsupported', poiApplied, point: { x: normX, y: normY } };
  }

  async function handleTapToFocus(ev) {
    if (focusInFlight) return;
    focusInFlight = true;

    const e = els();
    const rect = e.viewport.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;

    // フォーカス枠を表示（探索中：黄色）
    const ret = e.focusReticle;
    ret.style.left = `${px}px`;
    ret.style.top = `${py}px`;
    ret.className = 'focus-reticle animate';
    clearTimeout(ret._hideTimer);

    const digitalScale = !hardwareZoomSupported && currentZoom > 1 ? currentZoom : 1;
    const pt = computeSensorPoint(
      ev.clientX,
      ev.clientY,
      rect,
      e.video.videoWidth,
      e.video.videoHeight,
      digitalScale
    );

    setAfStatus('ピント合わせ中...', 'focusing');

    try {
      const result = await triggerFocusAt(pt.x, pt.y);
      if (result.supported) {
        ret.className = 'focus-reticle focused';
        setAfStatus(
          result.poiApplied
            ? 'AF: タップ位置にピント調整しました'
            : 'AF: ピントを再調整しました',
          'ready'
        );
      } else {
        ret.className = 'focus-reticle unsupported';
        setAfStatus('このブラウザはタップAF非対応 · 下の「標準カメラ」でくっきり撮影できます', 'warn');
        window.MeishiAppToast &&
          window.MeishiAppToast('このブラウザはタップAF非対応のため、下の「標準カメラ」がおすすめです');
      }
    } finally {
      focusInFlight = false;
      ret._hideTimer = setTimeout(() => ret.classList.add('hidden'), 1300);
    }
  }

  async function toggleTorch() {
    if (!videoTrack || !capabilities.torch) return;
    torchEnabled = !torchEnabled;
    const ok = await safeApplyConstraint({ torch: torchEnabled });
    if (ok) {
      els().btnTorch.classList.toggle('active', torchEnabled);
    } else {
      torchEnabled = false;
      window.MeishiAppToast && window.MeishiAppToast('ライトの切り替えに対応していません');
    }
  }

  function showFallback(msg) {
    const e = els();
    e.fallbackMsg.textContent = msg;
    e.fallback.classList.remove('hidden');
    e.guideOverlay.classList.add('hidden');
    e.controlsOverlay.classList.add('hidden');
    if (e.afStatus) e.afStatus.classList.add('hidden');
  }

  function stopStream() {
    clearTimeout(focusResetTimer);
    focusInFlight = false;
    if (videoTrack && torchEnabled) {
      safeApplyConstraint({ torch: false });
    }
    torchEnabled = false;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    videoTrack = null;
    capabilities = {};
    const v = els().video;
    if (v) {
      v.srcObject = null;
      v.style.transform = '';
    }
  }

  async function switchCameraLens() {
    await refreshDeviceList();
    if (videoDevices.length > 1) {
      currentDeviceIndex = (currentDeviceIndex + 1) % videoDevices.length;
      const nextDev = videoDevices[currentDeviceIndex];
      await startStream(nextDev.deviceId, false);
      const label = nextDev.label || `カメラ ${currentDeviceIndex + 1}`;
      window.MeishiAppToast && window.MeishiAppToast(`レンズ切替: ${label}`);
    } else {
      facingMode = facingMode === 'environment' ? 'user' : 'environment';
      await startStream(null, false);
    }
  }

  function captureFromVideo() {
    const e = els();
    if (!stream || !e.video.videoWidth) {
      triggerFileInput(e.inputNative);
      return;
    }

    const vw = e.video.videoWidth;
    const vh = e.video.videoHeight;

    // デジタルズーム使用時はズーム倍率に応じて中央領域をクロップ
    const digitalScale = !hardwareZoomSupported && currentZoom > 1 ? currentZoom : 1;
    const effectiveW = vw / digitalScale;
    const effectiveH = vh / digitalScale;

    // ガイド枠（91:55）付近を余裕を持ってクロップ
    const targetAspect = 91 / 55;
    let cropW = effectiveW * 0.9;
    let cropH = cropW / targetAspect;
    if (cropH > effectiveH * 0.85) {
      cropH = effectiveH * 0.85;
      cropW = cropH * targetAspect;
    }
    const sx = Math.max(0, (vw - cropW) / 2);
    const sy = Math.max(0, (vh - cropH) / 2);

    const scale = Math.min(1, MAX_EDGE / Math.max(cropW, cropH));
    const outW = Math.round(cropW * scale);
    const outH = Math.round(cropH * scale);

    e.canvas.width = outW;
    e.canvas.height = outH;
    const ctx = e.canvas.getContext('2d');
    ctx.drawImage(e.video, sx, sy, cropW, cropH, 0, 0, outW, outH);

    const dataUrl = e.canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    onImageCaptured(dataUrl);
  }

  function handleFileSelected(event) {
    const inputEl = event.target;
    const file = inputEl && inputEl.files && inputEl.files[0];
    if (!file) {
      return;
    }
    processSelectedFile(file, inputEl);
  }

  async function processSelectedFile(initialFile, inputEl) {
    if (!initialFile) return;
    if (isAlreadyProcessed(initialFile)) return;
    if (isProcessingFile) return;

    isProcessingFile = true;
    pendingFilePicker = false;
    clearPendingCaptureSession();
    clearFocusCheckTimers();
    markProcessed(initialFile);

    showCaptureLoading('撮影した名刺画像を読み込み中...');
    let deliveryAction = null;
    try {
      let file = initialFile;
      // Android標準カメラ直後に一時ファイルが0バイトのまま返るケースへの待機リトライ
      for (let retry = 0; retry < 3 && file.size === 0; retry++) {
        await new Promise((r) => setTimeout(r, 200));
        const refreshed = inputEl && inputEl.files && inputEl.files[0];
        if (refreshed && refreshed.size > 0) {
          file = refreshed;
          markProcessed(file);
          break;
        }
      }

      if (file.size === 0) {
        throw new Error('カメラ画像が空（0バイト）でした。もう一度撮影してください。');
      }

      const optimized = await optimizeImageFile(file);
      const modalEl = els().modal;
      const isModalHidden = !modalEl || modalEl.classList.contains('hidden');

      if (directNativeSession) {
        const sess = directNativeSession;
        directNativeSession = null;
        const result = {
          front: sess.startSide === 'back' ? sess.initialFront : optimized,
          back: sess.startSide === 'back' ? optimized : sess.initialBack,
          capturedAt: sess.capturedAt || new Date().toISOString()
        };
        if (sess.onComplete) {
          deliveryAction = () => sess.onComplete(result);
        }
      } else if (isModalHidden && defaultCaptureHandler) {
        // モーダルが閉じているのにセッションが消失した場合でも取りこぼさず新規登録へ引き継ぐ
        const handler = defaultCaptureHandler;
        deliveryAction = () =>
          handler({
            front: optimized,
            back: null,
            capturedAt: new Date().toISOString()
          });
      } else {
        deliveryAction = () => onImageCaptured(optimized);
      }
    } catch (err) {
      directNativeSession = null;
      window.MeishiAppToast &&
        window.MeishiAppToast(err && err.message ? err.message : '画像の読み込みに失敗しました。もう一度撮影してください', 'error');
    } finally {
      // 画像デコード完了時点で即座にロックとローディングを解放（OCR通信中も再撮影・操作を阻害しない）
      isProcessingFile = false;
      hideCaptureLoading();
      if (inputEl) {
        try {
          inputEl.value = '';
        } catch (_) {}
      }
      setTimeout(() => {
        if (!pendingFilePicker && window.MeishiSecurity && typeof window.MeishiSecurity.resumeAutoLock === 'function') {
          window.MeishiSecurity.resumeAutoLock();
        }
      }, 500);
    }

    if (deliveryAction) {
      try {
        await deliveryAction();
      } catch (err) {
        window.MeishiAppToast &&
          window.MeishiAppToast(err && err.message ? err.message : '撮影した名刺の反映に失敗しました', 'error');
      }
    }
  }

  function onImageCaptured(dataUrl) {
    if (!capturedAt) capturedAt = new Date().toISOString();
    if (activeSide === 'front') {
      capturedFront = dataUrl;
      if (!capturedBack) activeSide = 'back';
    } else {
      capturedBack = dataUrl;
    }
    updateSlotsUI();
    window.MeishiAppToast &&
      window.MeishiAppToast(
        activeSide === 'back' && capturedFront && !capturedBack
          ? '表面を撮影しました（裏面を撮るか「OCR読み取りへ」をタップ）'
          : '撮影しました。「OCR読み取りへ」をタップしてください',
        'success'
      );
  }

  /**
   * 選択された画像ファイルを長辺 MAX_EDGE px の高画質JPEGへ変換
   * 3段階フォールバック（createImageBitmap → ObjectURL → FileReader）で
   * Android高画素カメラ（12MP〜50MP）でも低メモリ・高確率で確実にデコードする
   */
  function drawSourceToJpeg(source, srcW, srcH) {
    if (!srcW || !srcH) {
      throw new Error('画像サイズを読み取れませんでした');
    }
    const scale = Math.min(1, MAX_EDGE / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvasコンテキストの取得に失敗しました');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(source, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    // Canvasメモリ解放を促す
    canvas.width = 0;
    canvas.height = 0;
    if (!dataUrl || !dataUrl.startsWith('data:image/') || dataUrl.length < 64) {
      throw new Error('JPEG変換に失敗しました');
    }
    return dataUrl;
  }

  async function optimizeViaImageBitmap(file) {
    if (typeof createImageBitmap !== 'function') {
      throw new Error('createImageBitmap unsupported');
    }
    let bitmap = null;
    try {
      // 400KB超の高画素スマホ写真（12MP〜50MP等）はデコード段階で縮小展開し、ピークRAMを1/4〜1/16に抑える
      const isLargePhoto = file && typeof file.size === 'number' && file.size > HIGH_RES_FILE_THRESHOLD;
      if (isLargePhoto) {
        try {
          bitmap = await createImageBitmap(file, {
            resizeWidth: 1600,
            resizeQuality: 'high',
            imageOrientation: 'from-image'
          });
        } catch (_) {
          bitmap = null;
        }
      }
      if (!bitmap) {
        try {
          bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch (_) {
          bitmap = await createImageBitmap(file);
        }
      }
      return drawSourceToJpeg(bitmap, bitmap.width, bitmap.height);
    } finally {
      if (bitmap && typeof bitmap.close === 'function') {
        try {
          bitmap.close();
        } catch (_) {}
      }
    }
  }

  function optimizeViaObjectUrl(file) {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return Promise.reject(new Error('ObjectURL unsupported'));
    }
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      const cleanup = () => {
        try {
          URL.revokeObjectURL(objUrl);
        } catch (_) {}
      };
      img.onload = async () => {
        try {
          if (typeof img.decode === 'function') {
            await img.decode().catch(() => {});
          }
          const out = drawSourceToJpeg(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
          cleanup();
          resolve(out);
        } catch (err) {
          cleanup();
          reject(err);
        }
      };
      img.onerror = (err) => {
        cleanup();
        reject(err || new Error('ObjectURL image load failed'));
      };
      img.src = objUrl;
    });
  }

  function optimizeViaFileReader(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          try {
            resolve(drawSourceToJpeg(img, img.naturalWidth || img.width, img.naturalHeight || img.height));
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = () => reject(new Error('画像のデコードに失敗しました'));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('ファイルの読み込みに失敗しました'));
      reader.readAsDataURL(file);
    });
  }

  function withTimeout(promise, ms, label) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function optimizeImageFile(file) {
    try {
      return await withTimeout(optimizeViaImageBitmap(file), 15000, 'ImageBitmap');
    } catch (_) {}
    try {
      return await withTimeout(optimizeViaObjectUrl(file), 15000, 'ObjectURL');
    } catch (_) {}
    return withTimeout(optimizeViaFileReader(file), 20000, 'FileReader');
  }

  // 自動検証用内部フック
  const _test = {
    computeSensorPoint,
    triggerFocusAt,
    inspectPendingInputsOnReturn,
    processSelectedFile,
    setMockTrack(track) {
      videoTrack = track;
      capabilities = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() || {} : {};
      manualFocusActive = false;
      focusInFlight = false;
    },
    getState() {
      return {
        capabilities,
        currentZoom,
        hardwareZoomSupported,
        manualFocusActive,
        pendingFilePicker,
        isProcessingFile,
        hasDirectNativeSession: Boolean(directNativeSession)
      };
    }
  };

  return {
    init,
    open,
    openSmart,
    openNativeDirect,
    openGalleryDirect,
    close,
    setDefaultCaptureHandler,
    setBeforeNativeCaptureHook,
    consumeInterruptedCaptureFlag,
    showCaptureLoading,
    hideCaptureLoading,
    optimizeImageFile,
    _test
  };
})();
