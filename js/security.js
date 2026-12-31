/**
 * セキュリティ・プライバシー保護モジュール
 * 1. アプリロック（4〜8桁パスコード / PBKDF2-SHA256ハッシュ保存）
 * 2. スマホ生体認証ロック解除（Face ID / Touch ID / 指紋認証 via WebAuthn）
 * 3. のぞき見防止プライバシーシールド & 自動ロック（バックグラウンド切替・無操作タイマー）
 * 4. Google Drive 保存データのエンドツーエンド暗号化（AES-256-GCM）
 */
window.MeishiSecurity = (function () {
  const SEC_KEY = 'meishihub_security_v1';
  const MAX_FAILS = 5;
  const COOLDOWN_MS = 30000;

  let isLocked = false;
  let pinBuffer = '';
  let hiddenAt = null;
  let idleTimer = null;
  let failCount = 0;
  let cooldownUntil = 0;
  let modalMode = 'unlock'; // 'unlock' | 'setup-1' | 'setup-2' | 'verify-disable' | 'verify-change'
  let tempFirstPin = '';
  let onModalSuccess = null;
  let suspendAutoLockUntil = 0;

  function suspendAutoLock(durationMs = 180000) {
    suspendAutoLockUntil = Date.now() + Math.max(5000, Number(durationMs) || 180000);
  }

  function resumeAutoLock() {
    suspendAutoLockUntil = 0;
    const shield = els().shield;
    if (shield && !isLocked) shield.classList.add('hidden');
    resetIdleTimer();
  }

  function isAutoLockSuspended() {
    return Date.now() < suspendAutoLockUntil;
  }

  // ========== 設定読み書き ==========
  function getConfig() {
    const defaults = {
      lockEnabled: false,
      pinHash: '',
      pinSalt: '',
      pinLength: 4,
      biometricEnabled: false,
      biometricCredId: '',
      autoLockMode: 'immediate', // 'immediate' | '60' | '300' | '900' | 'manual'
      privacyShield: true,
      driveEncryptEnabled: false,
      driveEncryptPassphrase: ''
    };
    try {
      const raw = localStorage.getItem(SEC_KEY);
      return raw ? Object.assign(defaults, JSON.parse(raw)) : defaults;
    } catch (_) {
      return defaults;
    }
  }

  function saveConfig(partial) {
    const merged = Object.assign(getConfig(), partial);
    localStorage.setItem(SEC_KEY, JSON.stringify(merged));
    return merged;
  }

  // ========== 暗号ユーティリティ（Web Crypto API + フォールバック） ==========
  function hasWebCrypto() {
    return Boolean(window.crypto && window.crypto.subtle);
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function randomBytes(len) {
    const arr = new Uint8Array(len);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < len; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return arr;
  }

  // 非HTTPS環境向けフォールバックハッシュ（file:// 確認用）
  function fallbackHash(text, salt) {
    let h1 = 0xdeadbeef ^ salt.length;
    let h2 = 0x41c6ce57 ^ text.length;
    const input = `${salt}:${text}:MeishiHubPin`;
    for (let round = 0; round < 5000; round++) {
      for (let i = 0; i < input.length; i++) {
        const ch = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    }
    return 'fb_' + (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  }

  async function hashPin(pin, saltBase64) {
    if (!hasWebCrypto()) {
      return fallbackHash(pin, saltBase64);
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: base64ToBytes(saltBase64),
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );
    return 'pbkdf2_' + bytesToBase64(new Uint8Array(bits));
  }

  async function verifyPin(pin) {
    const cfg = getConfig();
    if (!cfg.pinHash || !cfg.pinSalt) return false;
    // ハッシュ方式に合わせて検証
    if (cfg.pinHash.startsWith('fb_')) {
      return fallbackHash(pin, cfg.pinSalt) === cfg.pinHash;
    }
    const computed = await hashPin(pin, cfg.pinSalt);
    return computed === cfg.pinHash;
  }

  // ========== AES-256-GCM 暗号化 / 復号（Google Drive 同期用） ==========
  async function deriveAesKey(passphrase, saltBytes) {
    if (!hasWebCrypto()) {
      throw new Error('このブラウザ環境ではAES-256暗号化が利用できません（HTTPSまたはlocalhostでアクセスしてください）。');
    }
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: 100000,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptText(plainText, passphrase) {
    if (!passphrase) throw new Error('暗号化パスフレーズが設定されていません');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveAesKey(passphrase, salt);
    const encoded = new TextEncoder().encode(plainText);
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    return {
      meishiEncrypted: true,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: 100000,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      data: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  async function decryptText(envelope, passphrase) {
    if (!envelope || !envelope.meishiEncrypted) {
      return null;
    }
    if (!passphrase) {
      throw new Error('Google Driveのデータは暗号化されています。「設定」で同じ暗号化パスフレーズを入力してください。');
    }
    try {
      const salt = base64ToBytes(envelope.salt);
      const iv = base64ToBytes(envelope.iv);
      const cipher = base64ToBytes(envelope.data);
      const key = await deriveAesKey(passphrase, salt);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
      return new TextDecoder().decode(plainBuf);
    } catch (_) {
      throw new Error('Google Driveの復号に失敗しました。暗号化パスフレーズが一致しているか確認してください。');
    }
  }

  // ========== 生体認証（WebAuthn: Face ID / Touch ID / 指紋認証） ==========
  async function isBiometricSupported() {
    if (!window.PublicKeyCredential || !navigator.credentials) return false;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      return false;
    }
    try {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch (_) {
      return false;
    }
  }

  async function registerBiometric() {
    const supported = await isBiometricSupported();
    if (!supported) {
      throw new Error('この端末またはアクセス方法（HTTPS必須）では生体認証を利用できません。');
    }
    const challenge = randomBytes(32);
    const userId = randomBytes(16);
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge,
        rp: { name: 'MeishiHub', id: location.hostname },
        user: {
          id: userId,
          name: 'meishihub-owner',
          displayName: 'MeishiHub オーナー'
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 }
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required'
        },
        timeout: 60000
      }
    });
    const credId = bytesToBase64(new Uint8Array(cred.rawId));
    saveConfig({ biometricEnabled: true, biometricCredId: credId });
    return true;
  }

  async function authenticateBiometric() {
    const cfg = getConfig();
    if (!cfg.biometricEnabled || !cfg.biometricCredId) return false;
    const challenge = randomBytes(32);
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: location.hostname,
        allowCredentials: [
          {
            type: 'public-key',
            id: base64ToBytes(cfg.biometricCredId)
          }
        ],
        userVerification: 'required',
        timeout: 60000
      }
    });
    return Boolean(assertion);
  }

  // ========== ロック画面 UI コントロール ==========
  function els() {
    return {
      app: document.getElementById('app'),
      lockModal: document.getElementById('lock-screen'),
      shield: document.getElementById('privacy-shield'),
      title: document.getElementById('lock-title'),
      subtitle: document.getElementById('lock-subtitle'),
      dots: document.getElementById('pin-dots'),
      error: document.getElementById('lock-error'),
      btnBio: document.getElementById('btn-lock-biometric'),
      btnCancel: document.getElementById('btn-lock-cancel'),
      btnSubmit: document.getElementById('btn-pin-submit'),
      btnHeaderLock: document.getElementById('btn-lock-now')
    };
  }

  function renderPinDots() {
    const e = els();
    const cfg = getConfig();
    const targetLen = modalMode === 'unlock' || modalMode === 'verify-disable' || modalMode === 'verify-change'
      ? Math.max(4, cfg.pinLength || 4)
      : Math.max(4, pinBuffer.length);
    const maxSlots = Math.min(8, Math.max(targetLen, pinBuffer.length));
    let html = '';
    for (let i = 0; i < maxSlots; i++) {
      html += `<span class="pin-dot ${i < pinBuffer.length ? 'filled' : ''}"></span>`;
    }
    e.dots.innerHTML = html;
    e.btnSubmit.classList.toggle('hidden', pinBuffer.length < 4);
  }

  function setError(msg) {
    const e = els();
    e.error.textContent = msg || '';
    if (msg) {
      e.dots.classList.remove('shake');
      void e.dots.offsetWidth;
      e.dots.classList.add('shake');
    }
  }

  function openLockOverlay(mode, callback = null) {
    modalMode = mode;
    pinBuffer = '';
    tempFirstPin = mode === 'setup-2' ? tempFirstPin : '';
    onModalSuccess = callback;

    const e = els();
    const cfg = getConfig();

    const titles = {
      unlock: 'MeishiHub はロックされています',
      'setup-1': '新しいパスコードを設定',
      'setup-2': '確認のためもう一度入力',
      'verify-disable': '現在のパスコードを入力',
      'verify-change': '現在のパスコードを入力'
    };
    const subs = {
      unlock: 'パスコードまたは生体認証でロックを解除してください',
      'setup-1': '4〜8桁の数字を入力して「決定」を押してください',
      'setup-2': '先ほどと同じパスコードを入力してください',
      'verify-disable': 'パスコードロックを解除するため本人確認を行います',
      'verify-change': 'パスコードを変更するため現在のコードを入力してください'
    };

    e.title.textContent = titles[mode] || titles.unlock;
    e.subtitle.textContent = subs[mode] || '';
    setError('');

    const isUnlock = mode === 'unlock';
    e.btnCancel.classList.toggle('pin-key-invisible', isUnlock);
    e.btnBio.classList.toggle('hidden', !(isUnlock && cfg.biometricEnabled && cfg.biometricCredId));

    if (isUnlock) {
      isLocked = true;
      e.app.classList.add('app-locked-hidden');
      e.app.setAttribute('aria-hidden', 'true');
    }

    e.lockModal.classList.remove('hidden');
    e.shield.classList.add('hidden');
    renderPinDots();
  }

  function unlockApp() {
    const e = els();
    isLocked = false;
    pinBuffer = '';
    failCount = 0;
    cooldownUntil = 0;
    e.lockModal.classList.add('hidden');
    e.shield.classList.add('hidden');
    e.app.classList.remove('app-locked-hidden');
    e.app.removeAttribute('aria-hidden');
    resetIdleTimer();
  }

  function closeModalOnly() {
    pinBuffer = '';
    els().lockModal.classList.add('hidden');
  }

  function lockNow() {
    const cfg = getConfig();
    if (!cfg.lockEnabled) return;
    openLockOverlay('unlock');
  }

  async function handlePinSubmit() {
    if (pinBuffer.length < 4) {
      setError('4桁以上の数字を入力してください');
      return;
    }

    if (modalMode === 'unlock' && Date.now() < cooldownUntil) {
      const sec = Math.ceil((cooldownUntil - Date.now()) / 1000);
      setError(`複数回間違えたため、あと${sec}秒お待ちください`);
      pinBuffer = '';
      renderPinDots();
      return;
    }

    if (modalMode === 'unlock') {
      const ok = await verifyPin(pinBuffer);
      if (ok) {
        unlockApp();
      } else {
        failCount++;
        pinBuffer = '';
        if (failCount >= MAX_FAILS) {
          cooldownUntil = Date.now() + COOLDOWN_MS;
          failCount = 0;
          setError('パスコードを5回間違えました。30秒後に再試行してください。');
        } else {
          setError(`パスコードが正しくありません（残り${MAX_FAILS - failCount}回）`);
        }
        renderPinDots();
      }
      return;
    }

    if (modalMode === 'setup-1') {
      tempFirstPin = pinBuffer;
      openLockOverlay('setup-2', onModalSuccess);
      return;
    }

    if (modalMode === 'setup-2') {
      if (pinBuffer !== tempFirstPin) {
        setError('パスコードが一致しません。最初からやり直してください。');
        tempFirstPin = '';
        pinBuffer = '';
        modalMode = 'setup-1';
        els().title.textContent = '新しいパスコードを設定';
        els().subtitle.textContent = '4〜8桁の数字を入力して「決定」を押してください';
        renderPinDots();
        return;
      }
      const salt = bytesToBase64(randomBytes(16));
      const hashed = await hashPin(pinBuffer, salt);
      saveConfig({
        lockEnabled: true,
        pinHash: hashed,
        pinSalt: salt,
        pinLength: pinBuffer.length
      });
      const cb = onModalSuccess;
      closeModalOnly();
      updateHeaderLockButton();
      resetIdleTimer();
      window.MeishiAppToast && window.MeishiAppToast('アプリロックを設定しました', 'success');
      if (cb) cb();
      return;
    }

    if (modalMode === 'verify-disable' || modalMode === 'verify-change') {
      const ok = await verifyPin(pinBuffer);
      if (!ok) {
        pinBuffer = '';
        setError('現在のパスコードが正しくありません');
        renderPinDots();
        return;
      }
      const cb = onModalSuccess;
      if (modalMode === 'verify-disable') {
        saveConfig({
          lockEnabled: false,
          pinHash: '',
          pinSalt: '',
          biometricEnabled: false,
          biometricCredId: ''
        });
        closeModalOnly();
        updateHeaderLockButton();
        window.MeishiAppToast && window.MeishiAppToast('アプリロックを解除しました');
        if (cb) cb();
      } else {
        openLockOverlay('setup-1', cb);
      }
    }
  }

  function handleDigit(digit) {
    if (pinBuffer.length >= 8) return;
    pinBuffer += digit;
    setError('');
    renderPinDots();

    // 解除モードで登録済み桁数に到達したら自動検証
    const cfg = getConfig();
    if (
      (modalMode === 'unlock' || modalMode === 'verify-disable' || modalMode === 'verify-change') &&
      cfg.pinLength &&
      pinBuffer.length === cfg.pinLength
    ) {
      setTimeout(handlePinSubmit, 90);
    }
  }

  function handleBackspace() {
    if (!pinBuffer.length) return;
    pinBuffer = pinBuffer.slice(0, -1);
    renderPinDots();
  }

  async function tryBiometricUnlock() {
    try {
      const ok = await authenticateBiometric();
      if (ok) {
        unlockApp();
      }
    } catch (err) {
      setError('生体認証をキャンセルしたか失敗しました。パスコードを入力してください。');
    }
  }

  // ========== 自動ロック & のぞき見防止シールド ==========
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    const cfg = getConfig();
    if (!cfg.lockEnabled || isLocked) return;
    const sec = Number(cfg.autoLockMode);
    if (!sec || isNaN(sec)) return;
    idleTimer = setTimeout(() => {
      lockNow();
    }, sec * 1000);
  }

  function bindAutoLockListeners() {
    const shield = els().shield;

    document.addEventListener('visibilitychange', () => {
      const cfg = getConfig();
      if (!cfg.lockEnabled) {
        shield.classList.add('hidden');
        return;
      }
      if (isAutoLockSuspended()) {
        shield.classList.add('hidden');
        return;
      }
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        if (cfg.privacyShield && !isLocked) {
          shield.classList.remove('hidden');
        }
      } else {
        // 画面復帰時
        if (isLocked) {
          shield.classList.add('hidden');
          return;
        }
        const elapsedSec = hiddenAt ? (Date.now() - hiddenAt) / 1000 : 0;
        hiddenAt = null;
        if (cfg.autoLockMode === 'immediate') {
          lockNow();
        } else {
          const threshold = Number(cfg.autoLockMode);
          if (threshold && elapsedSec >= threshold) {
            lockNow();
          } else {
            shield.classList.add('hidden');
            resetIdleTimer();
          }
        }
      }
    });

    window.addEventListener('blur', () => {
      if (isAutoLockSuspended()) return;
      const cfg = getConfig();
      if (cfg.lockEnabled && cfg.privacyShield && !isLocked) {
        shield.classList.remove('hidden');
      }
    });

    window.addEventListener('focus', () => {
      if (!isLocked) {
        shield.classList.add('hidden');
      }
    });

    ['pointerdown', 'keydown', 'touchstart'].forEach((evt) => {
      document.addEventListener(evt, resetIdleTimer, { passive: true });
    });
  }

  function updateHeaderLockButton() {
    const btn = els().btnHeaderLock;
    if (!btn) return;
    btn.classList.toggle('hidden', !getConfig().lockEnabled);
  }

  function init() {
    const e = els();

    document.querySelectorAll('.pin-key[data-digit]').forEach((btn) => {
      btn.addEventListener('click', () => handleDigit(btn.dataset.digit));
    });
    document.getElementById('btn-pin-back').addEventListener('click', handleBackspace);
    e.btnSubmit.addEventListener('click', handlePinSubmit);
    e.btnCancel.addEventListener('click', closeModalOnly);
    e.btnBio.addEventListener('click', tryBiometricUnlock);

    if (e.btnHeaderLock) {
      e.btnHeaderLock.addEventListener('click', () => {
        lockNow();
        window.MeishiAppToast && window.MeishiAppToast('画面をロックしました');
      });
    }

    // PCキーボードでの数字入力にも対応
    document.addEventListener('keydown', (ev) => {
      if (e.lockModal.classList.contains('hidden')) return;
      if (/^[0-9]$/.test(ev.key)) {
        ev.preventDefault();
        handleDigit(ev.key);
      } else if (ev.key === 'Backspace') {
        ev.preventDefault();
        handleBackspace();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        handlePinSubmit();
      }
    });

    bindAutoLockListeners();
    updateHeaderLockButton();

    // ロック有効なら起動直後に即ロック
    const cfg = getConfig();
    if (cfg.lockEnabled) {
      openLockOverlay('unlock');
    }
  }

  // ========== 外部API（設定画面から呼び出し） ==========
  function startSetupPin(onDone) {
    openLockOverlay('setup-1', onDone);
  }

  function startChangePin(onDone) {
    openLockOverlay('verify-change', onDone);
  }

  function startDisablePin(onDone) {
    openLockOverlay('verify-disable', onDone);
  }

  return {
    init,
    getConfig,
    saveConfig,
    lockNow,
    suspendAutoLock,
    resumeAutoLock,
    isAutoLockSuspended,
    updateHeaderLockButton,
    startSetupPin,
    startChangePin,
    startDisablePin,
    isBiometricSupported,
    registerBiometric,
    hasWebCrypto,
    encryptText,
    decryptText
  };
})();
