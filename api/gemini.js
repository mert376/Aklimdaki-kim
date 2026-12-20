// api/gemini.js — Vercel Serverless Function
// İstemci artık hazır prompt göndermiyor; sadece { type, data } gönderiyor.
// Prompt'lar burada sabit şablonlardan üretiliyor ve model çıktısı oyuna uygun
// formata zorlanıyor. Böylece bu uç nokta genel amaçlı bir "ücretsiz Gemini"
// proxy'si olarak kötüye kullanılamaz.
//
// Ortam değişkenleri (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY          (zorunlu)  Google AI Studio API anahtarı
//   GEMINI_MODEL            (opsiyonel) ana model, varsayılan: gemini-3.5-flash
//   GEMINI_FALLBACK_MODEL   (opsiyonel) yedek model, varsayılan: gemini-3.5-flash-lite
//   ALLOWED_ORIGIN          (opsiyonel) ör. https://aklimdakikim.vercel.app — ayarlanırsa
//                           başka sitelerden gelen tarayıcı istekleri reddedilir.

const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite";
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

// ---- Girdi temizleme
const clip = (v, n) => String(v ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const clipList = (arr, maxItems, n) =>
  Array.isArray(arr) ? arr.slice(-maxItems).map((x) => clip(x, n)).filter(Boolean) : [];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

const CATS = { f1: "🏎️ Formula 1", nba: "🏀 NBA", fut: "⚽ Futbol", akt: "🎬 Aktör/Aktris", sar: "🎤 Şarkıcı", x: "🎲 Karışık" };
const PICK_CAT_DESC = {
  f1: "Formula 1 pilotu (aktif veya eski dönemlerden gerçek bir F1 sürücüsü)",
  nba: "NBA basketbolcusu (aktif veya emekli gerçek bir NBA oyuncusu)",
  fut: "Futbolcu (aktif veya emekli, Türk veya yabancı gerçek bir futbolcu)",
  akt: "Sinema veya dizi oyuncusu / aktör / aktris (Türk veya yabancı gerçek bir oyuncu)",
  sar: "Şarkıcı veya müzisyen (grup adı değil, gerçek bir tekil sanatçı; Türk veya yabancı)",
  x: "Sporcu (futbol, NBA, Formula 1 vb.), sinema/dizi oyuncusu veya şarkıcı/müzisyen (grup adı değil, gerçek bir tekil ünlü; Türk veya yabancı)",
};
const PICK_DIFF_DESC = {
  kolay: "KOLAY — Türkiye'de ve dünyada hemen herkesin adını duyduğu, çok popüler, ikonik bir yıldız.",
  orta: "ORTA — İlgili alanı takip edenlerin rahatça tanıyacağı, bilinen popüler bir isim (ancak alanının en klişe ilk 3-5 isminden biri olmasın).",
  zor: "ZOR — Daha az bilinen, niş, belirli bir dönem veya kitle tarafından tanınan, bulması deneyim gerektiren bir isim.",
  imkansiz: "İMKÂNSIZ — Nadir bilinen, eski dönemlerden veya kıyıda kalmış ama gerçek ve Wikipedia sayfası bulunan, tahmin etmesi çok zor bir isim.",
};
const PICK_VARIETY = [
  "Farklı ülke ve kültürlerden bir isim seçebilirsin.",
  "Hem aktif hem emekli/eski dönem isimler arasından beklenmedik ama seviyeye uygun bir seçim yap.",
  "Hep aynı birkaç ülkeye bağlı kalma; Avrupa, Amerika, Türkiye, Güney Amerika veya Asya'dan seviyeye uygun birini düşünebilirsin.",
  "2000'ler öncesi veya 2000'ler sonrası dönemlerden seviyeye uygun özgün bir seçim yap.",
  "İlk akla gelen tek sıradan örneği değil, bu zorluk katmanını iyi temsil eden farklı bir ünlü seç.",
];
const OPENERS_X = [
  "hangi alandan/meslekten olduğu (spor, müzik, sinema, internet vb.)",
  "hangi kıtadan veya ülkeden olduğu",
  "yaşadığı dönem veya aktif olduğu yıllar",
  "Türkiye'den mi yoksa yurt dışından mı olduğu",
  "cinsiyeti veya yaş aralığı",
];
const OPENERS_CAT = [
  "hangi ülkeden veya kıtadan olduğu",
  "halen aktif mi yoksa emekli mi olduğu",
  "kariyerinde büyük bir ödül veya şampiyonluk kazanıp kazanmadığı",
  "hangi dönemde (1990'lar, 2000'ler, 2010'lar, 2020'ler) öne çıktığı",
  "genç bir isim mi yoksa deneyimli/eski bir isim mi olduğu",
];

const yesNo = (txt, allowUnknown) => {
  const r = String(txt || "")
    .toLocaleLowerCase("tr")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i");
  if (r.includes("evet")) return "Evet";
  if (r.includes("hayir")) return "Hayır";
  return allowUnknown ? "Bilmiyorum" : "Hayır";
};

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
        prompt: `"Aklımdaki Kim?" oyununda soru hakkın doldu.${catHint}${excl}\nÖnceki sorular ve cevaplar:\n${prevQ || "Henüz soru sorulmadı."}\nArtık soru soramazsın. Eldeki cevaplara göre en olası tek kişiyi tahmin et.\nYanıtını SADECE şu formatta ver:\nTAHMIN: <Kişi Adı Soyadı>\nBaşka hiçbir açıklama yazma.`,
        post: (txt) => {
          const g = txt.match(/TAHM[Iİiı]N\s*:\s*(.+)/i);
          const name = clip((g ? g[1] : txt.split("\n")[0]).replace(/^["'“”]+|["'“”]+$/g, ""), 80);
          // Soru gibi görünen bir şey döndüyse tahmin sayma
          return name && !name.includes("?") && !/^SORU\s*:/i.test(name) ? `TAHMIN: ${name}` : "";
        },
      };
    }
    const forbid = clipList(d.forbid, 40, 160);
    const forbidBlock = forbid.length
      ? `\nYASAKLI / DAHA ÖNCE SORULAN SORULAR (bunları, aynı anlama gelenleri veya benzerlerini KESİNLİKLE tekrar sorma):\n- ${forbid.join("\n- ")}`
      : "";
    const opener = d.first ? ` İlk soru için şu açıdan başla: ${pick(cat === "x" ? OPENERS_X : OPENERS_CAT)}.` : "";
    return {
      temperature: 0.9,
      prompt: `"Aklımdaki Kim?" oyununda oyuncunun aklındaki kişiyi bulmaya çalışıyorsun.${catHint}${excl}${opener}\nÖnceki sorular ve cevaplar:\n${prevQ || "Henüz soru sorulmadı."}${forbidBlock}\nKurallar:\n1. Daha önce sorulmuş veya anlamca benzer hiçbir soruyu tekrar sorma.\n2. Önceki cevaplardan zaten kesinleşen bir şeyi (örneğin mesleği veya ülkesi belli olduysa başka meslek/ülke veya genel üst kategori) tekrar sorma.\n3. Kalan adayları en hızlı şekilde eleyecek tek, kısa ve net bir Evet/Hayır sorusu sor ya da eminsen tahmin et.\nYanıtını SADECE şu formatlardan birinde ver:\nSORU: <kısa evet/hayır sorusu>\nveya\nTAHMIN: <Kişi Adı Soyadı>\nBaşka hiçbir açıklama yazma.`,
      post: (txt) => {
        const strip = (s) => s.replace(/^["'“”]+|["'“”]+$/g, "");
        const g = txt.match(/TAHM[Iİiı]N\s*:\s*(.+)/i);
        if (g) {
          const name = clip(strip(g[1]), 80);
          return name ? `TAHMIN: ${name}` : "";
        }
        const q = txt.match(/SORU\s*:\s*(.+)/i);
        const question = clip(strip(q ? q[1] : txt.split("\n")[0]), 150);
        return question ? `SORU: ${question}` : "";
      },
    };
  },

  // Bilgisayar birini tuttu; oyuncunun sorusunu cevapla
  answer(d) {
    const secret = clip(d.secret, 80);
    const question = clip(d.question, 120);
    if (!secret || !question) return null;
    return {
      temperature: 0.1,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi: ${secret}. Oyuncunun sorusu: "${question}". Oyuncunun yazım hatalarını, kısaltmalarını ve günlük konuşma dilini anlayarak bu kişinin güncel bilgilerine göre soruyu değerlendir. Kişinin adını kesinlikle söylemeden, sadece şu 3 cevaptan birini ver: "Evet", "Hayır" veya "Bilmiyorum". Soru gerçekten Evet/Hayır ile cevaplanamayacak kadar alakasız veya belirsiz değilse mutlaka "Evet" veya "Hayır" de. Başka hiçbir kelime yazma.`,
      post: (txt) => yesNo(txt, true),
    };
  },

  // İpucu
  hint(d) {
    const secret = clip(d.secret, 80);
    if (!secret) return null;
    const prevHints = clipList(d.prevHints, 5, 200);
    const prev = prevHints.length ? ` Daha önce verdiğin ipuçlarını tekrar etme: ${prevHints.join(" | ")}.` : "";
    return {
      temperature: 0.8,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi: ${secret}. Bu kişinin adını, soyadını veya lakabını (ve bunların hiçbir parçasını) kesinlikle söylemeden, oyuncuya yardımcı olacak kısa ve tek cümlelik Türkçe bir ipucu ver.${prev} Sadece ipucu cümlesini yaz.`,
      post: (txt) => clip(txt.split("\n").find((l) => l.trim()) || "", 220),
    };
  },

  // Oyuncunun tahmini doğru mu?
  check(d) {
    const secret = clip(d.secret, 80);
    const guess = clip(d.guess, 60);
    if (!secret || !guess) return null;
    return {
      temperature: 0,
      prompt: `"Aklımdaki Kim?" oyununda gizli kişi: "${secret}". Oyuncunun tahmini: "${guess}". Oyuncu bu kişiyi doğru mu tahmin etti? Sadece soyadını, sadece ilk adını (çok ayırt ediciyse), bilinen lakabını, kısaltmasını veya küçük yazım hatasıyla adını yazmış olsa bile (ör. "Hamilton", "CR7", "Mbape", "Messi", "The Rock", "Lebron") aynı kişiyi kastediyorsa "Evet" de. Farklı bir kişiyi veya belirsiz/alakasız bir şeyi yazdıysa "Hayır" de. Başka hiçbir kelime yazmadan sadece "Evet" veya "Hayır" yaz.`,
      post: (txt) => yesNo(txt, false),
    };
  },

  // Bilgisayarın tutacağı gizli ünlüyü kategori ve zorluğa göre seç
  pick(d) {
    const cat = Object.prototype.hasOwnProperty.call(PICK_CAT_DESC, d.cat) ? d.cat : "x";
    const diff = Object.prototype.hasOwnProperty.call(PICK_DIFF_DESC, d.difficulty) ? d.difficulty : "orta";
    const exclude = clipList(d.exclude, 25, 80);
    const exclBlock = exclude.length
      ? `\nSON OYUNLARDA SEÇİLEN İSİMLER (bunları KESİNLİKLE tekrar seçme):\n- ${exclude.join("\n- ")}`
      : "";
    return {
      temperature: 1.0,
      prompt: `"Aklımdaki Kim?" oyunu için oyuncunun sorular sorarak bulmaya çalışacağı tek bir gerçek ünlü seç.\nKategori: ${PICK_CAT_DESC[cat]}\nZorluk: ${PICK_DIFF_DESC[diff]}\nÇeşitlilik notu: ${pick(PICK_VARIETY)}${exclBlock}\nKurallar:\n1. Kurgusal karakter, müzik grubu veya takım seçme; yalnızca tek ve gerçek bir kişi seç.\n2. Kişinin en yaygın bilinen tam adını (Wikipedia başlığı gibi) yaz.\n3. Yanıtını SADECE şu formatta ver:\nISIM: <Ad Soyad>\nBaşka hiçbir açıklama veya parantez içi bilgi yazma.`,
      post: (txt) => {
        const m = txt.match(/[Iİiı]S[Iİiı]M\s*:\s*(.+)/i);
        const rawLine = m ? m[1] : (txt.split("\n").find((l) => l.trim()) || "");
        const cleaned = clip(
          rawLine
            .replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "")
            .replace(/^[\s"'“”*]+|[\s"'“”*]+$/g, "")
            .replace(/\s*\([^)]*\)\s*$/g, ""),
          70
        );
        if (!cleaned || cleaned.length < 2 || cleaned.includes("?")) {
          throw makeApiError(502, "GEMINI_INVALID_PICK", "Yapay zeka geçerli bir ünlü adı döndürmedi.");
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
