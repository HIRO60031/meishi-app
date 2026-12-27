/**
 * スマホカメラ撮影 & 画像最適化モジュール
 * 背面カメラの名刺ガイド枠クロップ撮影 + 標準カメラ/アルバムのフォールバック対応
 */
window.MeishiCamera = (function () {
  let stream = null;
  let facingMode = 'environment';
  let activeSide = 'front'; // 'front' | 'back'
  let capturedFront = null;
  let capturedBack = null;
  let capturedAt = null;
  let onCompleteCallback = null;

  const MAX_EDGE = 1600;
  const JPEG_QUALITY = 0.86;

  function els() {
    return {
      modal: document.getElementById('modal-camera'),
      video: document.getElementById('camera-video'),
      canvas: document.getElementById('camera-canvas'),
      guideOverlay: document.getElementById('camera-guide-overlay'),
      fallback: document.getElementById('camera-fallback'),
      fallbackMsg: document.getElementById('camera-fallback-msg'),
      stepBadge: document.getElementById('camera-step-badge'),
      guideHint: document.getElementById('camera-guide-hint'),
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
    document.getElementById('btn-camera-switch').addEventListener('click', switchCamera);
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
    document.getElementById('btn-pick-gallery').addEventListener('click', triggerGallery);
    document.getElementById('btn-pick-gallery-fallback').addEventListener('click', triggerGallery);

    e.inputNative.addEventListener('change', handleFileSelected);
    e.inputGallery.addEventListener('change', handleFileSelected);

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

  async function open(options = {}) {
    capturedFront = options.initialFront || null;
    capturedBack = options.initialBack || null;
    capturedAt = options.capturedAt || null;
    activeSide = options.startSide || (capturedFront ? 'back' : 'front');
    onCompleteCallback = options.onComplete || null;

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
        ? '名刺の「表面」を枠内に合わせてください'
        : '名刺の「裏面」を枠内に合わせてください';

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

  async function startStream() {
    stopStream();
    const e = els();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showFallback('このブラウザではライブカメラを利用できないため、標準カメラまたはアルバムをご利用ください。');
      return;
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        },
        audio: false
      });
      e.video.srcObject = stream;
      await e.video.play();
      e.fallback.classList.add('hidden');
      e.guideOverlay.classList.remove('hidden');
    } catch (err) {
      showFallback('カメラ権限が許可されていないか、HTTPS接続が必要です。下の「標準カメラ」または「アルバム」から撮影できます。');
    }
  }

  function showFallback(msg) {
    const e = els();
    e.fallbackMsg.textContent = msg;
    e.fallback.classList.remove('hidden');
    e.guideOverlay.classList.add('hidden');
  }

  function stopStream() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    const v = els().video;
    if (v) v.srcObject = null;
  }

  async function switchCamera() {
    facingMode = facingMode === 'environment' ? 'user' : 'environment';
    await startStream();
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

    // ガイド枠（91:55）付近を少し余裕を持ってクロップ
    const targetAspect = 91 / 55;
    let cropW = vw * 0.92;
    let cropH = cropW / targetAspect;
    if (cropH > vh * 0.85) {
      cropH = vh * 0.85;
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
    if (!file) return;
    try {
      const optimized = await optimizeImageFile(file);
      onImageCaptured(optimized);
    } catch (err) {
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
   * 選択された画像ファイルを長辺 MAX_EDGE px の軽量JPEGへ変換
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
    close,
    optimizeImageFile
  };
})();
