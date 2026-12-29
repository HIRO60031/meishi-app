/**
 * 動作テスト・体験用のサンプル名刺データ（リアルな名刺画像付き）
 * あ〜わ行振り分け・同一会社グループ・取り込み日時・メモ機能をすぐ確認できます
 */
window.MeishiSample = (function () {
  function generateCardImage(info, accentColor) {
    const canvas = document.createElement('canvas');
    canvas.width = 728;
    canvas.height = 440;
    const ctx = canvas.getContext('2d');

    // 背景
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 左アクセントライン
    ctx.fillStyle = accentColor;
    ctx.fillRect(0, 0, 18, canvas.height);

    // 右上の装飾バー
    ctx.fillStyle = accentColor;
    ctx.globalAlpha = 0.08;
    ctx.beginPath();
    ctx.arc(670, 60, 140, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    // 会社名
    ctx.fillStyle = accentColor;
    ctx.font = 'bold 26px "Yu Gothic UI", "Hiragino Sans", sans-serif';
    ctx.fillText(info.company, 54, 78);

    // 部署・役職
    ctx.fillStyle = '#475569';
    ctx.font = '600 18px "Yu Gothic UI", "Hiragino Sans", sans-serif';
    ctx.fillText(`${info.department} ${info.title}`.trim(), 54, 146);

    // 氏名
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 44px "Yu Gothic UI", "Hiragino Sans", sans-serif';
    ctx.fillText(info.name, 54, 206);

    // ふりがな
    ctx.fillStyle = '#64748B';
    ctx.font = '500 16px "Yu Gothic UI", "Hiragino Sans", sans-serif';
    ctx.fillText(info.nameKana, 54, 234);

    // 区切り線
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(54, 266);
    ctx.lineTo(674, 266);
    ctx.stroke();

    // 連絡先
    ctx.fillStyle = '#334155';
    ctx.font = '500 17px "Yu Gothic UI", "Hiragino Sans", sans-serif';
    ctx.fillText(`〒${info.postalCode} ${info.address}`, 54, 304);
    ctx.fillText(`TEL: ${info.phone}   MOBILE: ${info.mobile}`, 54, 338);
    ctx.fillText(`Email: ${info.email}`, 54, 372);
    if (info.website) {
      ctx.fillStyle = accentColor;
      ctx.fillText(info.website, 54, 404);
    }

    return canvas.toDataURL('image/jpeg', 0.88);
  }

  async function seedSampleCards() {
    const now = Date.now();
    const hour = 3600 * 1000;
    const day = 24 * hour;

    const samples = [
      {
        name: '青山 健太',
        nameKana: 'あおやま けんた',
        company: '株式会社アークスシステムズ',
        companyKana: 'あーくすしすてむず',
        industry: 'IT・ソフトウェア',
        department: 'DX推進本部',
        title: '部長',
        email: 'k.aoyama@arcs-sys.example.jp',
        phone: '03-5555-0101',
        mobile: '090-1111-2222',
        postalCode: '100-0005',
        address: '東京都千代田区丸の内1-8-2 アークスタワー14F',
        website: 'https://arcs-sys.example.jp',
        metAt: '東京ビジネスDX展示会 2026',
        tags: ['展示会', 'DX', '重要'],
        starred: true,
        capturedAt: new Date(now - 2 * hour).toISOString(),
        memos: [
          {
            id: 'm1',
            text: '来月10日にオンラインでシステム連携のヒアリング予定。見積もり概算を持参すること。',
            createdAt: new Date(now - 1 * hour).toISOString()
          }
        ],
        color: '#1D4ED8'
      },
      {
        name: '伊藤 美咲',
        nameKana: 'いとう みさき',
        company: '株式会社アークスシステムズ',
        companyKana: 'あーくすしすてむず',
        industry: 'IT・ソフトウェア',
        department: 'DX推進本部 企画課',
        title: 'リーダー',
        email: 'm.ito@arcs-sys.example.jp',
        phone: '03-5555-0102',
        mobile: '080-2222-3333',
        postalCode: '100-0005',
        address: '東京都千代田区丸の内1-8-2 アークスタワー14F',
        website: 'https://arcs-sys.example.jp',
        metAt: '東京ビジネスDX展示会 2026',
        tags: ['展示会', '担当者'],
        starred: false,
        capturedAt: new Date(now - 3 * hour).toISOString(),
        memos: [
          {
            id: 'm2',
            text: '青山部長と同席。実務の窓口を担当してくださる。',
            createdAt: new Date(now - 2 * hour).toISOString()
          }
        ],
        color: '#1D4ED8'
      },
      {
        name: '加藤 誠',
        nameKana: 'かとう まこと',
        company: 'グローバル電子株式会社',
        companyKana: 'ぐろーばるでんし',
        industry: '電気・設備・エンジニアリング',
        department: '生産技術部',
        title: '課長',
        email: 'makoto.kato@global-elec.example.jp',
        phone: '06-6555-0201',
        mobile: '090-3333-4444',
        postalCode: '530-0001',
        address: '大阪府大阪市北区梅田2-4-9 グローバルビル8F',
        website: 'https://global-elec.example.jp',
        metAt: '工場設備視察',
        tags: ['製造業', '取引先'],
        starred: true,
        capturedAt: new Date(now - 2 * day).toISOString(),
        memos: [
          {
            id: 'm3',
            text: 'PLCラインの刷新案件について相談あり。大阪工場へ訪問調整中。',
            createdAt: new Date(now - 1 * day).toISOString()
          }
        ],
        color: '#0F766E'
      },
      {
        name: '佐藤 陽子',
        nameKana: 'さとう ようこ',
        company: '株式会社ネクストクラウド',
        companyKana: 'ねくすとくらうど',
        industry: 'IT・ソフトウェア',
        department: 'パートナーアライアンス部',
        title: 'マネージャー',
        email: 'y.sato@nextcloud.example.jp',
        phone: '03-6555-0301',
        mobile: '070-4444-5555',
        postalCode: '150-0002',
        address: '東京都渋谷区渋谷2-21-1 ネクストスクエア19F',
        website: 'https://nextcloud.example.jp',
        metAt: '紹介ミーティング',
        tags: ['パートナー', 'クラウド'],
        starred: false,
        capturedAt: new Date(now - 5 * day).toISOString(),
        memos: [],
        color: '#7C3AED'
      },
      {
        name: '高橋 大輔',
        nameKana: 'たかはし だいすけ',
        company: 'ミライ機械工業株式会社',
        companyKana: 'みらいきかいこうぎょう',
        industry: '製造・メーカー',
        department: '第一営業部',
        title: '主任',
        email: 'd.takahashi@mirai-kikai.example.jp',
        phone: '052-555-0401',
        mobile: '090-5555-6666',
        postalCode: '450-0002',
        address: '愛知県名古屋市中村区名駅3-10-5 ミライビル6F',
        website: 'https://mirai-kikai.example.jp',
        metAt: '名古屋メカトロ展示会',
        tags: ['展示会', '製造業'],
        starred: false,
        capturedAt: new Date(now - 14 * day).toISOString(),
        memos: [
          {
            id: 'm4',
            text: '自動化設備の導入を検討中。カタログ送付済み。',
            createdAt: new Date(now - 13 * day).toISOString()
          }
        ],
        color: '#B45309'
      },
      {
        name: '中村 玲奈',
        nameKana: 'なかむら れいな',
        company: '有限会社デザインワークス花音',
        companyKana: 'でざいんわーくすかのん',
        industry: '広告・メディア・デザイン',
        department: 'クリエイティブチーム',
        title: '代表取締役',
        email: 'reina@kanon-design.example.jp',
        phone: '045-555-0501',
        mobile: '080-6666-7777',
        postalCode: '220-0012',
        address: '神奈川県横浜市西区みなとみらい3-6-1',
        website: 'https://kanon-design.example.jp',
        metAt: '異業種交流会',
        tags: ['デザイン', '重要'],
        starred: true,
        capturedAt: new Date(now - 35 * day).toISOString(),
        memos: [],
        color: '#BE123C'
      },
      {
        name: '渡辺 翔太',
        nameKana: 'わたなべ しょうた',
        company: 'Skyline Robotics Inc.',
        companyKana: 'Skyline Robotics',
        industry: '製造・メーカー',
        department: 'Field Engineering',
        title: 'Senior Engineer',
        email: 'shota.w@skylinerobotics.example.com',
        phone: '03-6555-0888',
        mobile: '090-8888-9999',
        postalCode: '106-6108',
        address: '東京都港区六本木6-10-1',
        website: 'https://skylinerobotics.example.com',
        metAt: '技術カンファレンス',
        tags: ['エンジニア', 'ロボット'],
        starred: false,
        capturedAt: new Date(now - 42 * day).toISOString(),
        memos: [
          {
            id: 'm5',
            text: '画像認識APIの連携について情報交換。',
            createdAt: new Date(now - 40 * day).toISOString()
          }
        ],
        color: '#0284C7'
      }
    ];

    for (const s of samples) {
      const img = generateCardImage(s, s.color);
      await window.MeishiDB.saveCard(
        {
          name: s.name,
          nameKana: s.nameKana,
          company: s.company,
          companyKana: s.companyKana,
          industry: s.industry || '',
          department: s.department,
          title: s.title,
          email: s.email,
          phone: s.phone,
          mobile: s.mobile,
          postalCode: s.postalCode,
          address: s.address,
          website: s.website,
          metAt: s.metAt,
          tags: s.tags,
          starred: s.starred,
          capturedAt: s.capturedAt,
          memos: s.memos
        },
        { front: img }
      );
    }

    return samples.length;
  }

  return { seedSampleCards };
})();
