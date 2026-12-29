/**
 * 高性能 AI OCR モジュール（Gemini Vision API）
 * - 日本語名刺（縦書き・横書き・英語併記・両面）から構造化データと「ふりがな」を高精度抽出
 * - 404（モデル非対応）/ 429（モデル別クォータ上限）時に利用可能な最新Flashモデルへ自動フォールバック
 * - APIキー自動サニタイズ＆エラー原因の日本語診断
 */
window.MeishiOCR = (function () {
  const FALLBACK_MODEL_PRIORITY = [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.0-flash',
    'gemini-3.0-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.0-flash'
  ];

  function sanitizeApiKey(rawKey) {
    return String(rawKey || '')
      .replace(/[\s\u3000"'`]/g, '')
      .trim();
  }

  function validateApiKeyFormat(key) {
    if (!key) {
      throw new Error('Gemini APIキーを入力してください。');
    }
    if (key.includes('apps.googleusercontent.com')) {
      throw new Error('Google OAuth クライアントIDが入力されています。Google AI Studio で作成した「AIza...」の Gemini API キーを入力してください。');
    }
    if (key.length < 20) {
      throw new Error('APIキーが短すぎます。Google AI Studio から全文をコピーして貼り付けてください。');
    }
  }

  function parseDataUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl || '');
    if (!match) return null;
    return { mimeType: match[1], data: match[2] };
  }

  function diagnoseApiError(status, rawMessage) {
    const msg = String(rawMessage || '');
    const lower = msg.toLowerCase();

    if (status === 0 || lower.includes('failed to fetch') || lower.includes('networkerror')) {
      return `通信エラー（サーバーへ接続できませんでした）。インターネット接続またはブラウザの広告ブロッカー等を確認してください。[詳細: ${msg}]`;
    }
    if (status === 400 && (lower.includes('api key not valid') || lower.includes('api_key_invalid'))) {
      return `APIキーが無効です（HTTP 400）。Google AI Studio でキーを確認・再コピーしてください。[詳細: ${msg}]`;
    }
    if (status === 403 || lower.includes('permission_denied') || lower.includes('referer') || lower.includes('referrer')) {
      return `アクセスが拒否されました（HTTP 403）。APIキーの「ウェブサイト制限（HTTPリファラー）」が設定されている場合は https://hiro60031.github.io/* を許可するか制限を解除してください。[詳細: ${msg}]`;
    }
    if (status === 404 || lower.includes('not found') || lower.includes('is not found')) {
      return `指定モデルが利用できません（HTTP 404）。別のモデルを選択してお試しください。[詳細: ${msg}]`;
    }
    if (status === 429 || lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('rate limit')) {
      return `APIの利用上限（クォータ）に達しています（HTTP 429）。少し待つか「gemini-2.5-flash-lite」をお試しください。[詳細: ${msg}]`;
    }
    return `Gemini APIエラー（HTTP ${status}）: ${msg}`;
  }

  /**
   * 現在のAPIキーで generateContent が使えるモデル名一覧を取得
   */
  async function listAvailableModels(apiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, { method: 'GET' });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch (_) {}
      const err = new Error(diagnoseApiError(res.status, msg));
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const models = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
    // バージョン番号が大きい最新モデルを先頭へ並べる
    models.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return models;
  }

  function extractRecommendedModelFromError(rawMessage) {
    const m = /use\s+models\/([a-zA-Z0-9._-]+)/i.exec(String(rawMessage || ''));
    return m ? m[1] : null;
  }

  function isFallbackableModelError(err) {
    if (!err) return false;
    if (err.status === 404 || err.status === 429) return true;
    const msg = String(err.rawMessage || err.message || '').toLowerCase();
    return (
      msg.includes('no longer available') ||
      msg.includes('deprecated') ||
      msg.includes('not found') ||
      msg.includes('not supported') ||
      msg.includes('please update your code to use models/')
    );
  }

  function buildCandidateModels(preferredModel, availableModels) {
    const ordered = [];
    const add = (m) => {
      if (m && !ordered.includes(m)) ordered.push(m);
    };
    add(preferredModel);

    if (Array.isArray(availableModels) && availableModels.length > 0) {
      FALLBACK_MODEL_PRIORITY.forEach((m) => {
        if (availableModels.includes(m)) add(m);
      });
      // 利用可能な flash 系モデルをさらに追加
      availableModels
        .filter((m) => /gemini.*flash/i.test(m) && !/audio|tts|image|thinking|exp/i.test(m))
        .forEach(add);
    } else {
      FALLBACK_MODEL_PRIORITY.forEach(add);
    }
    return ordered.slice(0, 5);
  }

  async function callGenerateContent(apiKey, model, bodyObj) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj)
      });
    } catch (netErr) {
      const err = new Error(diagnoseApiError(0, netErr && netErr.message ? netErr.message : 'Network error'));
      err.status = 0;
      throw err;
    }

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch (_) {}
      const err = new Error(diagnoseApiError(res.status, msg));
      err.status = res.status;
      err.rawMessage = msg;
      throw err;
    }
    return res.json();
  }

  /**
   * 選択モデルで失敗（提供終了・404・429）した場合に推奨モデルまたは利用可能な最新Flashモデルへ自動フォールバック実行
   */
  async function generateWithFallback(apiKey, preferredModel, bodyObj) {
    let availableModels = [];
    try {
      availableModels = await listAvailableModels(apiKey);
    } catch (listErr) {
      if (listErr.status === 400 || listErr.status === 403 || listErr.status === 0) {
        throw listErr;
      }
    }

    const candidates = buildCandidateModels(preferredModel, availableModels);
    const tried = new Set();
    let lastError = null;

    while (candidates.length > 0 && tried.size < 6) {
      const model = candidates.shift();
      if (!model || tried.has(model)) continue;
      tried.add(model);

      try {
        const payload = await callGenerateContent(apiKey, model, bodyObj);
        return { payload, usedModel: model, switched: model !== preferredModel };
      } catch (err) {
        lastError = err;
        // エラー文に推奨モデル（例: models/gemini-3.5-flash-lite）が含まれていれば最優先で次へ追加
        const suggested = extractRecommendedModelFromError(err.rawMessage || err.message);
        if (suggested && !tried.has(suggested)) {
          candidates.unshift(suggested);
          continue;
        }
        if (isFallbackableModelError(err)) {
          continue;
        }
        throw err;
      }
    }

    throw lastError || new Error('Gemini APIへの接続に失敗しました。');
  }

  const SYSTEM_PROMPT = [
    'あなたは日本の名刺管理アプリ（EightやMyBridge相当）の高精度OCRエンジンです。',
    '提供された名刺画像（表面、および裏面がある場合は両面）を読み取り、以下のJSONスキーマに厳密に従って情報を抽出してください。',
    '',
    'ルール:',
    '1. 読み取れない項目は空文字 "" を設定し、推測で電話番号やメールアドレスを創作しないこと。',
    '2. nameKana（氏名ふりがな）は必ず「姓 名」の順のひらがなで出力すること。漢字氏名のすぐ上・下・横に英語（ローマ字）の読み表記やフリガナが記載されている場合は、必ずそのローマ字表記を最優先の根拠として正しいひらがなに変換すること。',
    '   - 英語表記が「名 姓」の順（例: 漢字「榊原 太郎」の下に「Taro Sakakibara」）であっても、nameKana は必ず漢字氏名と同じ「姓 名」の順（"さかきばら たろう"）に並べ替えて出力すること。',
    '   - ヘボン式ローマ字で長音が省略されている場合は漢字と照合して自然な日本語のひらがなに補完すること（例: 漢字「佐藤 健一」＋「Ken-ichi Sato」-> "さとう けんいち"、漢字「大野 祐介」＋「Yusuke Ohno」-> "おおの ゆうすけ"、漢字「河野」＋「Kono」-> "こうの" / 「Kawano」-> "かわの"、漢字「東海林」＋「Shoji」-> "しょうじ"）。',
    '   - ローマ字やルビが無い場合のみ、漢字から最も一般的な日本語の読みをひらがなで推定すること。ローマ字のまま出力しないこと。',
    '3. companyKana（会社名ふりがな）は「株式会社」「有限会社」「Inc.」「Ltd.」「Co., Ltd.」等の法人格を除いた本体部分を出力すること。日本語（漢字・カタカナ・ひらがな）の部分はひらがなで出力し（例: "株式会社サンプル商事" -> "さんぷるしょうじ"）、英語（アルファベット）で書かれている社名・部分はひらがなに変換せずそのまま英語（アルファベット）で出力すること（例: "ABC Tech Inc." -> "ABC Tech"、"株式会社THK" -> "THK"、"株式会社ABC製作所" -> "ABCせいさくしょ"）。',
    '4. industry（会社系統・業種）は、社名・部署・役職・事業内容・URL・ロゴ等からその会社が何系の会社かを推定して出力すること。原則として次の標準カテゴリから最も近いものを1つ選ぶこと: "製造・メーカー" / "IT・ソフトウェア" / "商社・卸売" / "電気・設備・エンジニアリング" / "建設・不動産" / "物流・運輸" / "金融・保険" / "コンサル・士業" / "広告・メディア・デザイン" / "小売・飲食・サービス" / "医療・福祉・製薬" / "官公庁・団体・教育" / "その他"。全く手がかりがない場合のみ空文字 "" にすること。',
    '5. 電話番号のうち 090 / 080 / 070 等は mobile、固定電話・代表番号は phone、FAX は fax に振り分けること。',
    '6. 郵便番号は "〒" を除いた形式（例: "100-0001"）にすること。',
    '7. 住所は都道府県からビル名・階数まで正確に結合すること。',
    '8. 名刺の自動切り抜き・向き自動補正のため、各画像（表面は frontTransform、裏面がある場合は backTransform）について以下を必ず出力すること:',
    '   - box: 回転前の元画像における名刺カード本体の外接矩形 [ymin, xmin, ymax, xmax]（0〜1000の整数正規化座標。机・背景・手は除外し名刺の縁ぴったりを囲むこと）。',
    '   - rotation: 元画像の名刺の文字を正しく読める正立向きにするための時計回り回転角度（0, 90, 180, 270 のいずれか）。例: 横型名刺が縦長で写り文字が左に90度倒れていれば 90、右に90度倒れていれば 270、逆さまなら 180、すでに正立なら 0。',
    '9. 出力は純粋なJSONオブジェクトのみとし、Markdownのコードブロック記号は含めないこと。',
    '',
    '出力JSONキー:',
    '{',
    '  "name": "",',
    '  "nameKana": "",',
    '  "company": "",',
    '  "companyKana": "",',
    '  "industry": "",',
    '  "department": "",',
    '  "title": "",',
    '  "email": "",',
    '  "phone": "",',
    '  "mobile": "",',
    '  "fax": "",',
    '  "postalCode": "",',
    '  "address": "",',
    '  "website": "",',
    '  "frontTransform": { "box": [0, 0, 1000, 1000], "rotation": 0 },',
    '  "backTransform": null',
    '}'
  ].join('\n');

  function extractJsonObject(rawText) {
    const cleaned = String(rawText || '')
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    try {
      return JSON.parse(cleaned);
    } catch (_) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
      throw new Error('OCR結果のJSON解析に失敗しました。もう一度お試しください。');
    }
  }

  async function extractCardInfo(frontDataUrl, backDataUrl, settings) {
    const apiKey = sanitizeApiKey(settings && settings.geminiApiKey);
    const model = String((settings && settings.geminiModel) || 'gemini-3.5-flash-lite').trim();
    validateApiKeyFormat(apiKey);

    const parts = [{ text: SYSTEM_PROMPT }];
    const front = parseDataUrl(frontDataUrl);
    const back = parseDataUrl(backDataUrl);

    if (!front && !back) {
      throw new Error('読み取る名刺画像がありません。');
    }

    if (front) {
      parts.push({ text: '【名刺 表面】' });
      parts.push({ inlineData: { mimeType: front.mimeType, data: front.data } });
    }
    if (back) {
      parts.push({ text: '【名刺 裏面】' });
      parts.push({ inlineData: { mimeType: back.mimeType, data: back.data } });
    }

    const { payload, usedModel, switched } = await generateWithFallback(apiKey, model, {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    });

    // 自動フォールバックで別モデルが成功したら設定も更新
    if (switched && window.MeishiDB) {
      window.MeishiDB.saveSettings({ geminiModel: usedModel });
    }

    const candidateParts =
      payload &&
      payload.candidates &&
      payload.candidates[0] &&
      payload.candidates[0].content &&
      payload.candidates[0].content.parts;

    const rawText = Array.isArray(candidateParts)
      ? candidateParts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
      : '';

    if (!rawText) {
      throw new Error('OCRの応答が空でした。名刺が明るく写っているか確認してもう一度お試しください。');
    }

    const parsed = extractJsonObject(rawText);

    return {
      name: String(parsed.name || '').trim(),
      nameKana: window.MeishiKana.romajiToHiragana(parsed.nameKana || ''),
      company: String(parsed.company || '').trim(),
      companyKana: window.MeishiKana.normalizeToHiragana(
        window.MeishiKana.stripCorporateTitle(parsed.companyKana || '')
      ),
      industry: String(parsed.industry || '').trim(),
      department: String(parsed.department || '').trim(),
      title: String(parsed.title || '').trim(),
      email: String(parsed.email || '').trim(),
      phone: String(parsed.phone || '').trim(),
      mobile: String(parsed.mobile || '').trim(),
      fax: String(parsed.fax || '').trim(),
      postalCode: String(parsed.postalCode || '').replace(/^〒\s*/, '').trim(),
      address: String(parsed.address || '').trim(),
      website: String(parsed.website || '').trim(),
      frontTransform: parsed.frontTransform && typeof parsed.frontTransform === 'object' ? parsed.frontTransform : null,
      backTransform: parsed.backTransform && typeof parsed.backTransform === 'object' ? parsed.backTransform : null,
      usedModel
    };
  }

  async function testConnection(apiKey, model) {
    const key = sanitizeApiKey(apiKey);
    validateApiKeyFormat(key);
    const targetModel = String(model || 'gemini-3.5-flash-lite').trim();

    const { usedModel, switched } = await generateWithFallback(key, targetModel, {
      contents: [{ role: 'user', parts: [{ text: 'OK' }] }]
    });

    return { ok: true, usedModel, switched, sanitizedKey: key };
  }

  return {
    sanitizeApiKey,
    listAvailableModels,
    extractCardInfo,
    testConnection
  };
})();
