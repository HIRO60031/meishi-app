/**
 * 名刺自動検出・余白切り抜き・向き自動補正モジュール（Canvas画像処理）
 * - AI（Gemini Vision）が返した名刺領域 [ymin, xmin, ymax, xmax] (0..1000) と
 *   正立回転角 (0/90/180/270) に基づき、背景をカットして正しい向きに整えます。
 * - API未使用時や手動ボタン押下時のために、背景色サンプリングによるローカル自動切り抜きも提供します。
 */
window.MeishiCropper = (function () {
  const MAX_EDGE = 1400;
  const JPEG_QUALITY = 0.82;

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = dataUrl;
    });
  }

  function normalizeRotation(deg) {
    const n = Math.round(Number(deg) || 0);
    const mod = ((n % 360) + 360) % 360;
    if (mod >= 45 && mod < 135) return 90;
    if (mod >= 135 && mod < 225) return 180;
    if (mod >= 225 && mod < 315) return 270;
    return 0;
  }

  function validateBox(box) {
    if (!Array.isArray(box) || box.length !== 4) return null;
    const nums = box.map((v) => Number(v));
    if (nums.some((v) => isNaN(v))) return null;
    let [ymin, xmin, ymax, xmax] = nums;
    // 0..1 で返された場合の正規化フォールバック
    if (ymax <= 1 && xmax <= 1 && ymax > 0 && xmax > 0) {
      ymin *= 1000;
      xmin *= 1000;
      ymax *= 1000;
      xmax *= 1000;
    }
    ymin = Math.max(0, Math.min(1000, ymin));
    xmin = Math.max(0, Math.min(1000, xmin));
    ymax = Math.max(0, Math.min(1000, ymax));
    xmax = Math.max(0, Math.min(1000, xmax));

    const h = ymax - ymin;
    const w = xmax - xmin;
    // 誤検出（極端に小さい領域）を除外
    if (w < 150 || h < 150) return null;
    return [ymin, xmin, ymax, xmax];
  }

  /**
   * 切り抜き＋時計回り回転を実行して最適化JPEG DataURLを返す
   */
  async function cropAndOrientImage(dataUrl, transform) {
    if (!dataUrl || !transform) return { dataUrl, changed: false };
    const box = validateBox(transform.box);
    const rotation = normalizeRotation(transform.rotation);

    if (!box && rotation === 0) {
      return { dataUrl, changed: false };
    }

    const img = await loadImage(dataUrl);
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;

    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;
    let cropped = false;

    if (box) {
      const [ymin, xmin, ymax, xmax] = box;
      // すでに画面全体（96%以上）が名刺なら不要なクロップを避ける
      const areaRatio = ((xmax - xmin) * (ymax - ymin)) / 1000000;
      if (areaRatio < 0.96) {
        // 名刺の端が欠けないよう約0.8%の極小安全マージンを付与
        const padX = (xmax - xmin) * 0.008;
        const padY = (ymax - ymin) * 0.008;
        const x1 = Math.max(0, (xmin - padX) / 1000);
        const y1 = Math.max(0, (ymin - padY) / 1000);
        const x2 = Math.min(1, (xmax + padX) / 1000);
        const y2 = Math.min(1, (ymax + padY) / 1000);
        sx = Math.round(x1 * iw);
        sy = Math.round(y1 * ih);
        sw = Math.max(20, Math.round((x2 - x1) * iw));
        sh = Math.max(20, Math.round((y2 - y1) * ih));
        cropped = true;
      }
    }

    if (!cropped && rotation === 0) {
      return { dataUrl, changed: false };
    }

    const scale = Math.min(1, MAX_EDGE / Math.max(sw, sh));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    const swapWH = rotation === 90 || rotation === 270;
    const outW = swapWH ? dh : dw;
    const outH = swapWH ? dw : dh;

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);

    ctx.save();
    ctx.translate(outW / 2, outH / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(img, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();

    const outDataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    canvas.width = 0;
    canvas.height = 0;

    return {
      dataUrl: outDataUrl,
      changed: true,
      cropped,
      rotation,
      width: outW,
      height: outH
    };
  }

  /**
   * 任意角度（90度刻み）の手動回転
   */
  async function rotateImage(dataUrl, clockwiseDeg = 90) {
    return cropAndOrientImage(dataUrl, { box: null, rotation: clockwiseDeg });
  }

  /**
   * ローカル画像処理による名刺自動検出＆余白切り抜き
   * 四隅から背景色を推定し、前景（名刺）領域の境界を検出します
   */
  async function autoDetectAndCropLocal(dataUrl) {
    if (!dataUrl) return { dataUrl, changed: false };
    const img = await loadImage(dataUrl);
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;

    // 高速解析用の縮小キャンバス（長辺320px）
    const sampleScale = Math.min(1, 320 / Math.max(iw, ih));
    const w = Math.max(32, Math.round(iw * sampleScale));
    const h = Math.max(32, Math.round(ih * sampleScale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    canvas.width = 0;
    canvas.height = 0;

    // 4隅の小領域（各辺5%角）の平均色を背景代表色として取得
    const cornerSize = Math.max(4, Math.floor(Math.min(w, h) * 0.05));
    const sampleCorners = [
      [0, 0],
      [w - cornerSize, 0],
      [0, h - cornerSize],
      [w - cornerSize, h - cornerSize]
    ];

    let bgR = 0, bgG = 0, bgB = 0, bgCount = 0;
    const cornerColors = [];
    for (const [cx, cy] of sampleCorners) {
      let r = 0, g = 0, b = 0, cnt = 0;
      for (let y = cy; y < cy + cornerSize; y++) {
        for (let x = cx; x < cx + cornerSize; x++) {
          const idx = (y * w + x) * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          cnt++;
        }
      }
      cornerColors.push([r / cnt, g / cnt, b / cnt]);
      bgR += r; bgG += g; bgB += b; bgCount += cnt;
    }
    bgR /= bgCount;
    bgG /= bgCount;
    bgB /= bgCount;

    // 各ピクセルと背景色の色距離を計算（4隅すべてとの最小距離も併用して照明ムラに対応）
    const rowHits = new Uint16Array(h);
    const colHits = new Uint16Array(w);
    const THRESHOLD = 38;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];

        const dAvg = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
        let minCornerDist = dAvg;
        for (let c = 0; c < cornerColors.length; c++) {
          const dc =
            Math.abs(r - cornerColors[c][0]) +
            Math.abs(g - cornerColors[c][1]) +
            Math.abs(b - cornerColors[c][2]);
          if (dc < minCornerDist) minCornerDist = dc;
        }
        if (minCornerDist > THRESHOLD) {
          rowHits[y]++;
          colHits[x]++;
        }
      }
    }

    // ノイズに強い閾値（その行/列の8%以上が前景ピクセル）で上下左右を検出
    const minRowPixels = Math.max(4, Math.floor(w * 0.08));
    const minColPixels = Math.max(4, Math.floor(h * 0.08));

    let top = 0;
    while (top < h && rowHits[top] < minRowPixels) top++;
    let bottom = h - 1;
    while (bottom > top && rowHits[bottom] < minRowPixels) bottom--;

    let left = 0;
    while (left < w && colHits[left] < minColPixels) left++;
    let right = w - 1;
    while (right > left && colHits[right] < minColPixels) right--;

    const detectedW = (right - left + 1) / w;
    const detectedH = (bottom - top + 1) / h;

    // 検出領域が妥当（幅・高さ20%以上、かつ明確に余白カットできている）場合のみ適用
    if (detectedW < 0.2 || detectedH < 0.2 || detectedW * detectedH > 0.94) {
      return { dataUrl, changed: false };
    }

    const box = [
      Math.round((top / h) * 1000),
      Math.round((left / w) * 1000),
      Math.round(((bottom + 1) / h) * 1000),
      Math.round(((right + 1) / w) * 1000)
    ];

    return cropAndOrientImage(dataUrl, { box, rotation: 0 });
  }

  return {
    cropAndOrientImage,
    rotateImage,
    autoDetectAndCropLocal,
    normalizeRotation,
    validateBox
  };
})();
