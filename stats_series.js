/* =========================================================================
   AKTİF KULLANICI ZAMAN SERİSİ — panel grafikleri (Canlı / Zil Sesi / Genel Bakış)
   Dakikada bir (yalnız primary worker) son 5 dk aktif cihaz sayısı örneklenir:
   uygulama başına toplam, zil sesi, müzik ve ülke kırılımı.
     stats:m:<app>:<YYYYMMDDHHmm>  dakika  (3 saat)
     stats:h:<app>:<YYYYMMDDHH>    saat, UTC (35 gün)  — s|alan toplam, m|alan tepe, _n örnek
     stats:d:<app>:<YYYYMMDD>      gün, İstanbul (40 gün)
   <app>: "all" (tüm uygulamalar), "default" (yalnız Musica paketi) veya app id.
========================================================================= */

const MIN_TTL = 3 * 3600;
const HOUR_TTL = 35 * 86400;
const DAY_TTL = 40 * 86400;
const TZ_MS = 3 * 3600 * 1000;   // İstanbul (yaz saati yok)
const ACTIVE_MS = 60 * 1000;   // "aktif" = son 1 dk (uygulama 15 sn'de bir yoklar)

const minStr = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-:T]/g, "");
const hourStr = (ms) => new Date(ms).toISOString().slice(0, 13).replace(/[-T]/g, "");
const dayStr = (ms) => new Date(ms + TZ_MS).toISOString().slice(0, 10).replace(/-/g, "");
const K = {
  m: (app, ms) => `stats:m:${app}:${minStr(ms)}`,
  h: (app, ms) => `stats:h:${app}:${hourStr(ms)}`,
  d: (app, ms) => `stats:d:${app}:${dayStr(ms)}`,
  lock: (ms) => `stats:lock:${minStr(ms)}`,
};

/* Saat/gün kovaları diskte asıl kayıt (data/.stats-history/{h,d}/<id>.json = { app: hash }).
   Redis allkeys-lru ile bu anahtarları silebilir; Redis yalnız okuma önbelleği. */
const fs = require("fs");
const path = require("path");
const HIST_DIR = path.join(__dirname, "data", ".stats-history");
const histFile = (u, id) => path.join(HIST_DIR, u, id + ".json");
const slotId = (u, ms) => (u === "h" ? hourStr(ms) : dayStr(ms));

async function readHist(u, id) {
  try { return JSON.parse(await fs.promises.readFile(histFile(u, id), "utf8")); } catch (_) { return null; }
}
async function writeHist(u, id, data) {
  const f = histFile(u, id);
  await fs.promises.mkdir(path.dirname(f), { recursive: true });
  await fs.promises.writeFile(f + ".tmp", JSON.stringify(data));
  await fs.promises.rename(f + ".tmp", f);
}
// Toplam + tepe birikimi (s|alan, m|alan, _n)
function aggInto(h, fields) {
  h._n = (Number(h._n) || 0) + 1;
  for (const [f, v] of Object.entries(fields)) {
    h["s|" + f] = (Number(h["s|" + f]) || 0) + v;
    const m = h["m|" + f] == null ? -1 : Number(h["m|" + f]);
    if (v > m) h["m|" + f] = v;
  }
}

// Tamamlanmış kovalar değişmez → bellekte tutulur
const histCache = new Map();
async function histCached(u, id) {
  const k = u + id;
  if (histCache.has(k)) return histCache.get(k);
  const data = await readHist(u, id);
  if (id !== slotId(u, Date.now())) {
    if (histCache.size > 2000) histCache.clear();
    histCache.set(k, data);
  }
  return data;
}

const RANGES = {
  live: { unit: "minute", n: 15 },
  "1h": { unit: "minute", n: 60 },
  "24h": { unit: "hour", n: 24 },
  "7d": { unit: "hour", n: 168 },
  "30d": { unit: "day", n: 30 },
};

module.exports = function (app, deps) {
  const { redis, isPrimaryWorker, basicAuth, getApps, isMasterRequest, resolveAppFromKey,
    PRESENCE_ZKEY, presenceZKeyApp, presenceModeZKey, presenceKey, presenceExtractorZKeyApp,
    visHourKey, visDayKey, visCcKey, visHourStr, visDayStr, VIS_OTHER } = deps;

  // Redis'teki kovayı { app: hash } olarak okur (diske geçiş / ilk yükleme)
  async function fromRedis(u, ms, appKeys) {
    const p = redis.pipeline();
    appKeys.forEach(a => p.hgetall(K[u](a, ms)));
    const out = {};
    (await p.exec()).forEach(([e, h], i) => {
      if (e || !h || !Object.keys(h).length) return;
      const o = {};
      for (const [f, v] of Object.entries(h)) o[f] = Number(v) || 0;
      out[appKeys[i]] = o;
    });
    return Object.keys(out).length ? out : null;
  }

  const cur = { h: null, d: null };   // içinde bulunulan saat/gün kovası

  async function sample() {
    const nowMs = Date.now();
    const got = await redis.set(K.lock(nowMs), "1", "EX", 120, "NX");
    if (!got) return;
    const from = nowMs - ACTIVE_MS;
    const ids = Object.keys(getApps());   // "default" = yalnız Musica paketi (kendi kümesi)

    // Toplam / zil sesi / müzik — panelin mevcut sayaçlarıyla aynı kümeler
    const p = redis.pipeline();
    for (const scope of [null, ...ids]) {
      p.zcount(presenceZKeyApp(scope), from, "+inf");
      p.zcount(presenceModeZKey("ringtone", scope), from, "+inf");
      p.zcount(presenceModeZKey("youtube", scope), from, "+inf");
      p.zcount(presenceExtractorZKeyApp("newpipe", scope), from, "+inf");
      p.zcount(presenceExtractorZKeyApp("backend", scope), from, "+inf");
    }
    const r = (await p.exec()).map(([e, v]) => (e ? 0 : Number(v) || 0));
    const rows = {};
    [null, ...ids].forEach((scope, i) => {
      const o = i * 5;
      // n: NewPipe (cihazda çözüm), b: Backend API
      rows[scope || "all"] = { t: r[o], r: r[o + 1], y: r[o + 2], n: r[o + 3], b: r[o + 4] };
    });

    // Ülke kırılımı — cihaz kaydındaki ülke + uygulama
    const known = new Set(ids);
    const uids = await redis.zrangebyscore(PRESENCE_ZKEY, from, "+inf");
    for (let i = 0; i < uids.length; i += 1000) {
      const chunk = uids.slice(i, i + 1000);
      const hp = redis.pipeline();
      chunk.forEach(uid => hp.hmget(presenceKey(uid), "country", "appId"));
      const hr = await hp.exec();
      hr.forEach(([e, v]) => {
        if (e || !v) return;
        const cc = /^[A-Z]{2}$/.test(String(v[0] || "").toUpperCase()) ? String(v[0]).toUpperCase() : "XX";
        const a = known.has(v[1]) ? v[1] : null;   // kayıtsız/eski kayıt → yalnız "all"
        for (const key of a ? ["all", a] : ["all"]) {
          const f = "c|" + cc;
          rows[key][f] = (rows[key][f] || 0) + 1;
        }
      });
    }

    const appKeys = Object.keys(rows);
    for (const u of ["h", "d"]) {
      const id = slotId(u, nowMs);
      if (!cur[u] || cur[u].id !== id) {
        cur[u] = { id, data: (await readHist(u, id)) || (await fromRedis(u, nowMs, appKeys)) || {} };
      }
      for (const [a, fields] of Object.entries(rows)) {
        if (!cur[u].data[a]) cur[u].data[a] = {};
        aggInto(cur[u].data[a], fields);
      }
      await writeHist(u, id, cur[u].data).catch(e => console.error("[STATS] disk yazma hatası:", e.message));
    }

    const w = redis.pipeline();
    for (const [a, fields] of Object.entries(rows)) {
      w.hset(K.m(a, nowMs), fields);
      w.expire(K.m(a, nowMs), MIN_TTL);
      for (const [u, ttl] of [["h", HOUR_TTL], ["d", DAY_TTL]]) {
        const key = K[u](a, nowMs);
        w.del(key);
        w.hset(key, cur[u].data[a]);
        w.expire(key, ttl);
      }
    }
    await w.exec();
  }

  // Redis'te olup diskte olmayan eski kovaları diske taşır (ilk açılış), süresi dolanları siler
  async function backfillAndPrune() {
    const nowMs = Date.now();
    const appKeys = ["all", ...Object.keys(getApps())];
    for (const [u, n, step, ttl] of [["h", 35 * 24, 3600000, HOUR_TTL], ["d", 40, 86400000, DAY_TTL]]) {
      const dir = path.join(HIST_DIR, u);
      await fs.promises.mkdir(dir, { recursive: true });
      const files = await fs.promises.readdir(dir);
      const have = new Set(files.map(f => f.replace(/\.json$/, "")));
      for (let i = 1; i < n; i++) {
        const ms = nowMs - i * step;
        const id = slotId(u, ms);
        if (have.has(id)) continue;
        const data = await fromRedis(u, ms, appKeys);
        if (data) await writeHist(u, id, data);
      }
      const cutoff = slotId(u, nowMs - ttl * 1000);
      for (const f of files) {
        const id = f.replace(/\.json(\.tmp)?$/, "");
        if (id < cutoff) await fs.promises.unlink(path.join(dir, f)).catch(() => {});
      }
    }
  }

  if (isPrimaryWorker) {
    const run = () => sample().catch(e => console.error("[STATS] örnekleme hatası:", e.message));
    const keep = () => backfillAndPrune().catch(e => console.error("[STATS] geçmiş bakım hatası:", e.message));
    // Dakika başına hizala (+5 sn), sonra dakikada bir
    setTimeout(() => { run(); setInterval(run, 60 * 1000).unref(); }, 65 * 1000 - (Date.now() % 60000)).unref();
    setTimeout(() => { keep(); setInterval(keep, 3600 * 1000).unref(); }, 20 * 1000).unref();
  }

  // Bir anahtar listesini noktalara çevirir. Dakika: ham değer; saat/gün: ortalama + tepe.
  async function readPoints(appKey, unit, slots) {
    const p = redis.pipeline();
    slots.forEach(ms => p.hgetall(K[unit === "minute" ? "m" : unit === "hour" ? "h" : "d"](appKey, ms)));
    const res = await p.exec();
    // Redis'te silinmiş saat/gün kovası → diskten
    if (unit !== "minute") {
      const u = unit === "hour" ? "h" : "d";
      for (let i = 0; i < res.length; i++) {
        const [e, h] = res[i];
        if (!e && h && Object.keys(h).length) continue;
        const data = await histCached(u, slotId(u, slots[i]));
        if (data && data[appKey]) res[i] = [null, data[appKey]];
      }
    }
    return res.map(([e, h], i) => {
      const ts = slots[i];
      if (e || !h || !Object.keys(h).length) return { ts, missing: true };
      const pt = { ts, c: {}, cMax: {} };
      if (unit === "minute") {
        for (const [f, v] of Object.entries(h)) {
          if (f.startsWith("c|")) pt.c[f.slice(2)] = Number(v) || 0;
          else pt[f] = Number(v) || 0;
        }
        pt.tMax = pt.t; pt.rMax = pt.r; pt.yMax = pt.y; pt.nMax = pt.n; pt.bMax = pt.b;
        pt.cMax = pt.c;
      } else {
        const n = Number(h._n) || 1;
        const avg = (v) => Math.round(((Number(v) || 0) / n) * 10) / 10;
        for (const [f, v] of Object.entries(h)) {
          const kind = f.slice(0, 2), name = f.slice(2);
          if (kind !== "s|" && kind !== "m|") continue;
          const isMax = kind === "m|";
          if (name.startsWith("c|")) (isMax ? pt.cMax : pt.c)[name.slice(2)] = isMax ? Number(v) || 0 : avg(v);
          else pt[isMax ? name + "Max" : name] = isMax ? Number(v) || 0 : avg(v);
        }
        pt.samples = n;
      }
      // n/b eski kayıtlarda yok → null (grafikte boşluk)
      ["t", "r", "y"].forEach(f => { if (pt[f] == null) pt[f] = 0; if (pt[f + "Max"] == null) pt[f + "Max"] = 0; });
      pt.u = Math.max(0, Math.round((pt.t - pt.r - pt.y) * 10) / 10);
      pt.xu = pt.n == null || pt.b == null ? null : Math.max(0, Math.round((pt.t - pt.n - pt.b) * 10) / 10);
      return pt;
    });
  }

  function buildSlots(range, nowMs) {
    const { unit, n } = RANGES[range];
    const slots = [];
    if (unit === "minute") {
      const cur = Math.floor(nowMs / 60000) * 60000;
      for (let i = n - 1; i >= 0; i--) slots.push(cur - i * 60000);
    } else if (unit === "hour") {
      const cur = Math.floor(nowMs / 3600000) * 3600000;
      for (let i = n - 1; i >= 0; i--) slots.push(cur - i * 3600000);
    } else {
      // İstanbul gece yarısı (UTC ms)
      const cur = Math.floor((nowMs + TZ_MS) / 86400000) * 86400000 - TZ_MS;
      for (let i = n - 1; i >= 0; i--) slots.push(cur - i * 86400000);
    }
    return { unit, slots };
  }

  /* GET /admin/stats-series?range=live|1h|24h|7d|30d&appId=all|default|<id>[&byApp=1]
     İzole panel (per-app key) yalnız kendi uygulamasını görür; byApp süper panele özel. */
  app.get("/admin/stats-series", basicAuth, async (req, res) => {
    try {
      const range = RANGES[req.query.range] ? req.query.range : "24h";
      const bound = resolveAppFromKey(req.headers["x-app-key"]);
      const master = !bound && isMasterRequest(req);
      if (!bound && !master) return res.status(403).json({ error: "yetkisiz" });
      const apps = getApps();
      let appKey = bound;
      if (!appKey) {
        const raw = String(req.query.appId || "all").toLowerCase().replace(/[^a-z0-9_-]/g, "");
        appKey = raw === "all" || raw === "default" || apps[raw] ? raw : null;
        if (!appKey) return res.status(400).json({ error: "bilinmeyen uygulama" });
      }

      const nowMs = Date.now();
      const { unit, slots } = buildSlots(range, nowMs);
      let points = await readPoints(appKey, unit, slots);
      // Bu dakika henüz örneklenmediyse sondaki boş noktayı at
      if (unit === "minute" && points.length && points[points.length - 1].missing) points = points.slice(0, -1);

      // Ülke sıralaması: dakikada son nokta, uzun aralıkta dönem ortalaması
      const filled = points.filter(p => !p.missing);
      const cc = {};
      if (unit === "minute") {
        const last = filled[filled.length - 1];
        if (last) Object.assign(cc, last.c);
      } else if (filled.length) {
        filled.forEach(p => Object.entries(p.c).forEach(([k, v]) => { cc[k] = (cc[k] || 0) + v; }));
        Object.keys(cc).forEach(k => { cc[k] = Math.round((cc[k] / filled.length) * 10) / 10; });
      }
      const countries = Object.entries(cc).map(([country, value]) => ({ country, value }))
        .filter(c => c.value > 0).sort((a, b) => b.value - a.value);

      // Uygulama kırılımı (süper panel): her uygulamanın toplam/zil sesi/müzik serisi
      let byApp = null;
      if (master && req.query.byApp === "1") {
        const keys = ["default", ...Object.keys(apps).filter(id => id !== "default")];
        const all = await Promise.all(keys.map(k => readPoints(k, unit, slots.slice(0, points.length))));
        byApp = keys.map((id, i) => ({
          id,
          name: (apps[id] && apps[id].name) || (id === "default" ? "Musica" : id),
          brand: (apps[id] && apps[id].brandPrimary) || null,
          series: all[i].map(p => (p.missing ? null : { t: p.t, r: p.r, y: p.y, tMax: p.tMax, rMax: p.rMax, yMax: p.yMax })),
        }));
      }

      res.json({
        app: appKey, range, unit,
        points: points.map(p => (p.missing ? { ts: p.ts, missing: true } : p)),
        countries,
        byApp,
        updatedAt: new Date(nowMs).toISOString(),
      });
    } catch (e) {
      console.error("[STATS] seri hatası:", e.message);
      res.status(500).json({ error: "Seri hatası: " + e.message });
    }
  });

  /* GET /admin/visitor-series?range=24h|7d|30d&appId=all|default|<id>
     Kaç farklı kişi girdi: saat (24h) ya da gün (7d/30d, UTC) başına, ülke kırılımlı.
     Kaynak: ziyaretçi HLL'leri (vis:h / vis:d). Toplamlar tekilleştirilmiş (PFCOUNT birleşimi). */
  const visCache = new Map();
  // Anlık: son 1 dk'da görülen cihazlar, ülke kırılımlı (uygulama 15 sn'de bir yoklar)
  async function liveCountries(scope) {
    const nowMs = Date.now();
    const zkey = scope === "all" ? PRESENCE_ZKEY : presenceZKeyApp(scope);
    const uids = await redis.zrevrangebyscore(zkey, "+inf", nowMs - 60000);
    const byCc = {};
    if (uids.length) {
      const p = redis.pipeline();
      uids.forEach(u => p.hget(presenceKey(u), "country"));
      (await p.exec()).forEach(([e, v]) => {
        const cc = !e && /^[A-Z]{2}$/.test(String(v || "").toUpperCase()) ? String(v).toUpperCase() : "XX";
        byCc[cc] = (byCc[cc] || 0) + 1;
      });
    }
    const countries = Object.entries(byCc).map(([country, value]) => ({ country, value })).sort((a, b) => b.value - a.value);
    return { app: scope, range: "live", unit: "now", points: [], countries, total: uids.length, updatedAt: new Date(nowMs).toISOString() };
  }
  app.get("/admin/visitor-series", basicAuth, async (req, res) => {
    try {
      const range = ["live", "24h", "7d", "30d"].includes(req.query.range) ? req.query.range : "24h";
      const bound = resolveAppFromKey(req.headers["x-app-key"]);
      const master = !bound && isMasterRequest(req);
      if (!bound && !master) return res.status(403).json({ error: "yetkisiz" });
      const all = getApps();
      let scope = bound;
      if (!scope) {
        const raw = String(req.query.appId || "all").toLowerCase().replace(/[^a-z0-9_-]/g, "");
        scope = raw === "all" || raw === "default" || all[raw] ? raw : null;
        if (!scope) return res.status(400).json({ error: "bilinmeyen uygulama" });
      }
      const appIds = scope === "all" ? [...Object.keys(all), VIS_OTHER] : [scope];
      if (range === "live") return res.json(await liveCountries(scope));
      const ck = scope + "|" + range;
      const hit = visCache.get(ck);
      if (hit && Date.now() - hit.at < 60000) return res.json(hit.data);

      const nowMs = Date.now();
      const unit = range === "24h" ? "hour" : "day";
      const n = range === "24h" ? 24 : range === "7d" ? 7 : 30;
      const buckets = [];
      for (let i = n - 1; i >= 0; i--) {
        const ms = unit === "hour" ? nowMs - i * 3600000 : nowMs - i * 86400000;
        const id = unit === "hour" ? visHourStr(ms) : visDayStr(ms);
        const ts = unit === "hour"
          ? Date.UTC(+id.slice(0, 4), +id.slice(4, 6) - 1, +id.slice(6, 8), +id.slice(8, 10))
          : Date.UTC(+id.slice(0, 4), +id.slice(4, 6) - 1, +id.slice(6, 8));
        buckets.push({ id, ts, day: unit === "hour" ? id.slice(0, 8) : id });
      }
      const keyOf = (a, b, cc) => (unit === "hour" ? visHourKey(a, b.id, cc) : visDayKey(a, b.id, cc));

      // Aralıkta görülen ülkeler
      const days = [...new Set(buckets.map(b => b.day))];
      const cp = redis.pipeline();
      appIds.forEach(a => days.forEach(d => cp.smembers(visCcKey(a, d))));
      const ccs = [...new Set((await cp.exec()).flatMap(([e, v]) => (e || !v ? [] : v)))];

      const p = redis.pipeline();
      buckets.forEach(b => p.pfcount(...appIds.map(a => keyOf(a, b))));
      buckets.forEach(b => ccs.forEach(cc => p.pfcount(...appIds.map(a => keyOf(a, b, cc)))));
      ccs.forEach(cc => p.pfcount(...buckets.flatMap(b => appIds.map(a => keyOf(a, b, cc)))));
      p.pfcount(...buckets.flatMap(b => appIds.map(a => keyOf(a, b))));
      const r = (await p.exec()).map(([e, v]) => (e ? 0 : Number(v) || 0));
      let i = 0;
      const points = buckets.map(b => ({ ts: b.ts, total: r[i++], c: {} }));
      points.forEach(pt => ccs.forEach(cc => { const v = r[i++]; if (v) pt.c[cc] = v; }));
      const countries = ccs.map(cc => ({ country: cc, value: r[i++] })).filter(c => c.value > 0).sort((a, b) => b.value - a.value);
      const total = r[i++];
      const data = { app: scope, range, unit, tz: "UTC", points, countries, total, updatedAt: new Date(nowMs).toISOString() };
      visCache.set(ck, { at: Date.now(), data });
      if (visCache.size > 200) visCache.clear();
      res.json(data);
    } catch (e) {
      console.error("[STATS] ziyaretçi serisi hatası:", e.message);
      res.status(500).json({ error: "Ziyaretçi serisi hatası: " + e.message });
    }
  });
};
