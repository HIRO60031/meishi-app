/**
 * 高性能 AI OCR モジュール（Gemini Vision API）
 * 日本語名刺（縦書き・横書き・英語併記・両面）から構造化データと「ふりがな」を高精度抽出します
 */
window.MeishiOCR = (function () {
  function parseDataUrl(dataUrl) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl || '');
    if (!match) return null;
    return { mimeType: match[1], data: match[2] };
  }

  const SYSTEM_PROMPT = [
    'あなたは日本の名刺管理アプリ（EightやMyBridge相当）の高精度OCRエンジンです。',
    '提供された名刺画像（表面、および裏面がある場合は両面）を読み取り、以下のJSONスキーマに厳密に従って情報を抽出してください。',
    '',
    'ルール:',
    '1. 読み取れない項目は空文字 "" を設定し、推測で電話番号やメールアドレスを創作しないこと。',
    '2. nameKana（氏名ふりがな）は必ずひらがなで出力すること。名刺にローマ字表記やルビがあればそれを最優先し、漢字のみの場合も最も一般的な日本語の読みをひらがなで推定すること（例: "やまだ たろう"）。',
    '3. companyKana（会社名ふりがな）は「株式会社」「有限会社」等の法人格を除いた本体部分の読みをひらがなで出力すること（例: "株式会社サンプル商事" -> "さんぷるしょうじ"）。英語社名もカタカナ読みをひらがなにすること（例: "ABC Tech" -> "えーびーしーてっく"）。',
    '4. 電話番号のうち 090 / 080 / 070 等は mobile、固定電話・代表番号は phone、FAX は fax に振り分けること。',
    '5. 郵便番号は "〒" を除いた形式（例: "100-0001"）にすること。',
    '6. 住所は都道府県からビル名・階数まで正確に結合すること。',
    '7. 資格・SNSアカウント・複数拠点・事業内容など名刺に記載された補足情報があれば otherNotes に簡潔にまとめること。',
    '8. 出力は純粋なJSONオブジェクトのみとし、Markdownのコードブロック記号は含めないこと。',
    '',
    '出力JSONキー:',
    '{',
    '  "name": "",',
    '  "nameKana": "",',
    '  "company": "",',
    '  "companyKana": "",',
    '  "department": "",',
    '  "title": "",',
    '  "email": "",',
    '  "phone": "",',
    '  "mobile": "",',
    '  "fax": "",',
    '  "postalCode": "",',
    '  "address": "",',
    '  "website": "",',
    '  "otherNotes": ""',
    '}'
  ].join('\n');

  async function extractCardInfo(frontDataUrl, backDataUrl, settings) {
    const apiKey = (settings && settings.geminiApiKey || '').trim();
    const model = (settings && settings.geminiModel || 'gemini-2.5-flash').trim();

    if (!apiKey) {
      throw new Error('Gemini APIキーが未設定です。「設定」タブからAPIキーを登録してください。');
    }

    const parts = [{ text: SYSTEM_PROMPT }];
    const front = parseDataUrl(frontDataUrl);
    const back = parseDataUrl(backDataUrl);

    if (!front && !back) {
      throw new Error('読み取る名刺画像がありません。');
    }

    if (front) {
      parts.push({ text: '【名刺 表面】' });
      parts.push({ inline_data: { mime_type: front.mimeType, data: front.data } });
    }
    if (back) {
      parts.push({ text: '【名刺 裏面】' });
      parts.push({ inline_data: { mime_type: back.mimeType, data: back.data } });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    });

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error && errJson.error.message) {
          detail = errJson.error.message;
        }
      } catch (_) {}
      throw new Error(`OCR APIエラー: ${detail}`);
    }

    const payload = await res.json();
    const rawText =
      payload &&
      payload.candidates &&
      payload.candidates[0] &&
      payload.candidates[0].content &&
      payload.candidates[0].content.parts &&
      payload.candidates[0].content.parts.map((p) => p.text || '').join('\n');

    if (!rawText) {
      throw new Error('OCRの応答が空でした。もう一度お試しください。');
    }

    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);

    // ひらがな正規化＆安全化
    return {
      name: String(parsed.name || '').trim(),
      nameKana: window.MeishiKana.normalizeToHiragana(parsed.nameKana || ''),
      company: String(parsed.company || '').trim(),
      companyKana: window.MeishiKana.normalizeToHiragana(
        window.MeishiKana.stripCorporateTitle(parsed.companyKana || '')
      ),
      department: String(parsed.department || '').trim(),
      title: String(parsed.title || '').trim(),
      email: String(parsed.email || '').trim(),
      phone: String(parsed.phone || '').trim(),
      mobile: String(parsed.mobile || '').trim(),
      fax: String(parsed.fax || '').trim(),
      postalCode: String(parsed.postalCode || '').replace(/^〒\s*/, '').trim(),
      address: String(parsed.address || '').trim(),
      website: String(parsed.website || '').trim(),
      otherNotes: String(parsed.otherNotes || '').trim()
    };
  }

  async function testConnection(apiKey, model) {
    const key = (apiKey || '').trim();
    if (!key) throw new Error('APIキーを入力してください');
    const targetModel = (model || 'gemini-2.5-flash').trim();
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(key)}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'OK とだけ返答してください' }] }]
      })
    });

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch (_) {}
      throw new Error(msg);
    }
    return true;
  }

  return {
    extractCardInfo,
    testConnection
  };
})();
