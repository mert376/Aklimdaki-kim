// api/gemini.js — Vercel Serverless Function
// İstemci artık hazır prompt göndermiyor; sadece { type, data } gönderiyor.
// Prompt'lar burada sabit şablonlardan üretiliyor ve model çıktısı oyuna uygun
// formata zorlanıyor. Böylece bu uç nokta genel amaçlı bir "ücretsiz Gemini"
// proxy'si olarak kötüye kullanılamaz.
//
// Ortam değişkenleri (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY   (zorunlu)  Google AI Studio API anahtarı
//   GEMINI_MODEL     (opsiyonel) varsayılan: gemini-3.5-flash-lite
//   ALLOWED_ORIGIN   (opsiyonel) ör. https://aklimdakikim.vercel.app — ayarlanırsa
//                    başka sitelerden gelen tarayıcı istekleri reddedilir.

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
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
};

async function callGemini(prompt, temperature) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature },
      }),
      signal: controller.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error?.message || `Gemini HTTP ${r.status}`);
    const parts = data?.candidates?.[0]?.content?.parts || [];
    return parts.filter((p) => !p?.thought).map((p) => p?.text || "").join("").trim();
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Sadece POST" });
  }
  if (ALLOWED_ORIGIN) {
    const origin = req.headers.origin || "";
    if (origin && origin !== ALLOWED_ORIGIN) return res.status(403).json({ error: "İzin verilmeyen kaynak" });
  }
  if (!API_KEY) return res.status(500).json({ error: "Sunucu yapılandırılmamış (GEMINI_API_KEY yok)" });

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  if (rateLimited(ip)) return res.status(429).json({ error: "Çok fazla istek. Biraz bekleyip tekrar dene." });

  let body = req.body;
  if (typeof body === "string") {
    if (body.length > 20_000) return res.status(413).json({ error: "İstek çok büyük" });
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const type = body?.type;
  const build = typeof type === "string" && Object.prototype.hasOwnProperty.call(BUILDERS, type) ? BUILDERS[type] : null;
  if (!build) return res.status(400).json({ error: "Geçersiz istek türü" });

  const job = build(body.data && typeof body.data === "object" ? body.data : {});
  if (!job) return res.status(400).json({ error: "Eksik veri" });

  try {
    const raw = await callGemini(job.prompt, job.temperature);
    return res.status(200).json({ reply: job.post(raw) });
  } catch (e) {
    console.error("Gemini hatası:", e?.message || e);
    return res.status(502).json({ error: "Yapay zeka şu an yanıt veremedi" });
  }
}
