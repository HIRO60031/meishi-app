/**
 * スマホカメラ撮影 & ピント最適化モジュール
 * - 連続AF + 画面タップでピント再合わせ（Tap-to-Focus）
 * - 1.0x / 1.5x / 2.0x ズーム（ハードウェアズーム優先＋高解像度デジタルズームフォールバック）
 *   ※初期1.5xにより、名刺から20cmほど離して最短撮影距離のボケを回避します
 * - マニュアルフォーカス距離スライダー（対応Android端末で自動表示）
 * - 複数背面レンズの順送り切替 + ライト（トーチ）ON/OFF
 * - OS標準カメラ（自動マクロ・手ブレ補正フル活用）へのワンタップ切替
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

  let activeSide = 'front'; // 'front' | 'back'
  let capturedFront = null;
  let capturedBack = null;
  let capturedAt = null;
  let onCompleteCallback = null;
  let directNativeSession = null;

  const MAX_EDGE = 2000;
  const JPEG_QUALITY = 0.9;

  function els() {
    return {
      modal: document.getElementById('modal-camera'),
      viewport: document.getElementById('camera-viewport'),
      video: document.getElementById('camera-video'),
      canvas: document.getElementById('camera-canvas'),
      guideOverlay: document.getElementById('camera-guide-overlay'),
      focusReticle: document.getElementById('camera-focus-reticle'),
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
      e.inputNative.value = '';
      e.inputNative.click();
    };
    const triggerGallery = () => {
      e.inputGallery.value = '';
      e.inputGallery.click();
    };

    document.getElementById('btn-native-camera').addEventListener('click', triggerNative);
    document.getElementById('btn-native-camera-bar').addEventListener('click', triggerNative);
    document.getElementById('btn-native-camera-tip').addEventListener('click', triggerNative);
    document.getElementById('btn-pick-gallery').addEventListener('click', triggerGallery);
    document.getElementById('btn-pick-gallery-fallback').addEventListener('click', triggerGallery);

    e.inputNative.addEventListener('change', handleFileSelected);
    e.inputGallery.addEventListener('change', handleFileSelected);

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
      if (ev.target.closest('.camera-focus-controls') || ev.target.closest('.camera-fallback') || ev.target.closest('button')) {
        return;
      }
      if (!stream || !videoTrack) return;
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
    e.inputNative.value = '';
    e.inputNative.click();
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
    await startStream();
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
      // 背面カメラを先頭にまとめる
      const rear = videos.filter((d) => /back|rear|environment|背面|広角|ultra|macro|tele|camera2\s+0/i.test(d.label));
      const others = videos.filter((d) => !rear.includes(d));
      videoDevices = rear.length ? [...rear, ...others] : videos;

      if (videoTrack) {
        const activeId = videoTrack.getSettings && videoTrack.getSettings().deviceId;
        const idx = videoDevices.findIndex((d) => d.deviceId === activeId);
        if (idx >= 0) currentDeviceIndex = idx;
      }
    } catch (_) {}
  }

  async function startStream(explicitDeviceId = null) {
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

      e.fallback.classList.add('hidden');
      e.guideOverlay.classList.remove('hidden');
      e.controlsOverlay.classList.remove('hidden');

      await refreshDeviceList();
      setupTrackCapabilities();
    } catch (err) {
      showFallback('カメラ権限が許可されていないか、HTTPS接続が必要です。下の「標準カメラで撮影」を使うと高画質＆自動マクロで撮影できます。');
    }
  }

  function setupTrackCapabilities() {
    const e = els();

    // 1. 連続オートフォーカスを有効化
    enableContinuousAutoFocus(false);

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
      Array.isArray(capabilities.focusMode) &&
      capabilities.focusMode.includes('manual')
    );
    if (hasManualFocus) {
      e.focusSliderWrap.classList.remove('hidden');
      e.focusSlider.min = capabilities.focusDistance.min;
      e.focusSlider.max = capabilities.focusDistance.max;
      e.focusSlider.step = capabilities.focusDistance.step || 0.01;
      const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
      e.focusSlider.value =
        typeof settings.focusDistance === 'number'
          ? settings.focusDistance
          : capabilities.focusDistance.min;
    } else {
      e.focusSliderWrap.classList.add('hidden');
    }
  }

  async function enableContinuousAutoFocus(showFeedback) {
    manualFocusActive = false;
    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') return;
    const modes = capabilities.focusMode || [];
    const targetMode = modes.includes('continuous')
      ? 'continuous'
      : modes.includes('single-shot')
        ? 'single-shot'
        : null;

    if (!targetMode) {
      if (showFeedback) {
        window.MeishiAppToast && window.MeishiAppToast('少し離して「1.5x / 2.0x」にするか、標準カメラをお試しください');
      }
      return;
    }

    try {
      await videoTrack.applyConstraints({
        advanced: [{ focusMode: targetMode }]
      });
      if (showFeedback) {
        window.MeishiAppToast && window.MeishiAppToast('オートフォーカス（AF）を再設定しました');
      }
    } catch (_) {}
  }

  async function applyManualFocus(distance) {
    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') return;
    manualFocusActive = true;
    try {
      await videoTrack.applyConstraints({
        advanced: [{ focusMode: 'manual', focusDistance: distance }]
      });
    } catch (_) {}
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
      try {
        await videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
        e.video.style.transform = '';
        return;
      } catch (_) {}
    }

    // ハードウェアズーム非対応機種向け：プレビューを高解像度デジタルズーム
    e.video.style.transform = zoomValue > 1 ? `scale(${zoomValue})` : '';
  }

  async function handleTapToFocus(ev) {
    const e = els();
    const rect = e.viewport.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;

    // フォーカス枠アニメーション表示
    const ret = e.focusReticle;
    ret.style.left = `${px}px`;
    ret.style.top = `${py}px`;
    ret.classList.remove('hidden', 'animate');
    void ret.offsetWidth;
    ret.classList.add('animate');
    clearTimeout(ret._hideTimer);
    ret._hideTimer = setTimeout(() => ret.classList.add('hidden'), 1100);

    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') return;

    const normX = Math.max(0, Math.min(1, px / rect.width));
    const normY = Math.max(0, Math.min(1, py / rect.height));
    const modes = capabilities.focusMode || [];

    try {
      const adv = {};
      if (modes.includes('single-shot')) adv.focusMode = 'single-shot';
      else if (modes.includes('continuous')) adv.focusMode = 'continuous';
      if ('pointsOfInterest' in capabilities || modes.length > 0) {
        adv.pointsOfInterest = [{ x: normX, y: normY }];
      }
      if (Object.keys(adv).length > 0) {
        await videoTrack.applyConstraints({ advanced: [adv] });
      }
      // single-shot 後に再び連続AFへ戻す
      if (modes.includes('single-shot') && modes.includes('continuous') && !manualFocusActive) {
        setTimeout(() => {
          if (videoTrack && !manualFocusActive) {
            videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
          }
        }, 900);
      }
    } catch (_) {
      // pointsOfInterest 非対応ブラウザ向けフォールバック：AF再トリガ
      enableContinuousAutoFocus(false);
    }
  }

  async function toggleTorch() {
    if (!videoTrack || !capabilities.torch) return;
    torchEnabled = !torchEnabled;
    try {
      await videoTrack.applyConstraints({ advanced: [{ torch: torchEnabled }] });
      els().btnTorch.classList.toggle('active', torchEnabled);
    } catch (_) {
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
  }

  function stopStream() {
    if (videoTrack && torchEnabled) {
      try {
        videoTrack.applyConstraints({ advanced: [{ torch: false }] });
      } catch (_) {}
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
      await startStream(nextDev.deviceId);
      const label = nextDev.label || `カメラ ${currentDeviceIndex + 1}`;
      window.MeishiAppToast && window.MeishiAppToast(`レンズ切替: ${label}`);
    } else {
      facingMode = facingMode === 'environment' ? 'user' : 'environment';
      await startStream();
    }
  }

  function captureFromVideo() {
    const e = els();
    if (!stream || !e.video.videoWidth) {
      e.inputNative.value = '';
      e.inputNative.click();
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

  async function handleFileSelected(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) {
      directNativeSession = null;
      return;
    }
    try {
      const optimized = await optimizeImageFile(file);
      if (directNativeSession) {
        const sess = directNativeSession;
        directNativeSession = null;
        const result = {
          front: sess.startSide === 'back' ? sess.initialFront : optimized,
          back: sess.startSide === 'back' ? optimized : sess.initialBack,
          capturedAt: sess.capturedAt || new Date().toISOString()
        };
        if (sess.onComplete) sess.onComplete(result);
        return;
      }
      onImageCaptured(optimized);
    } catch (err) {
      directNativeSession = null;
      window.MeishiAppToast && window.MeishiAppToast('画像の読み込みに失敗しました', 'error');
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
   */
  function optimizeImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
          const w = Math.round(img.width * scale);
          const h = Math.round(img.height * scale);
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', JPEG_QUALITY));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  return {
    init,
    open,
    openSmart,
    openNativeDirect,
    close,
    optimizeImageFile
  };
})();
