// api/gemini.js — Vercel Serverless Function
// İstemci artık hazır prompt göndermiyor; sadece { type, data } gönderiyor.
// Prompt'lar burada sabit şablonlardan üretiliyor ve model çıktısı oyuna uygun
// formata zorlanıyor. Böylece bu uç nokta genel amaçlı bir "ücretsiz Gemini"
// proxy'si olarak kötüye kullanılamaz.
//
// Ortam değişkenleri (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY          (zorunlu)  Google AI Studio API anahtarı
//   GEMINI_MODEL            (opsiyonel) ana model, varsayılan: gemini-3.5-flash-lite
//   GEMINI_FALLBACK_MODEL   (opsiyonel) yedek model, varsayılan: gemini-3.5-flash
//   ALLOWED_ORIGIN          (opsiyonel) ör. https://aklimdakikim.vercel.app — ayarlanırsa
//                           başka sitelerden gelen tarayıcı istekleri reddedilir.

const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";
const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "";

// ---- Basit hız sınırı (IP başına). Sunucusuz ortamda örnek başına çalışır;
// kalıcı/kesin sınır için Vercel KV / Upstash gibi bir depo kullanılabilir.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > RATE_WINDOW_MS) hits.delete(k);
  }
  return arr.length > RATE_MAX;
}

// ---- Girdi ve çıktı temizleme
const clip = (v, n) => String(v ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const stripMd = (s) =>
  String(s ?? "")
    .replace(/\*+([^*\n]+)\*+/g, "$1")
    .replace(/^[\s"'“”*`]+|[\s"'“”*`]+$/g, "")
    .trim();
const clipList = (arr, maxItems, n) =>
  Array.isArray(arr) ? arr.slice(-maxItems).map((x) => clip(x, n)).filter(Boolean) : [];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

const CATS = { f1: "Formula 1", nba: "NBA", fut: "Futbol", akt: "Aktör/Aktris", sar: "Şarkıcı", kur: "Kurgusal Karakterler", tar: "Tarih & Bilim", yt: "YouTuber & Yayıncı", x: "Karışık" };
const PICK_CAT_DESC = {
  f1: "Formula 1 pilotu (aktif veya eski dönemlerden gerçek bir F1 sürücüsü)",
  nba: "NBA basketbolcusu (aktif veya emekli gerçek bir NBA oyuncusu)",
  fut: "Futbolcu (aktif veya emekli, Türk veya yabancı gerçek bir futbolcu)",
  akt: "Sinema veya dizi oyuncusu / aktör / aktris (Türk veya yabancı gerçek bir oyuncu)",
  sar: "Şarkıcı veya müzisyen (grup adı değil, gerçek bir tekil sanatçı; Türk veya yabancı)",
  kur: "Kurgusal karakter (dizi, film, video oyunu, çizgi roman veya anime dünyasından tekil bir kurgusal karakter; örn. Batman, Walter White, CJ, Luffy gibi)",
  tar: "Tarihi kişilik, lider, bilim insanı, filozof veya büyük sanatçı (gerçek bir tarihi/bilimsel şahsiyet; Türk veya dünya tarihinden)",
  yt: "YouTuber, Twitch/Kick yayıncısı veya internet içerik üreticisi (tekil bir gerçek kişi; Türk veya yabancı)",
  x: "Sporcu, sinema/dizi oyuncusu, şarkıcı, tarihi kişilik/bilim insanı, YouTuber/yayıncı ya da popüler bir kurgusal karakter",
};
const PICK_DIFF_DESC = {
  kolay: "KOLAY — Türkiye'de ve dünyada hemen herkesin adını duyduğu, çok popüler, ikonik bir isim/karakter.",
  orta: "ORTA — İlgili alanı takip edenlerin rahatça tanıyacağı, bilinen popüler bir isim/karakter (ancak alanının en klişe ilk 3-5 isminden biri olmasın).",
  zor: "ZOR — Daha az bilinen, niş, belirli bir dönem veya kitle tarafından tanınan, bulması deneyim gerektiren bir isim/karakter.",
  imkansiz: "İMKÂNSIZ — Nadir bilinen, eski dönemlerden veya kıyıda kalmış ama gerçek/resmi Wikipedia sayfası bulunan, tahmin etmesi çok zor bir isim/karakter.",
};
const PICK_VARIETY = [
  "Farklı ülke, evren ve kültürlerden bir seçim yapabilirsin.",
  "Hem güncel hem eski dönemlerden beklenmedik ama seviyeye uygun bir seçim yap.",
  "Hep aynı birkaç klişeye bağlı kalma; seviyeye uygun özgün bir isim/karakter düşün.",
  "2000'ler öncesi veya 2000'ler sonrası dönemlerden seviyeye uygun farklı bir seçim yap.",
  "İlk akla gelen tek sıradan örneği değil, bu zorluk katmanını iyi temsil eden farklı bir isim/karakter seç.",
];
const OPENERS_X = [
  "gerçek bir kişi mi yoksa kurgusal bir karakter mi olduğu",
  "hangi alandan/meslekten olduğu (spor, müzik, sinema, oyun, anime vb.)",
  "hangi kıtadan veya ülkeden olduğu",
  "yaşadığı dönem veya aktif olduğu yıllar",
  "Türkiye'den mi yoksa yurt dışından mı olduğu",
];
const OPENERS_CAT = [
  "hangi ülkeden veya kıtadan olduğu",
  "halen aktif mi yoksa emekli mi olduğu",
  "kariyerinde büyük bir ödül veya şampiyonluk kazanıp kazanmadığı",
  "hangi dönemde (1990'lar, 2000'ler, 2010'lar, 2020'ler) öne çıktığı",
  "genç bir isim mi yoksa deneyimli/eski bir isim mi olduğu",
];
const OPENERS_KUR = [
  "hangi medyadan çıktığı (film, dizi, video oyunu, anime veya çizgi roman)",
  "doğaüstü ya da süper güçlere sahip olup olmadığı",
  "hikayenin ana kahramanı mı yoksa kötü/yan karakteri mi olduğu",
  "gerçekçi modern bir dünyada mı yoksa fantastik/bilimkurgu evreninde mi yaşadığı",
  "insan mı yoksa insan dışı bir varlık mı olduğu",
];
const OPENERS_TAR = [
  "bilim insanı mı yoksa devlet adamı/komutan/sanatçı mı olduğu",
  "hangi yüzyılda veya çağda yaşadığı",
  "hangi ülkeden veya medeniyetten olduğu",
  "Türk/Osmanlı tarihinden mi yoksa dünya tarihinden mi olduğu",
  "Nobel veya benzeri büyük bir bilimsel/sanatsal mirasa sahip olup olmadığı",
];
const OPENERS_YT = [
  "Türk bir içerik üreticisi mi yoksa yabancı mı olduğu",
  "ağırlıklı olarak canlı yayın (Twitch/Kick) mı yoksa YouTube videoları mı ürettiği",
  "oyun içeriği mi yoksa eğlence/bilim/vlog içeriği mi ürettiği",
  "10 milyondan fazla abonesi veya takipçisi olup olmadığı",
  "2018'den önce mi yoksa sonra mı popüler olduğu",
];

// ---- Prompt şablonları
const BUILDERS = {
  // Bilgisayar, oyuncunun aklındaki kişiyi bulmaya çalışıyor
  turn(d) {
    const cat = Object.prototype.hasOwnProperty.call(CATS, d.cat) ? d.cat : "x";
    const catHint = cat !== "x" ? ` Seçili kategori: ${CATS[cat]}.` : "";
    const log = Array.isArray(d.log)
      ? d.log.slice(-40).map((x) => ({ q: clip(x?.q, 160), a: clip(x?.a, 40) })).filter((x) => x.q)
      : [];
    const prevQ = log.map((x, i) => `${i + 1}. Soru: "${x.q}" -> Cevap: "${x.a}"`).join("\n");
    const excluded = clipList(d.excluded, 20, 80);
    const excl = excluded.length
      ? ` Daha önce yanlış tahmin edilen isimler (bunları tekrar tahmin etme): ${excluded.join(", ")}.`
      : "";
    const mustGuess = !!d.mustGuess;
    if (mustGuess) {
      return {
        temperature: 0.4,
        prompt: `"Aklımdaki Kim?" oyununda soru hakkın doldu.${catHint}${excl}\nÖnceki sorular ve cevaplar:\n${prevQ || "Henüz soru sorulmadı."}\nArtık soru soramazsın. Eldeki cevaplara göre en olası tek kişiyi veya kurgusal karakteri tahmin et.\nYanıtını SADECE şu formatta ver:\nTAHMIN: <Ad>\nBaşka hiçbir açıklama yazma.`,
        post: (txt) => {
          const cleanTxt = txt.replace(/\*+([^*\n]+)\*+/g, "$1");
          const g = cleanTxt.match(/TAHM[Iİiı]N\s*:\s*(.+)/i);
          const name = clip(stripMd(g ? g[1] : cleanTxt.split("\n")[0]), 80);
          // Soru gibi görünen bir şey döndüyse tahmin sayma
          return name && !name.includes("?") && !/^SORU\s*:/i.test(name) ? `TAHMIN: ${name}` : "";
        },
      };
    }
    const forbid = clipList(d.forbid, 40, 160);
    const forbidBlock = forbid.length
      ? `\nYASAKLI / DAHA ÖNCE SORULAN SORULAR (bunları, aynı anlama gelenleri veya benzerlerini KESİNLİKLE tekrar sorma):\n- ${forbid.join("\n- ")}`
      : "";
    const openerPool = cat === "x" ? OPENERS_X : cat === "kur" ? OPENERS_KUR : cat === "tar" ? OPENERS_TAR : cat === "yt" ? OPENERS_YT : OPENERS_CAT;
    const opener = d.first ? ` İlk soru için şu açıdan başla: ${pick(openerPool)}.` : "";
    return {
      temperature: 0.9,
      prompt: `"Aklımdaki Kim?" oyununda oyuncunun aklındaki kişiyi veya kurgusal karakteri bulmaya çalışıyorsun.${catHint}${excl}${opener}\nÖnceki sorular ve cevaplar:\n${prevQ || "Henüz soru sorulmadı."}${forbidBlock}\nKurallar:\n1. Daha önce sorulmuş veya anlamca benzer hiçbir soruyu tekrar sorma.\n2. Önceki cevaplardan zaten kesinleşen bir şeyi (örneğin mesleği, evreni veya ülkesi belli olduysa başka meslek/ülke veya genel üst kategori) tekrar sorma.\n3. Kalan adayları en hızlı şekilde eleyecek tek, kısa ve net bir Evet/Hayır sorusu sor ya da eminsen tahmin et. Emoji kullanma.\nYanıtını SADECE şu formatlardan birinde ver:\nSORU: <kısa evet/hayır sorusu>\nveya\nTAHMIN: <Kişi veya Karakter Adı>\nBaşka hiçbir açıklama yazma.`,
      post: (txt) => {
        const cleanTxt = txt.replace(/\*+([^*\n]+)\*+/g, "$1");
        const g = cleanTxt.match(/TAHM[Iİiı]N\s*:\s*(.+)/i);
        if (g) {
          const name = clip(stripMd(g[1]), 80);
          return name ? `TAHMIN: ${name}` : "";
        }
        const q = cleanTxt.match(/SORU\s*:\s*(.+)/i);
        const question = clip(stripMd(q ? q[1] : cleanTxt.split("\n")[0]), 150);
        return question ? `SORU: ${question}` : "";
      },
    };
  },

  // Bilgisayar birini tuttu; oyuncunun sorusunu doğal ve çok kısa cevapla (isteğe bağlı Rol Yapma)
  answer(d) {
    const secret = clip(d.secret, 80);
    const question = clip(d.question, 120);
    const roleplay = !!d.roleplay;
    if (!secret || !question) return null;
    const prompt = roleplay
      ? `"Aklımdaki Kim?" oyununda gizli kişi veya karakter sensin: "${secret}". Oyuncunun sorusu: "${question}".\nKurallar:\n1. Soruyu birinci tekil şahısla ("ben"), bu kişinin veya karakterin üslubuna ve tarzına bürünerek cevapla.\n2. Soruyu doğru bilgiyle ve doğal biçimde yanıtla (sadece katı Evet/Hayır demek zorunda değilsin; sorunun doğasına uygun kısa bir yanıt ver).\n3. Yanıtın ÇOK KISA olsun: en fazla 1 kısa cümle (5-8 kelime civarı).\n4. Kendi adını, soyadını, baş harflerini, açık edici lakabını veya adını doğrudan belli eden meşhur repliğini KESİNLİKLE yazma.\n5. Emoji kullanma. Sadece yanıt cümlesini yaz.`
      : `"Aklımdaki Kim?" oyununda gizli kişi veya karakter: "${secret}". Oyuncunun sorusu: "${question}".\nOyuncunun yazım hatalarını, kısaltmalarını ve günlük konuşma dilini anlayarak güncel bilgilere göre soruyu yanıtla.\nKurallar:\n1. Yalnızca katı "Evet/Hayır" demek zorunda değilsin; soruya göre doğal ve net cevap ver (ör. "Kısmen, ama artık emekli.", "Hayır, tam tersi.", "Evet, özellikle 2010'larda.", "Evet.", "Hayır.").\n2. Yanıtın HER ZAMAN ÇOK KISA olsun: en fazla 1 kısa cümle (5-8 kelimeyi geçmesin).\n3. Gizli kişinin/karakterin adını, soyadını veya açık edici lakabını KESİNLİKLE söyleme.\n4. Emoji kullanma. Sadece kısa yanıtı yaz.`;
    return {
      temperature: roleplay ? 0.65 : 0.3,
      prompt,
      post: (txt) => {
        const line = stripMd(txt.split("\n").find((l) => l.trim()) || "");
        return clip(line, 120) || "Bilmiyorum.";
      },
    };
  },

  // İpucu (isteğe bağlı Rol Yapma destekli)
  hint(d) {
    const secret = clip(d.secret, 80);
    const roleplay = !!d.roleplay;
    if (!secret) return null;
    const prevHints = clipList(d.prevHints, 5, 200);
    const prev = prevHints.length ? ` Daha önce verdiğin ipuçlarını tekrar etme: ${prevHints.join(" | ")}.` : "";
    const style = roleplay
      ? ` Bu kişi/karakter sensin; birinci tekil şahısla ("ben") ve onun tarzıyla konuşarak`
      : ` Oyuncuya yardımcı olacak`;
    return {
      temperature: 0.8,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi veya karakter: "${secret}". Adını, soyadını veya açık edici lakabını (ve bunların hiçbir parçasını) kesinlikle söylemeden,${style} kısa ve tek cümlelik Türkçe bir ipucu ver.${prev} Emoji kullanma. Sadece ipucu cümlesini yaz.`,
      post: (txt) => clip(stripMd(txt.split("\n").find((l) => l.trim()) || ""), 200),
    };
  },

  // Ülke / Evren ve Dönem Jokeri
  joker(d) {
    const secret = clip(d.secret, 80);
    if (!secret) return null;
    return {
      temperature: 0.25,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi veya karakter: "${secret}".\nOyuncu "Ülke / Dönem Jokeri" kullandı.\nYalnızca şu bilgileri çok kısa ve tek satırda Türkçe yaz:\n- Gerçek kişiyse: ülkesi/kökeni ve öne çıktığı dönem (ör. "Birleşik Krallık · 2000'ler sonu – günümüz" veya "Almanya / ABD · 20. yüzyıl ilk yarısı").\n- Kurgusal karakterse: çıktığı medya türü/ülkesi ve ortaya çıktığı dönem (ör. "ABD çizgi roman / sinema · 1930'lardan beri" veya "Japonya anime / manga · 1990'lar sonu – günümüz").\nKurallar: Gizli kişinin/karakterin adını, soyadını, yapım adını veya açık edici lakabını KESİNLİKLE yazma. Emoji kullanma. En fazla 10-12 kelime, sadece sonucu yaz.`,
      post: (txt) => clip(stripMd(txt.split("\n").find((l) => l.trim()) || ""), 120),
    };
  },

  // Oyuncunun tahmini doğru mu? Yanlışsa Sıcak/Soğuk tek satır yakınlık ipucu döndür
  check(d) {
    const secret = clip(d.secret, 80);
    const guess = clip(d.guess, 60);
    if (!secret || !guess) return null;
    return {
      temperature: 0.2,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi veya karakter: "${secret}". Oyuncunun tahmini: "${guess}".\n1. Oyuncu aynı kişiyi/karakteri tahmin ettiyse (sadece soyadı, çok ayırt edici ilk adı, gerçek/alter-ego adı, bilinen lakabı, kısaltması veya küçük yazım hatası dahil; ör. "Hamilton", "CR7", "Mbape", "The Rock", "Bruce Wayne", "Heisenberg", "CJ", "Luffy") SADECE şunu yaz:\nEVET\n2. Farklı bir kişi/karakter veya alakasız bir şey yazdıysa, Sıcak/Soğuk yakınlık derecesiyle birlikte tek satırda SADECE şu formatta yaz:\nHAYIR | <Çok sıcak / Sıcak / Ilık / Soğuk / Buz gibi>: <en fazla 7-8 kelimelik kısa yakınlık açıklaması>\nÖrnekler:\nHAYIR | Çok sıcak: Aynı ülkeden ve aynı dönemden.\nHAYIR | Ilık: Aynı alanda ama farklı nesilden.\nHAYIR | Buz gibi: Tamamen farklı bir dünyadan.\nKurallar: Gizli kişinin/karakterin adını, soyadını veya lakabını KESİNLİKLE söyleme. Emoji kullanma. Başka hiçbir şey yazma.`,
      post: (txt) => {
        const line = stripMd(txt.split("\n").find((l) => l.trim()) || "");
        const low = line.toLocaleLowerCase("tr").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
        if (/^evet(?:\b|[.!,:;]|$)/.test(low)) return "EVET";
        const bar = line.indexOf("|");
        if (bar >= 0) {
          const clue = clip(stripMd(line.slice(bar + 1)), 110);
          return clue ? `HAYIR | ${clue}` : "HAYIR";
        }
        const stripped = clip(stripMd(line.replace(/^hay[ıi]r\s*[:\-–—]?\s*/i, "")), 110);
        return stripped ? `HAYIR | ${stripped}` : "HAYIR";
      },
    };
  },

  // Bilgisayarın tutacağı gizli ünlüyü veya kurgusal karakteri kategori ve zorluğa göre seç
  pick(d) {
    const cat = Object.prototype.hasOwnProperty.call(PICK_CAT_DESC, d.cat) ? d.cat : "x";
    const diff = Object.prototype.hasOwnProperty.call(PICK_DIFF_DESC, d.difficulty) ? d.difficulty : "orta";
    const exclude = clipList(d.exclude, 25, 80);
    const exclBlock = exclude.length
      ? `\nSON OYUNLARDA SEÇİLEN İSİMLER (bunları KESİNLİKLE tekrar seçme):\n- ${exclude.join("\n- ")}`
      : "";
    const entityRule =
      cat === "kur"
        ? "1. Gerçek bir insan seçme; yalnızca dizi, film, video oyunu, çizgi roman veya animeden tekil bir kurgusal karakter seç."
        : cat === "x"
        ? "1. Müzik grubu veya takım seçme; yalnızca tekil bir gerçek ünlü ya da çok bilinen tekil bir kurgusal karakter seç."
        : "1. Kurgusal karakter, müzik grubu veya takım seçme; yalnızca tek ve gerçek bir kişi seç.";
    return {
      temperature: 1.0,
      prompt: `"Aklımdaki Kim?" oyunu için oyuncunun sorular sorarak bulmaya çalışacağı tek bir isim seç.\nKategori: ${PICK_CAT_DESC[cat]}\nZorluk: ${PICK_DIFF_DESC[diff]}\nÇeşitlilik notu: ${pick(PICK_VARIETY)}${exclBlock}\nKurallar:\n${entityRule}\n2. En yaygın bilinen tam adını (Wikipedia başlığı gibi) yaz.\n3. Emoji kullanma. Yanıtını SADECE şu formatta ver:\nISIM: <Ad>\nBaşka hiçbir açıklama veya parantez içi bilgi yazma.`,
      post: (txt) => {
        const cleanTxt = txt.replace(/\*+([^*\n]+)\*+/g, "$1");
        const m = cleanTxt.match(/[Iİiı]S[Iİiı]M\s*:\s*(.+)/i);
        const rawLine = m ? m[1] : (cleanTxt.split("\n").find((l) => l.trim()) || "");
        const cleaned = clip(
          stripMd(rawLine.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "")).replace(/\s*\([^)]*\)\s*$/g, ""),
          70
        );
        if (!cleaned || cleaned.length < 2 || cleaned.includes("?")) {
          throw makeApiError(502, "GEMINI_INVALID_PICK", "Yapay zeka geçerli bir isim döndürmedi.");
        }
        return cleaned;
      },
    };
  },
};

function sanitizeDetail(s) {
  return String(s || "")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[GIZLI]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function makeApiError(status, code, message, detail = "", noFallback = false) {
  const err = new Error(message);
  err.httpStatus = status;
  err.code = code;
  err.detail = sanitizeDetail(detail);
  err.noFallback = noFallback;
  return err;
}

async function callGeminiModel(model, prompt, temperature, timeoutMs = 15_000) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let r;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature },
      }),
      signal: controller.signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") {
      throw makeApiError(504, "GEMINI_TIMEOUT", `Gemini zaman aşımına uğradı (${model}).`);
    }
    throw makeApiError(502, "GEMINI_NETWORK_ERROR", "Google Gemini sunucusuna bağlanılamadı.", e?.message);
  } finally {
    clearTimeout(timer);
  }

  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const upMsg = data?.error?.message || `HTTP ${r.status}`;
    if (r.status === 401 || r.status === 403) {
      // Kimlik doğrulama hatasında yedek modele geçilmez
      throw makeApiError(502, "GEMINI_AUTH_ERROR", "Gemini API anahtarı geçersiz veya yetkisiz.", upMsg, true);
    }
    if (r.status === 400) {
      throw makeApiError(502, "GEMINI_BAD_REQUEST", `Gemini isteği reddetti (model veya parametre hatası: ${model}).`, upMsg);
    }
    if (r.status === 404) {
      throw makeApiError(502, "GEMINI_MODEL_NOT_FOUND", `Seçilen model bulunamadı (${model}).`, upMsg);
    }
    if (r.status === 429) {
      throw makeApiError(429, "GEMINI_QUOTA_EXCEEDED", "Gemini API kota veya hız sınırı aşıldı. Biraz bekleyip tekrar dene.", upMsg);
    }
    if (r.status >= 500) {
      throw makeApiError(502, "GEMINI_SERVER_ERROR", "Google Gemini sunucusu geçici bir hata verdi. Tekrar dene.", upMsg);
    }
    throw makeApiError(502, `GEMINI_HTTP_${r.status}`, `Gemini beklenmeyen bir hata döndürdü (HTTP ${r.status}).`, upMsg);
  }

  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => !p?.thought).map((p) => p?.text || "").join("").trim();
  if (!text) {
    const reason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason || "BOS_YANIT";
    throw makeApiError(502, "GEMINI_EMPTY_REPLY", `Gemini yanıt üretmedi (sebep: ${reason}).`);
  }
  return text;
}

async function runJobWithFallback(job) {
  try {
    const raw = await callGeminiModel(PRIMARY_MODEL, job.prompt, job.temperature, 14_000);
    return job.post(raw);
  } catch (primaryErr) {
    if (primaryErr?.noFallback || !FALLBACK_MODEL || FALLBACK_MODEL === PRIMARY_MODEL) {
      throw primaryErr;
    }
    console.warn(`Ana model (${PRIMARY_MODEL}) hata verdi [${primaryErr?.code}], yedek modele (${FALLBACK_MODEL}) geçiliyor...`);
    const fallbackRaw = await callGeminiModel(FALLBACK_MODEL, job.prompt, job.temperature, 16_000);
    return job.post(fallbackRaw);
  }
}

function sendErr(res, status, code, error, detail = "") {
  const payload = { error, code };
  if (detail) payload.detail = sanitizeDetail(detail);
  return res.status(status).json(payload);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendErr(res, 405, "METHOD_NOT_ALLOWED", "Yalnızca POST istekleri kabul edilir.");
  }
  if (ALLOWED_ORIGIN) {
    const origin = req.headers.origin || "";
    if (origin && origin !== ALLOWED_ORIGIN) {
      return sendErr(res, 403, "ORIGIN_FORBIDDEN", "Bu alan adından API erişimine izin verilmiyor.");
    }
  }
  if (!API_KEY) {
    return sendErr(res, 500, "NO_API_KEY", "Sunucuda GEMINI_API_KEY ortam değişkeni tanımlı değil.");
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  if (rateLimited(ip)) {
    return sendErr(res, 429, "RATE_LIMIT", "Çok fazla istek gönderildi. Bir dakika bekleyip tekrar dene.");
  }

  let body = req.body;
  if (typeof body === "string") {
    if (body.length > 20_000) {
      return sendErr(res, 413, "PAYLOAD_TOO_LARGE", "Gönderilen istek boyutu çok büyük.");
    }
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== "object") {
    return sendErr(res, 400, "INVALID_JSON", "İstek gövdesi geçerli bir JSON değil.");
  }
  const type = body.type;
  const build = typeof type === "string" && Object.prototype.hasOwnProperty.call(BUILDERS, type) ? BUILDERS[type] : null;
  if (!build) {
    return sendErr(res, 400, "INVALID_TYPE", "Geçersiz istek türü. index.html ile api/gemini.js sürümleri uyumsuz olabilir.");
  }

  const job = build(body.data && typeof body.data === "object" ? body.data : {});
  if (!job) {
    return sendErr(res, 400, "MISSING_DATA", "İstek verisi eksik veya hatalı.");
  }

  try {
    const reply = await runJobWithFallback(job);
    return res.status(200).json({ reply });
  } catch (e) {
    console.error("Gemini hatası:", e?.code || "UNKNOWN", e?.message || e, e?.detail || "");
    return sendErr(
      res,
      e?.httpStatus || 502,
      e?.code || "GEMINI_UPSTREAM_ERROR",
      e?.message || "Yapay zeka şu an yanıt veremedi.",
      e?.detail || ""
    );
  }
}
