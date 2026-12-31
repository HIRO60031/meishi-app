/**
 * 五十音（あ〜わ行）振り分け・日本語ソート・日時ユーティリティ
 * Eight / MyBridge のように会社名の法人格を除外して正しく「あ〜」行に振り分けます
 */
window.MeishiKana = (function () {
  const KANA_GROUPS = ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ', 'A-Z', '#'];

  const KANA_GROUP_ORDER = {};
  KANA_GROUPS.forEach((g, idx) => {
    KANA_GROUP_ORDER[g] = idx;
  });

  // 会社名の先頭・末尾にある法人格を除外する正規表現
  const CORP_PREFIX_REGEX = /^(株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|公益社団法人|一般財団法人|公益財団法人|社会福祉法人|医療法人社団|医療法人財団|医療法人|学校法人|特定非営利活動法人|NPO法人|独立行政法人|国立大学法人|税理士法人|弁護士法人|司法書士法人|行政書士法人|監査法人|（株）|\(株\)|㈱|（有）|\(有\)|㈲|（同）|\(同\)|かぶしきがいしゃ|かぶしきかいしゃ|ゆうげんがいしゃ|ごうどうがいしゃ)[\s　・]*/i;
  const CORP_SUFFIX_REGEX = /[\s　・]*(株式会社|有限会社|合同会社|合資会社|合名会社|（株）|\(株\)|㈱|（有）|\(有\)|㈲|（同）|\(同\)|かぶしきがいしゃ|かぶしきかいしゃ|ゆうげんがいしゃ|ごうどうがいしゃ|Inc\.?|Ltd\.?|Co\.?,?\s*Ltd\.?|Corp\.?|LLC)$/i;

  /**
   * 全角英数→半角、カタカナ→ひらがな、空白正規化
   */
  function normalizeToHiragana(str) {
    if (!str) return '';
    return String(str)
      .trim()
      .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (s) => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
      .replace(/[\u30A1-\u30F6]/g, (s) => String.fromCharCode(s.charCodeAt(0) - 0x60))
      .replace(/[　\s]+/g, ' ');
  }

  /**
   * 氏名ふりがな用：ローマ字（ヘボン式・訓令式）が混入した場合にひらがなへ自動変換
   * ※会社名ふりがな（英語そのまま保持）には使用しないこと
   */
  function romajiToHiragana(str) {
    if (!str) return '';
    // 先に全角英数→半角、カタカナ→ひらがな
    const base = normalizeToHiragana(str);
    if (!/[a-zA-Z]/.test(base)) return base;

    const TABLE = {
      // 3文字以上
      ltsu: 'っ', xtsu: 'っ',
      kya: 'きゃ', kyu: 'きゅ', kyo: 'きょ',
      sha: 'しゃ', shu: 'しゅ', sho: 'しょ',
      sya: 'しゃ', syu: 'しゅ', syo: 'しょ',
      cha: 'ちゃ', chu: 'ちゅ', cho: 'ちょ',
      tya: 'ちゃ', tyu: 'ちゅ', tyo: 'ちょ',
      cya: 'ちゃ', cyu: 'ちゅ', cyo: 'ちょ',
      nya: 'にゃ', nyu: 'にゅ', nyo: 'にょ',
      hya: 'ひゃ', hyu: 'ひゅ', hyo: 'ひょ',
      mya: 'みゃ', myu: 'みゅ', myo: 'みょ',
      rya: 'りゃ', ryu: 'りゅ', ryo: 'りょ',
      gya: 'ぎゃ', gyu: 'ぎゅ', gyo: 'ぎょ',
      jya: 'じゃ', jyu: 'じゅ', jyo: 'じょ',
      zya: 'じゃ', zyu: 'じゅ', zyo: 'じょ',
      bya: 'びゃ', byu: 'びゅ', byo: 'びょ',
      pya: 'ぴゃ', pyu: 'ぴゅ', pyo: 'ぴょ',
      shi: 'し', chi: 'ち', tsu: 'つ',
      dji: 'ぢ', dzu: 'づ',
      // 2文字
      ja: 'じゃ', ju: 'じゅ', jo: 'じょ',
      ka: 'か', ki: 'き', ku: 'く', ke: 'け', ko: 'こ',
      sa: 'さ', si: 'し', su: 'す', se: 'せ', so: 'そ',
      ta: 'た', ti: 'ち', tu: 'つ', te: 'て', to: 'と',
      na: 'な', ni: 'に', nu: 'ぬ', ne: 'ね', no: 'の',
      ha: 'は', hi: 'ひ', fu: 'ふ', hu: 'ふ', he: 'へ', ho: 'ほ',
      ma: 'ま', mi: 'み', mu: 'む', me: 'め', mo: 'も',
      ya: 'や', yu: 'ゆ', yo: 'よ',
      ra: 'ら', ri: 'り', ru: 'る', re: 'れ', ro: 'ろ',
      wa: 'わ', wi: 'ゐ', we: 'ゑ', wo: 'を',
      ga: 'が', gi: 'ぎ', gu: 'ぐ', ge: 'げ', go: 'ご',
      za: 'ざ', ji: 'じ', zi: 'じ', zu: 'ず', ze: 'ぜ', zo: 'ぞ',
      da: 'だ', di: 'ぢ', du: 'づ', de: 'で', do: 'ど',
      ba: 'ば', bi: 'び', bu: 'ぶ', be: 'べ', bo: 'ぼ',
      pa: 'ぱ', pi: 'ぴ', pu: 'ぷ', pe: 'ぺ', po: 'ぽ',
      fa: 'ふぁ', fi: 'ふぃ', fe: 'ふぇ', fo: 'ふぉ',
      va: 'ゔぁ', vi: 'ゔぃ', vu: 'ゔ', ve: 'ゔぇ', vo: 'ゔぉ',
      nn: 'ん',
      // 1文字
      a: 'あ', i: 'い', u: 'う', e: 'え', o: 'お'
    };

    // 単語単位で変換（ハイフン区切り ken-ichi 等は区切り文字として扱う）
    const s = base.toLowerCase();
    let out = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (!/[a-z'-]/.test(ch)) {
        out += ch;
        i++;
        continue;
      }
      if (ch === '-' || ch === "'") {
        i++;
        continue;
      }
      // 撥音 n' / n-（例: ken-ichi -> けんいち, shin'ichi -> しんいち）
      if (ch === 'n' && (s[i + 1] === "'" || s[i + 1] === '-')) {
        out += 'ん';
        i += 2;
        continue;
      }
      // 長音表記 oh (例: ohno -> おおの, ohta -> おおた)
      if (ch === 'o' && s[i + 1] === 'h' && !/[aiueoy]/.test(s[i + 2] || '')) {
        out += 'おお';
        i += 2;
        continue;
      }
      // 促音 tch (例: hatcho -> はっちょう)
      if (s.slice(i, i + 3) === 'tch') {
        out += 'っ';
        i++;
        continue;
      }
      // 撥音 m + b/p/m (ヘボン式: jumpei -> じゅんぺい, namba -> なんば, homma -> ほんま)
      if (ch === 'm' && /[bpm]/.test(s[i + 1] || '')) {
        out += 'ん';
        i++;
        continue;
      }
      // 促音（同じ子音連続: tt, kk, ss, pp 等。n/a/i/u/e/o除く）
      if (ch === s[i + 1] && /[bcdfghjklmpqrstvwxyz]/.test(ch)) {
        out += 'っ';
        i++;
        continue;
      }
      // 4/3/2/1文字マッチ
      let matched = false;
      for (const len of [4, 3, 2, 1]) {
        const sub = s.slice(i, i + len);
        if (TABLE[sub]) {
          out += TABLE[sub];
          i += len;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      // 単独の n（後ろが母音・yでない場合）は「ん」
      if (ch === 'n' && !/[aiueoy]/.test(s[i + 1] || '')) {
        out += 'ん';
        i++;
        continue;
      }

      // 変換できない記号等はそのまま
      out += ch;
      i++;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  /**
   * 法人格を取り除いた会社名・読みを返す（振り分け・ソート用）
   */
  function stripCorporateTitle(text) {
    if (!text) return '';
    let result = String(text).trim();
    result = result.replace(CORP_PREFIX_REGEX, '');
    result = result.replace(CORP_SUFFIX_REGEX, '');
    return result.trim() || String(text).trim();
  }

  /**
   * 先頭1文字から五十音行（あ〜わ / A-Z / #）を判定
   */
  function getKanaGroup(str) {
    const normalized = normalizeToHiragana(str);
    if (!normalized) return '#';
    const ch = normalized.charAt(0);

    if (/[あ-おぁ-ぉゔ]/.test(ch)) return 'あ';
    if (/[か-ごヵヶ]/.test(ch)) return 'か';
    if (/[さ-ぞ]/.test(ch)) return 'さ';
    if (/[た-どっ]/.test(ch)) return 'た';
    if (/[な-の]/.test(ch)) return 'な';
    if (/[は-ぽ]/.test(ch)) return 'は';
    if (/[ま-も]/.test(ch)) return 'ま';
    if (/[や-よゃ-ょ]/.test(ch)) return 'や';
    if (/[ら-ろ]/.test(ch)) return 'ら';
    if (/[わ-んゎ]/.test(ch)) return 'わ';
    if (/[a-zA-Z]/.test(ch)) return 'A-Z';
    return '#';
  }

  /**
   * 名前ソート用キーと行を取得
   */
  function getNameSortInfo(card) {
    const raw = (card.nameKana && card.nameKana.trim()) ? card.nameKana : (card.name || '');
    const key = normalizeToHiragana(raw).toLowerCase();
    const group = getKanaGroup(key);
    return { key, group };
  }

  /**
   * 会社名ソート用キーと行を取得（法人格を除外してあ〜わ行判定）
   */
  function getCompanySortInfo(card) {
    const rawKana = card.companyKana ? stripCorporateTitle(card.companyKana) : '';
    const rawName = card.company ? stripCorporateTitle(card.company) : '';
    const raw = rawKana || rawName;
    if (!raw) {
      return { key: 'zzzz_未設定', group: '#' };
    }
    const key = normalizeToHiragana(raw).toLowerCase();
    const group = getKanaGroup(key);
    return { key, group };
  }

  /**
   * 名刺を「メイン表示」と「サブ欄（その他）」に分離する
   * ・区分がサブ、または「現担当」がOFFの名刺はメイン設定に関係なくサブ欄へ格納
   */
  function splitMainAndSub(cards) {
    const mainCards = [];
    const subCards = [];
    (cards || []).forEach((c) => {
      if (c && (c.category === 'sub' || c.isCurrentRep === false)) subCards.push(c);
      else mainCards.push(c);
    });
    return { mainCards, subCards };
  }

  /**
   * グループ化せず指定ソート順で配列を並び替える（その他サブ展開時の並び替え用）
   */
  function sortCardsFlat(cards, sortBy, sortDir) {
    const dir = sortDir === 'desc' ? -1 : 1;
    const list = (cards || []).slice();
    if (sortBy === 'industry') {
      const map = new Map();
      list.forEach((card) => {
        const ind = (card.industry || '').trim() || '系統未設定';
        if (!map.has(ind)) map.set(ind, []);
        map.get(ind).push(card);
      });

      const keys = Array.from(map.keys()).sort((a, b) => {
        if (a === '系統未設定') return 1;
        if (b === '系統未設定') return -1;
        return a.localeCompare(b, 'ja') * dir;
      });

      return keys.map((label) => {
        const groupCards = map.get(label).slice().sort((a, b) => {
          const compDiff = getCompanySortInfo(a).key.localeCompare(getCompanySortInfo(b).key, 'ja', { numeric: true });
          if (compDiff !== 0) return compDiff;
          return getNameSortInfo(a).key.localeCompare(getNameSortInfo(b).key, 'ja', { numeric: true });
        });
        return {
          id: `ind-${label}`,
          label,
          cards: groupCards
        };
      });
    }

    if (sortBy === 'capturedAt') {
      list.sort((a, b) => {
        const ta = new Date(a.capturedAt || a.createdAt || 0).getTime();
        const tb = new Date(b.capturedAt || b.createdAt || 0).getTime();
        return (ta - tb) * dir;
      });
      return list;
    }
    list.sort((a, b) => {
      const infoA = sortBy === 'company' ? getCompanySortInfo(a) : getNameSortInfo(a);
      const infoB = sortBy === 'company' ? getCompanySortInfo(b) : getNameSortInfo(b);
      const gDiff = (KANA_GROUP_ORDER[infoA.group] - KANA_GROUP_ORDER[infoB.group]) * dir;
      if (gDiff !== 0) return gDiff;
      const cmp = infoA.key.localeCompare(infoB.key, 'ja', { numeric: true }) * dir;
      if (cmp !== 0) return cmp;
      return getNameSortInfo(a).key.localeCompare(getNameSortInfo(b).key, 'ja', { numeric: true });
    });
    return list;
  }

  /**
   * 名刺リストを並び替え＋グループ化
   * @param {Array} cards
   * @param {'name'|'company'|'capturedAt'} sortBy
   * @param {'asc'|'desc'} sortDir
   * @returns {Array<{id: string, label: string, cards: Array}>}
   */
  function sortAndGroupCards(cards, sortBy, sortDir) {
    const dir = sortDir === 'desc' ? -1 : 1;
    const list = cards.slice();

    if (sortBy === 'industry') {
      const map = new Map();
      list.forEach((card) => {
        const ind = (card.industry || '').trim() || '系統未設定';
        if (!map.has(ind)) map.set(ind, []);
        map.get(ind).push(card);
      });

      const keys = Array.from(map.keys()).sort((a, b) => {
        if (a === '系統未設定') return 1;
        if (b === '系統未設定') return -1;
        return a.localeCompare(b, 'ja') * dir;
      });

      return keys.map((label) => {
        const groupCards = map.get(label).slice().sort((a, b) => {
          const compDiff = getCompanySortInfo(a).key.localeCompare(getCompanySortInfo(b).key, 'ja', { numeric: true });
          if (compDiff !== 0) return compDiff;
          return getNameSortInfo(a).key.localeCompare(getNameSortInfo(b).key, 'ja', { numeric: true });
        });
        return {
          id: `ind-${label}`,
          label,
          cards: groupCards
        };
      });
    }

    if (sortBy === 'capturedAt') {
      list.sort((a, b) => {
        const ta = new Date(a.capturedAt || a.createdAt || 0).getTime();
        const tb = new Date(b.capturedAt || b.createdAt || 0).getTime();
        return (ta - tb) * dir;
      });

      const map = new Map();
      list.forEach((card) => {
        const d = new Date(card.capturedAt || card.createdAt || Date.now());
        const ym = isNaN(d.getTime())
          ? '日時不明'
          : `${d.getFullYear()}年${d.getMonth() + 1}月`;
        if (!map.has(ym)) map.set(ym, []);
        map.get(ym).push(card);
      });

      return Array.from(map.entries()).map(([label, groupCards]) => ({
        id: `month-${label}`,
        label,
        cards: groupCards
      }));
    }

    // 名前順 or 会社名順（あ〜）
    list.sort((a, b) => {
      const infoA = sortBy === 'company' ? getCompanySortInfo(a) : getNameSortInfo(a);
      const infoB = sortBy === 'company' ? getCompanySortInfo(b) : getNameSortInfo(b);

      const gDiff = (KANA_GROUP_ORDER[infoA.group] - KANA_GROUP_ORDER[infoB.group]) * dir;
      if (gDiff !== 0) return gDiff;

      const cmp = infoA.key.localeCompare(infoB.key, 'ja', { numeric: true }) * dir;
      if (cmp !== 0) return cmp;

      // 同一会社なら名前順で並べる
      const nameA = getNameSortInfo(a).key;
      const nameB = getNameSortInfo(b).key;
      return nameA.localeCompare(nameB, 'ja', { numeric: true });
    });

    const groupMap = new Map();
    list.forEach((card) => {
      const info = sortBy === 'company' ? getCompanySortInfo(card) : getNameSortInfo(card);
      const g = info.group;
      if (!groupMap.has(g)) groupMap.set(g, []);
      groupMap.get(g).push(card);
    });

    const orderedKeys = KANA_GROUPS.filter((g) => groupMap.has(g));
    if (sortDir === 'desc') orderedKeys.reverse();

    return orderedKeys.map((g) => ({
      id: `kana-${g}`,
      label: g === 'A-Z' ? 'A - Z' : g === '#' ? 'その他' : `${g}行`,
      indexKey: g,
      cards: groupMap.get(g)
    }));
  }

  /**
   * 会社単位でグループ化し、あ〜わ行に振り分け（昇順・降順対応）
   */
  function groupByCompany(cards, sortDir = 'asc') {
    const dir = sortDir === 'desc' ? -1 : 1;
    const companyMap = new Map();

    cards.forEach((card) => {
      const companyName = (card.company || '').trim() || '会社未設定';
      const key = companyName.toLowerCase();
      if (!companyMap.has(key)) {
        const sortInfo = getCompanySortInfo(card);
        companyMap.set(key, {
          name: companyName,
          kana: card.companyKana || '',
          industry: card.industry || '',
          sortKey: sortInfo.key,
          group: companyName === '会社未設定' ? '#' : sortInfo.group,
          cards: []
        });
      }
      const entry = companyMap.get(key);
      if (!entry.kana && card.companyKana) entry.kana = card.companyKana;
      if (!entry.industry && card.industry) entry.industry = card.industry;
      entry.cards.push(card);
    });

    const companies = Array.from(companyMap.values());
    companies.forEach((c) => {
      c.cards.sort((a, b) => getNameSortInfo(a).key.localeCompare(getNameSortInfo(b).key, 'ja'));
    });

    companies.sort((a, b) => {
      const gDiff = (KANA_GROUP_ORDER[a.group] - KANA_GROUP_ORDER[b.group]) * dir;
      if (gDiff !== 0) return gDiff;
      return a.sortKey.localeCompare(b.sortKey, 'ja', { numeric: true }) * dir;
    });

    const sectionMap = new Map();
    companies.forEach((comp) => {
      if (!sectionMap.has(comp.group)) sectionMap.set(comp.group, []);
      sectionMap.get(comp.group).push(comp);
    });

    const orderedKeys = KANA_GROUPS.filter((g) => sectionMap.has(g));
    if (sortDir === 'desc') orderedKeys.reverse();

    return orderedKeys.map((g) => ({
      id: `comp-kana-${g}`,
      label: g === 'A-Z' ? 'A - Z' : g === '#' ? 'その他' : `${g}行`,
      indexKey: g,
      companies: sectionMap.get(g)
    }));
  }

  /**
   * 日時表示フォーマット（YYYY/MM/DD HH:mm）
   */
  function formatDateTime(isoStr) {
    if (!isoStr) return '未記録';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '未記録';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * <input type="datetime-local"> 用のローカル文字列に変換
   */
  function toDateTimeLocalValue(isoStr) {
    const d = isoStr ? new Date(isoStr) : new Date();
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * 重複判定用の正規化キーを生成（会社名＋氏名）
   * 空白（半角/全角）・法人格（株式会社/(株)/Inc.等）・全角半角・英字大小の揺れを吸収
   */
  function normalizeForDup(text) {
    if (!text) return '';
    return String(text)
      .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (s) => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
      .replace(/[\s　・･]+/g, '')
      .toLowerCase()
      .trim();
  }

  function getDuplicateKey(card) {
    if (!card) return '';
    const normName = normalizeForDup(card.name);
    const normCompany = normalizeForDup(stripCorporateTitle(card.company));
    if (!normName || !normCompany) return '';
    return `${normCompany}||${normName}`;
  }

  /**
   * 会社名＋氏名が一致する重複グループをすべて抽出（各組内は取込日時が新しい順）
   */
  function findDuplicateGroups(cards) {
    const map = new Map();
    (cards || []).forEach((c) => {
      if (!c || c.deletedAt) return;
      const key = getDuplicateKey(c);
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(c);
    });

    const groups = [];
    map.forEach((list, key) => {
      if (list.length >= 2) {
        const sorted = list.slice().sort((a, b) => {
          const ta = new Date(a.capturedAt || a.updatedAt || 0).getTime();
          const tb = new Date(b.capturedAt || b.updatedAt || 0).getTime();
          return tb - ta;
        });
        groups.push({
          key,
          company: sorted[0].company,
          name: sorted[0].name,
          cards: sorted
        });
      }
    });

    groups.sort((a, b) => {
      const ca = getCompanySortInfo(a.cards[0]).key;
      const cb = getCompanySortInfo(b.cards[0]).key;
      return ca.localeCompare(cb, 'ja', { numeric: true });
    });
    return groups;
  }

  /**
   * 指定した会社名・氏名に一致する既存名刺を検索（編集中の自分自身は除外可能）
   */
  function findDuplicatesForCandidate(cards, company, name, excludeId = null) {
    const targetKey = getDuplicateKey({ company, name });
    if (!targetKey) return [];
    return (cards || []).filter((c) => {
      if (!c || c.deletedAt) return false;
      if (excludeId && c.id === excludeId) return false;
      return getDuplicateKey(c) === targetKey;
    });
  }

  /**
   * 文字列から安定したビジネス向けカラーを返す
   */
  function pickAvatarColor(seed) {
    const palette = [
      '#1D4ED8', '#0284C7', '#0F766E', '#4F46E5',
      '#7C3AED', '#B45309', '#BE123C', '#334155'
    ];
    const s = String(seed || 'M');
    let hash = 0;
    for (let i = 0; i < s.length; i++) {
      hash = (hash * 31 + s.charCodeAt(i)) % 997;
    }
    return palette[hash % palette.length];
  }

  return {
    KANA_GROUPS,
    normalizeToHiragana,
    romajiToHiragana,
    stripCorporateTitle,
    getKanaGroup,
    getNameSortInfo,
    getCompanySortInfo,
    splitMainAndSub,
    sortCardsFlat,
    sortAndGroupCards,
    groupByCompany,
    getDuplicateKey,
    findDuplicateGroups,
    findDuplicatesForCandidate,
    formatDateTime,
    toDateTimeLocalValue,
    pickAvatarColor
  };
})();
