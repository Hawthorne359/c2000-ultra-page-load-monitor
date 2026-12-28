/**
 * 页面打开耗时监测 — service worker
 * 事件驱动；导航完成后一次性读 performance；不拦截网络；不调用模型。
 * 占用：平时不运行；每次打开只读一次本地存储、写一次；没有定时轮询。
 * 回传：仅待回传队列；先轻量 ping 路由器，不在线/热点时留本地，回来再限量补传。
 */

const DEFAULTS = {
  maxSamplesPerHost: 30,
  minSamplesForBaseline: 5,
  slowRatio: 2.5,
  slowMarginMs: 1500,
  hardSlowMs: 2800,
  ttfbSlowMs: 1000,
  domInteractiveSlowMs: 2200,
  domNetMinTtfbMs: 600,
  useHardSlow: true,
  maxLocalRecords: 200,
  maxPendingUploads: 50,
  maxHosts: 300,
  wikiRatio: 1.5,
  wikiMarginMs: 300,
  fastPercentile: 0.1,
  // 回传：地址可配置，不把网关写成以后不能改的唯一值
  routerBaseUrl: "",
  candidateBases: [],
  uploadToken: "",
  uploadUrl: "", // 兼容旧设置；若填写则优先生效
  autoUpload: true,
  urlMaxLen: 200,
  sensRelFrac: 0.3,
  sensAbsMs: 150,
  minForBest: 2,
  maxSamplesPerPage: 10,
  maxPages: 300,
  escalateAfter: 3,
  // 通信
  pingTimeoutMs: 3000,
  flushTimeoutMs: 4000,
  flushBatchSize: 10,
  offlineRetryMinutes: 15,
  maxFlushFailures: 3
};

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}
function isIgnoredLocalHost(host) {
  const h = (host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "10.10.10.1" || h === "0.0.0.0") return true;
  if (h.startsWith("10.10.10.") || h.startsWith("192.168.") || h.startsWith("127.")) return true;
  if (h.endsWith(".local") || h.endsWith(".lan")) return true;
  return false;
}
function pageKeyOf(url) {
  try { const u = new URL(url); return u.hostname + u.pathname; } catch { return ""; }
}
function isWikiHost(host) {
  return host === "wikipedia.org" || host.endsWith(".wikipedia.org");
}
function median(nums) {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function percentile(nums, p) {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  const i = Math.min(a.length - 1, Math.max(0, Math.floor(p * (a.length - 1))));
  return a[i];
}
function truncateUrl(url, maxLen = 200) {
  if (!url) return "";
  return url.length > maxLen ? url.slice(0, maxLen) + "…" : url;
}
function wikiSamples(wikiHosts) {
  const out = [];
  for (const h of Object.keys(wikiHosts || {})) {
    const s = wikiHosts[h] && wikiHosts[h].s;
    if (Array.isArray(s)) out.push(...s);
  }
  return out;
}
function wikiRefOf(wikiHosts, settings) {
  const s = wikiSamples(wikiHosts);
  return s.length >= settings.minSamplesForBaseline ? Math.round(median(s)) : null;
}

const sm = (x) => (typeof x === "number" ? x : x && x.m);
const sc = (x) => (typeof x === "number" ? "unknown" : (x && x.c) || "unknown");
function msList(list) { return (Array.isArray(list) ? list : []).map(sm).filter((v) => typeof v === "number"); }

function cacheClassOf(t) {
  if (!t || t.ok === false) return "unknown";
  if (t.navType === "back_forward") return "bfcache";
  if (t.deliveryType === "cache") return "cached";
  if (t.responseStatus === 304) return "revalidated";
  if (typeof t.navTransferSize === "number" && typeof t.navEncodedBodySize === "number") {
    if (t.navTransferSize === 0 && t.navEncodedBodySize > 0) return "cached";
    if (t.navTransferSize > 0) return "network";
    return "unknown";
  }
  return t.api === "timing" ? "unknown" : "network";
}

let chain = Promise.resolve();
function enqueue(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

async function markStart(tabId, url) {
  try { await chrome.storage.session.set({ ["n" + tabId]: { url, start: Date.now() } }); } catch {}
}
async function takeStart(tabId) {
  try {
    const k = "n" + tabId;
    const o = await chrome.storage.session.get(k);
    await chrome.storage.session.remove(k);
    return o[k] || null;
  } catch { return null; }
}

/* ========== v1.7 子资源失败追踪 & 现象分类（不阻塞网络，零 PII） ========== */

const SUBRES_TYPES = ["image", "script", "stylesheet", "xmlhttprequest", "media", "font", "sub_frame"];
const CRITICAL_SUBRES_TYPES = new Set(["script", "stylesheet", "xmlhttprequest"]);
const tabSubresFailures = new Map(); // tabId -> { ts, failed: Map<host, { reason, status_code, count, critical }> }
const incompleteHostCooldown = new Map(); // pageHost -> lastReportedTs (5 min cooldown)
const INCOMPLETE_COOLDOWN_MS = 5 * 60 * 1000;

function recordTabSubresFailure(tabId, subUrl, reason, statusCode, reqType) {
  if (typeof tabId !== "number" || tabId < 0) return;
  if (!subUrl || !/^https?:\/\//i.test(subUrl)) return;
  const subHost = hostOf(subUrl).toLowerCase();
  if (!subHost || isIgnoredLocalHost(subHost)) return;
  let rec = tabSubresFailures.get(tabId);
  if (!rec) {
    if (tabSubresFailures.size >= 100) {
      const oldestKey = tabSubresFailures.keys().next().value;
      if (oldestKey !== undefined) tabSubresFailures.delete(oldestKey);
    }
    rec = { ts: Date.now(), failed: new Map() };
    tabSubresFailures.set(tabId, rec);
  }
  rec.ts = Date.now();
  const prev = rec.failed.get(subHost) || { reason: String(reason || "error").slice(0, 48), status_code: statusCode || null, count: 0, critical: false };
  prev.count += 1;
  if (statusCode && !prev.status_code) prev.status_code = statusCode;
  if (reason && (!prev.reason || prev.reason === "error")) prev.reason = String(reason).slice(0, 48);
  if (CRITICAL_SUBRES_TYPES.has(reqType)) prev.critical = true;
  rec.failed.set(subHost, prev);
}

if (chrome.webRequest && chrome.webRequest.onErrorOccurred) {
  chrome.webRequest.onErrorOccurred.addListener((details) => {
    if (!details || details.tabId < 0) return;
    if (details.error === "net::ERR_ABORTED") return;
    recordTabSubresFailure(details.tabId, details.url, details.error || "net_error", null, details.type);
  }, { urls: ["http://*/*", "https://*/*"], types: SUBRES_TYPES });
}

if (chrome.webRequest && chrome.webRequest.onCompleted) {
  chrome.webRequest.onCompleted.addListener((details) => {
    if (!details || details.tabId < 0) return;
    const sc = Number(details.statusCode) || 0;
    if (sc !== 403 && sc < 500) return;
    recordTabSubresFailure(details.tabId, details.url, "http_" + sc, sc, details.type);
  }, { urls: ["http://*/*", "https://*/*"], types: SUBRES_TYPES });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => { tabSubresFailures.delete(tabId); });
}

function mergeFailedSubresources(tabId, mainHost, brokenImgHosts) {
  const mh = (mainHost || "").toLowerCase();
  const byHost = new Map();
  const rec = (typeof tabId === "number" && tabId >= 0) ? tabSubresFailures.get(tabId) : null;
  if (rec && rec.failed) {
    for (const [h, info] of rec.failed.entries()) {
      if (!h || h === mh || isIgnoredLocalHost(h)) continue;
      byHost.set(h, { host: h, reason: info.reason, status_code: info.status_code || null, count: info.count || 1, critical: !!info.critical });
    }
  }
  if (Array.isArray(brokenImgHosts)) {
    for (const bi of brokenImgHosts) {
      const h = (bi && bi.host ? String(bi.host) : "").toLowerCase();
      if (!h || h === mh || isIgnoredLocalHost(h)) continue;
      const cnt = Number(bi.count) || 1;
      const ex = byHost.get(h);
      if (ex) {
        ex.count = Math.max(ex.count, cnt);
      } else {
        byHost.set(h, { host: h, reason: "broken_img", status_code: null, count: cnt, critical: false });
      }
    }
  }
  const all = Array.from(byHost.values()).sort((a, b) => (b.count - a.count) || (Number(b.critical) - Number(a.critical)));
  let totalThirdPartyFails = 0;
  let criticalFailed = 0;
  for (const it of all) {
    totalThirdPartyFails += it.count;
    if (it.critical) criticalFailed += it.count;
  }
  const top3 = all.slice(0, 3).map((it) => ({
    host: it.host,
    reason: it.reason,
    status_code: it.status_code,
    count: it.count
  }));
  return { list: top3, totalThirdPartyFails, criticalFailed };
}

function classifySymptomKind(record, failedInfo) {
  if (!record) return null;
  if (record.ok === false || (record.ttfbMs != null && record.ttfbMs >= 3000)) {
    return "stuck_loading";
  }
  const slowSubs = Array.isArray(record.slowSubresources) ? record.slowSubresources : [];
  if (record.domInteractiveMs != null && record.domInteractiveMs < 2500 && record.loadMs != null && record.loadMs >= 5000) {
    return "spinner_tail_drag";
  }
  if (record.loadMs != null && record.loadMs >= 4000 && (record.ttfbMs == null || record.ttfbMs < 1000) && slowSubs.length > 0) {
    return "spinner_tail_drag";
  }
  const brokenCnt = Number(record.brokenImgCount) || 0;
  const fails = (failedInfo && failedInfo.totalThirdPartyFails) || 0;
  const crit = (failedInfo && failedInfo.criticalFailed) || 0;
  if (brokenCnt >= 2 || fails >= 2 || (crit >= 1 && brokenCnt >= 1)) {
    return "incomplete_broken_assets";
  }
  return null;
}

function scanPageSubresourcesOnce() {
  try {
    const mainHost = (location.hostname || "").toLowerCase();
    const isLocal = (h) => !h || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "10.10.10.1" || h.startsWith("10.10.10.") || h.startsWith("192.168.");
    const slowMap = new Map();
    const resources = performance.getEntriesByType("resource") || [];
    for (const r of resources) {
      if (!r || !r.name || !/^https?:\/\//i.test(r.name)) continue;
      const dur = Math.round(Number(r.duration) || 0);
      if (dur < 500) continue;
      let rh = "";
      try { rh = new URL(r.name).hostname.toLowerCase(); } catch { continue; }
      if (!rh || rh === mainHost || isLocal(rh)) continue;
      const prev = slowMap.get(rh);
      if (!prev || dur > prev.duration_ms) {
        slowMap.set(rh, { host: rh, duration_ms: dur, initiator_type: String(r.initiatorType || "other").slice(0, 24) });
      }
    }
    const slowSubresources = Array.from(slowMap.values()).sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 3);

    const brokenMap = new Map();
    let brokenImgCount = 0;
    const imgs = document.images || [];
    for (let i = 0; i < imgs.length && i < 300; i++) {
      const img = imgs[i];
      if (!img || !img.complete || img.naturalWidth !== 0) continue;
      const src = img.currentSrc || img.getAttribute("src") || "";
      if (!src || !/^https?:\/\//i.test(src)) continue;
      brokenImgCount += 1;
      let ih = "";
      try { ih = new URL(src).hostname.toLowerCase(); } catch { continue; }
      if (!ih || isLocal(ih)) continue;
      brokenMap.set(ih, (brokenMap.get(ih) || 0) + 1);
    }
    const brokenImgHosts = Array.from(brokenMap.entries()).map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count).slice(0, 3);

    const nav = performance.getEntriesByType("navigation")[0];
    let ttfbMs = null, domInteractiveMs = null, loadMs = null;
    if (nav) {
      const start = typeof nav.startTime === "number" ? nav.startTime : 0;
      if (nav.responseStart > 0) ttfbMs = Math.round(nav.responseStart - start);
      if (nav.domInteractive > 0) domInteractiveMs = Math.round(nav.domInteractive - start);
      if (nav.loadEventEnd > 0) loadMs = Math.round(nav.loadEventEnd - start);
    }
    return { ok: true, slowSubresources, brokenImgCount, brokenImgHosts, ttfbMs, domInteractiveMs, loadMs };
  } catch (e) {
    return { ok: false, slowSubresources: [], brokenImgCount: 0, brokenImgHosts: [] };
  }
}

function scheduleIncompleteSettleCheck(tabId, pageUrl, baseRecord) {
  if (typeof tabId !== "number" || tabId < 0 || !baseRecord || !baseRecord.host || isIgnoredLocalHost(baseRecord.host)) return;
  const pageHost = baseRecord.host.toLowerCase();
  const lastCd = incompleteHostCooldown.get(pageHost) || 0;
  if (Date.now() - lastCd < INCOMPLETE_COOLDOWN_MS) return;

  setTimeout(() => {
    enqueue(async () => {
      try {
        const now = Date.now();
        if (now - (incompleteHostCooldown.get(pageHost) || 0) < INCOMPLETE_COOLDOWN_MS) return;
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab || !tab.url || hostOf(tab.url).toLowerCase() !== pageHost) return;
        let scan = null;
        try {
          const res = await chrome.scripting.executeScript({ target: { tabId }, func: scanPageSubresourcesOnce });
          scan = res?.[0]?.result || null;
        } catch { scan = null; }
        const brokenCnt = (scan && Number(scan.brokenImgCount)) || 0;
        const failedInfo = mergeFailedSubresources(tabId, pageHost, scan ? scan.brokenImgHosts : []);
        const triggered = (brokenCnt >= 2) || (failedInfo.totalThirdPartyFails >= 2) || (failedInfo.criticalFailed >= 1 && brokenCnt >= 1);
        if (!triggered) return;
        if (!failedInfo.list.length && !(scan && scan.slowSubresources && scan.slowSubresources.length)) return;

        incompleteHostCooldown.set(pageHost, now);
        if (incompleteHostCooldown.size > 200) {
          for (const [k, ts] of incompleteHostCooldown.entries()) {
            if (now - ts > INCOMPLETE_COOLDOWN_MS) incompleteHostCooldown.delete(k);
          }
        }
        const data = await chrome.storage.local.get(["settings", "pending"]);
        const settings = { ...DEFAULTS, ...(data.settings || {}) };
        const pending = Array.isArray(data.pending) ? data.pending : [];
        pending.unshift({
          kind: "incomplete_broken_assets",
          symptom_kind: "incomplete_broken_assets",
          ts: now,
          host: baseRecord.host,
          pageKey: baseRecord.pageKey || null,
          url: truncateUrl(pageUrl, settings.urlMaxLen || 200),
          ok: true,
          loadMs: baseRecord.loadMs,
          load_ms: baseRecord.loadMs,
          duration_ms: baseRecord.loadMs || baseRecord.domInteractiveMs || null,
          ttfbMs: baseRecord.ttfbMs != null ? baseRecord.ttfbMs : null,
          ttfb_ms: baseRecord.ttfbMs != null ? baseRecord.ttfbMs : null,
          domInteractiveMs: baseRecord.domInteractiveMs != null ? baseRecord.domInteractiveMs : null,
          dom_interactive_ms: baseRecord.domInteractiveMs != null ? baseRecord.domInteractiveMs : null,
          level: "anomaly",
          reasons: ["incomplete_broken_assets"],
          reason: "incomplete_broken_assets",
          slow_subresources: (scan && Array.isArray(scan.slowSubresources)) ? scan.slowSubresources.slice(0, 3) : (baseRecord.slowSubresources || []).slice(0, 3),
          failed_subresources: failedInfo.list,
          broken_img_count: brokenCnt,
          error: null
        });
        while (pending.length > settings.maxPendingUploads) pending.pop();
        await chrome.storage.local.set({ pending });
        if (settings.autoUpload && hasUploadTarget(settings)) {
          scheduleFlush(0.5);
        }
      } catch {}
    });
  }, 1500);
}

const skipUrl = (u) => !u || u.startsWith("chrome") || u.startsWith("edge") || u.startsWith("about:");

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0 || skipUrl(details.url)) return;
  if (details.documentLifecycle && details.documentLifecycle !== "active") return;
  tabSubresFailures.delete(details.tabId);
  markStart(details.tabId, details.url);
});

chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId !== 0 || skipUrl(details.url)) return;
  enqueue(async () => {
    const started = await takeStart(details.tabId);
    const record = {
      ts: Date.now(),
      url: truncateUrl(details.url),
      host: hostOf(details.url),
      pageKey: pageKeyOf(details.url),
      ok: false,
      error: details.error || "navigation_error",
      loadMs: started ? Date.now() - started.start : null,
      source: "webNavigation.error"
    };
    await processRecord(record, details.tabId);
  });
});

chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId !== 0 || skipUrl(details.url)) return;
  if (details.documentLifecycle && details.documentLifecycle !== "active") return;
  enqueue(async () => {
    await takeStart(details.tabId);
    let timing = null;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: details.tabId },
        func: collectTimingOnce
      });
      timing = results?.[0]?.result || null;
    } catch (e) {
      timing = { ok: false, error: String(e && e.message ? e.message : e) };
    }
    const rec = buildRecord(details.url, timing);
    const rep = await processRecord(rec, details.tabId);
    if (!rep?.reported && rec.ok) {
      scheduleIncompleteSettleCheck(details.tabId, details.url, rec);
    }
  });
});

function collectTimingOnce() {
  try {
    const nav = performance.getEntriesByType("navigation")[0];
    if (!nav) {
      const t = performance.timing;
      if (!t || !t.navigationStart) return { ok: false, error: "no_navigation_timing" };
      const loadMs = t.loadEventEnd > 0 ? t.loadEventEnd - t.navigationStart : null;
      return {
        ok: loadMs != null && loadMs >= 0,
        loadMs,
        domInteractiveMs: t.domInteractive > 0 ? t.domInteractive - t.navigationStart : null,
        dclMs: t.domContentLoadedEventEnd > 0 ? t.domContentLoadedEventEnd - t.navigationStart : null,
        ttfbMs: t.responseStart > 0 ? t.responseStart - t.navigationStart : null,
        dnsMs: t.domainLookupEnd - t.domainLookupStart,
        tcpMs: t.connectEnd - t.connectStart,
        tlsMs: t.secureConnectionStart > 0 ? t.connectEnd - t.secureConnectionStart : 0,
        lastResourceEndMs: null,
        transferBytes: null,
        resourceCount: null,
        navType: null,
        api: "timing"
      };
    }
    const resources = performance.getEntriesByType("resource");
    let lastResourceEnd = 0;
    let transferBytes = typeof nav.transferSize === "number" ? nav.transferSize : 0;
    const mainHost = (location.hostname || "").toLowerCase();
    const isLoc = (h) => !h || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "10.10.10.1" || h.startsWith("10.10.10.") || h.startsWith("192.168.");
    const slowMap = new Map();
    for (const r of resources) {
      if (r.responseEnd > lastResourceEnd) lastResourceEnd = r.responseEnd;
      if (typeof r.transferSize === "number") transferBytes += r.transferSize;
      if (r.name && /^https?:\/\//i.test(r.name)) {
        const dur = Math.round(Number(r.duration) || 0);
        if (dur >= 500) {
          try {
            const rh = new URL(r.name).hostname.toLowerCase();
            if (rh && rh !== mainHost && !isLoc(rh)) {
              const prev = slowMap.get(rh);
              if (!prev || dur > prev.duration_ms) {
                slowMap.set(rh, { host: rh, duration_ms: dur, initiator_type: String(r.initiatorType || "other").slice(0, 24) });
              }
            }
          } catch {}
        }
      }
    }
    const slowSubresources = Array.from(slowMap.values()).sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 3);
    const brokenMap = new Map();
    let brokenImgCount = 0;
    const imgs = document.images || [];
    for (let i = 0; i < imgs.length && i < 300; i++) {
      const img = imgs[i];
      if (!img || !img.complete || img.naturalWidth !== 0) continue;
      const src = img.currentSrc || img.getAttribute("src") || "";
      if (!src || !/^https?:\/\//i.test(src)) continue;
      brokenImgCount += 1;
      try {
        const ih = new URL(src).hostname.toLowerCase();
        if (ih && !isLoc(ih)) brokenMap.set(ih, (brokenMap.get(ih) || 0) + 1);
      } catch {}
    }
    const brokenImgHosts = Array.from(brokenMap.entries()).map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count).slice(0, 3);
    const start = typeof nav.startTime === "number" ? nav.startTime : 0;
    const loadMs = nav.loadEventEnd > 0 ? (nav.loadEventEnd - start) : (nav.duration || null);
    return {
      ok: loadMs != null && loadMs >= 0,
      loadMs: loadMs != null ? Math.round(loadMs) : null,
      domInteractiveMs: nav.domInteractive > 0 ? Math.round(nav.domInteractive - start) : null,
      dclMs: nav.domContentLoadedEventEnd > 0 ? Math.round(nav.domContentLoadedEventEnd - start) : null,
      ttfbMs: nav.responseStart > 0 ? Math.round(nav.responseStart - start) : null,
      dnsMs: Math.round(Math.max(0, nav.domainLookupEnd - nav.domainLookupStart)),
      tcpMs: Math.round(Math.max(0, nav.connectEnd - nav.connectStart)),
      tlsMs: nav.secureConnectionStart > 0 ? Math.round(Math.max(0, nav.connectEnd - nav.secureConnectionStart)) : 0,
      lastResourceEndMs: lastResourceEnd > 0 ? Math.round(lastResourceEnd) : null,
      transferBytes: transferBytes || null,
      resourceCount: resources.length,
      navType: nav.type || null,
      navTransferSize: typeof nav.transferSize === "number" ? nav.transferSize : null,
      navEncodedBodySize: typeof nav.encodedBodySize === "number" ? nav.encodedBodySize : null,
      deliveryType: nav.deliveryType || null,
      responseStatus: typeof nav.responseStatus === "number" ? nav.responseStatus : null,
      redirectMs: nav.redirectEnd > nav.redirectStart ? Math.round(nav.redirectEnd - nav.redirectStart) : 0,
      slowSubresources,
      brokenImgCount,
      brokenImgHosts,
      api: "navigation"
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

function buildRecord(url, timing) {
  timing = timing || { ok: false, error: "no_timing" };
  return {
    ts: Date.now(),
    url: truncateUrl(url),
    host: hostOf(url),
    pageKey: pageKeyOf(url),
    ok: !!timing.ok,
    error: timing.ok ? null : (timing.error || "timing_failed"),
    loadMs: timing.loadMs != null ? timing.loadMs : null,
    domInteractiveMs: timing.domInteractiveMs != null ? timing.domInteractiveMs : null,
    dclMs: timing.dclMs != null ? timing.dclMs : null,
    ttfbMs: timing.ttfbMs != null ? timing.ttfbMs : null,
    dnsMs: timing.dnsMs != null ? timing.dnsMs : null,
    tcpMs: timing.tcpMs != null ? timing.tcpMs : null,
    tlsMs: timing.tlsMs != null ? timing.tlsMs : null,
    lastResourceEndMs: timing.lastResourceEndMs != null ? timing.lastResourceEndMs : null,
    transferBytes: timing.transferBytes != null ? timing.transferBytes : null,
    resourceCount: timing.resourceCount != null ? timing.resourceCount : null,
    slowSubresources: Array.isArray(timing.slowSubresources) ? timing.slowSubresources.slice(0, 3) : [],
    brokenImgCount: Number(timing.brokenImgCount) || 0,
    brokenImgHosts: Array.isArray(timing.brokenImgHosts) ? timing.brokenImgHosts.slice(0, 3) : [],
    cache: cacheClassOf(timing),
    source: timing.api || "performance"
  };
}

function sensLimit(ref, settings) {
  return ref + Math.max(ref * settings.sensRelFrac, settings.sensAbsMs);
}

function judge(record, ctx, settings) {
  const out = { anomaly: false, level: "ok", own: "unknown", wiki: "unmeasured", fast: "unknown",
                prev: "none", best: "unknown", bestScope: null,
                baselineMs: null, fastMs: null, bestMs: null, prevMs: null, prevCache: null,
                wikiRefMs: null, reason: null, reasons: [], cacheChanged: false, streak: 0 };
  const { samples, pages, wikiHosts } = ctx;
  out.wikiRefMs = wikiRefOf(wikiHosts, settings);

  if (!record.ok || record.loadMs == null) {
    out.reason = record.ok ? "timing_unavailable" : (record.error || "failed");
    if (record.source === "performance") { out.level = "ok"; out.reason = "unreadable"; }
    else { out.anomaly = true; out.level = "failed"; out.reasons.push("failed"); }
    return out;
  }

  const cur = record.loadMs;
  const cls = record.cache || "unknown";
  const hostList = Array.isArray(samples[record.host]) ? samples[record.host] : [];

  if (out.wikiRefMs != null) {
    const limit = Math.max(out.wikiRefMs * settings.wikiRatio, out.wikiRefMs + settings.wikiMarginMs);
    out.wiki = cur <= limit ? "instant" : "slower";
  }

  const all = msList(hostList);
  if (all.length >= settings.minSamplesForBaseline) {
    const base = median(all);
    out.baselineMs = Math.round(base);
    const fast = percentile(all, settings.fastPercentile);
    out.fastMs = Math.round(fast);
    const threshold = Math.max(base * settings.slowRatio, base + settings.slowMarginMs);
    out.own = base > 0 && cur > threshold ? "slow" : "normal";
    const fastLimit = Math.max(fast * settings.slowRatio, fast + settings.wikiMarginMs);
    out.fast = cur <= fastLimit ? "near" : "above";
  }

  let pageList = record.pageKey && Array.isArray(pages[record.pageKey]) ? pages[record.pageKey] : [];
  if (!pageList.length && record.pageKey && hostList.length && !Object.keys(pages).some((k) => k.startsWith(record.host + "/"))) {
    pageList = hostList;
  }
  const prevEntry = pageList.length ? pageList[pageList.length - 1] : (!record.pageKey && hostList.length ? hostList[hostList.length - 1] : null);
  if (prevEntry != null) {
    const pm = sm(prevEntry);
    out.prevMs = pm;
    out.prevCache = sc(prevEntry);
    out.cacheChanged = out.prevCache !== "unknown" && cls !== "unknown" && out.prevCache !== cls;
    if (cur > sensLimit(pm, settings)) out.prev = "slower";
    else if (pm > sensLimit(cur, settings)) out.prev = "faster";
    else out.prev = "similar";
  }

  let pool = null, scope = null;
  if (pageList.length >= settings.minForBest) { pool = pageList; scope = "page"; }
  else if (!record.pageKey && hostList.length >= settings.minForBest) { pool = hostList; scope = "host"; }
  if (pool) {
    const same = pool.filter((x) => sc(x) === cls).map(sm);
    const use = same.length >= settings.minForBest ? same : msList(pool);
    const best = Math.min(...use);
    out.bestMs = Math.round(best);
    out.bestScope = scope;
    out.best = cur > sensLimit(best, settings) ? "slower" : "near";
  }

  const ttfbMs = typeof record.ttfbMs === "number" ? record.ttfbMs : null;
  const domIntMs = typeof record.domInteractiveMs === "number" ? record.domInteractiveMs : (typeof record.dclMs === "number" ? record.dclMs : null);
  const netSlow = ttfbMs != null && ttfbMs >= (settings.ttfbSlowMs || 1000);
  const renderNetSlow = domIntMs != null && domIntMs >= (settings.domInteractiveSlowMs || 2200) && ttfbMs != null && ttfbMs >= (settings.domNetMinTtfbMs || 600);
  const renderOnlyFastNet = ttfbMs != null && ttfbMs < (settings.domNetMinTtfbMs || 600);

  const wide = !renderOnlyFastNet && out.own === "slow";
  const hard = !renderOnlyFastNet && ttfbMs == null && settings.useHardSlow && cur >= settings.hardSlowMs;
  const sens = !renderOnlyFastNet && (out.prev === "slower" || out.best === "slower");
  if (netSlow) out.reasons.push("ttfb_slow");
  if (renderNetSlow) out.reasons.push("dom_interactive_slow");
  if (hard) out.reasons.push("hard_limit");
  if (wide) out.reasons.push("slower_than_own");
  if (out.prev === "slower") out.reasons.push("slower_than_prev");
  if (out.best === "slower") out.reasons.push("slower_than_best");

  if (netSlow || renderNetSlow || hard || wide) {
    out.anomaly = true; out.level = "anomaly";
  } else if (sens) {
    const streak = (ctx.prevAbnormal && ctx.prevAbnormal[record.pageKey || record.host]) || 0;
    out.streak = streak + 1;
    if (out.streak === settings.escalateAfter) { out.anomaly = true; out.level = "anomaly"; out.reasons.push("repeated_slowdown"); }
    else out.level = "watch";
  }
  out.reason = out.reasons[0] || null;
  return out;
}

async function processRecord(record, tabId) {
  const data = await chrome.storage.local.get(["settings", "records", "samples", "pending", "wikiHosts", "hostSeen", "pages", "streaks"]);
  const settings = { ...DEFAULTS, ...(data.settings || {}) };
  const records = Array.isArray(data.records) ? data.records : [];
  const samples = data.samples && typeof data.samples === "object" ? data.samples : {};
  const pending = Array.isArray(data.pending) ? data.pending : [];
  const wikiHosts = data.wikiHosts && typeof data.wikiHosts === "object" ? data.wikiHosts : {};
  const hostSeen = data.hostSeen && typeof data.hostSeen === "object" ? data.hostSeen : {};
  const pages = data.pages && typeof data.pages === "object" ? data.pages : {};
  const streaks = data.streaks && typeof data.streaks === "object" ? data.streaks : {};

  const j = judge(record, { samples, pages, wikiHosts, prevAbnormal: streaks }, settings);
  const enriched = {
    ...record,
    anomaly: j.anomaly,
    reason: j.reason,
    own: j.own,
    wiki: j.wiki,
    fast: j.fast,
    level: j.level,
    prev: j.prev,
    prevMs: j.prevMs,
    prevCache: j.prevCache,
    cacheChanged: j.cacheChanged,
    best: j.best,
    bestMs: j.bestMs,
    bestScope: j.bestScope,
    reasons: j.reasons,
    streak: j.streak,
    baselineMs: j.baselineMs,
    fastMs: j.fastMs,
    wikiRefMs: j.wikiRefMs
  };

  if (record.ok && record.loadMs != null && record.host) {
    const entry = { m: record.loadMs, c: record.cache || "unknown" };
    const list = Array.isArray(samples[record.host]) ? samples[record.host] : [];
    list.push(entry);
    while (list.length > settings.maxSamplesPerHost) list.shift();
    samples[record.host] = list;
    hostSeen[record.host] = record.ts;

    if (record.pageKey) {
      const pl = Array.isArray(pages[record.pageKey]) ? pages[record.pageKey] : [];
      pl.push(entry);
      while (pl.length > settings.maxSamplesPerPage) pl.shift();
      pages[record.pageKey] = pl;
      const pks = Object.keys(pages);
      if (pks.length > settings.maxPages) {
        pks.sort((x, y) => (hostSeen[x.split("/")[0]] || 0) - (hostSeen[y.split("/")[0]] || 0));
        for (const k of pks.slice(0, pks.length - settings.maxPages)) delete pages[k];
      }
    }

    const sk = record.pageKey || record.host;
    if (j.level === "watch" || j.streak) streaks[sk] = j.streak;
    else delete streaks[sk];

    if (isWikiHost(record.host)) {
      const w = wikiHosts[record.host] && Array.isArray(wikiHosts[record.host].s) ? wikiHosts[record.host] : { s: [], t: 0 };
      w.s.push(record.loadMs);
      while (w.s.length > settings.maxSamplesPerHost) w.s.shift();
      w.t = record.ts;
      wikiHosts[record.host] = w;
    }

    const hosts = Object.keys(samples);
    if (hosts.length > settings.maxHosts) {
      hosts.sort((a, b) => (hostSeen[a] || 0) - (hostSeen[b] || 0));
      for (const h of hosts.slice(0, hosts.length - settings.maxHosts)) {
        delete samples[h];
        delete hostSeen[h];
      }
    }
  }

  records.unshift(enriched);
  while (records.length > settings.maxLocalRecords) records.pop();

  const patch = { records, samples, wikiHosts, hostSeen, pages, streaks };

  const failedInfo = mergeFailedSubresources(tabId, enriched.host, enriched.brokenImgHosts);
  const symptomKind = classifySymptomKind(enriched, failedInfo);
  let reported = false;
  if (j.anomaly && !isIgnoredLocalHost(enriched.host)) {
    reported = true;
    pending.unshift({
      kind: enriched.ok === false ? "nav_error" : "auto_slow",
      symptom_kind: symptomKind || (enriched.ok === false ? "stuck_loading" : "auto_slow"),
      slow_subresources: Array.isArray(enriched.slowSubresources) ? enriched.slowSubresources.slice(0, 3) : [],
      failed_subresources: failedInfo.list,
      broken_img_count: Number(enriched.brokenImgCount) || 0,
      ts: enriched.ts,
      host: enriched.host,
      pageKey: enriched.pageKey || null,
      url: enriched.url,
      ok: enriched.ok,
      loadMs: enriched.loadMs,
      load_ms: enriched.loadMs,
      duration_ms: enriched.loadMs || enriched.domInteractiveMs || null,
      ttfbMs: enriched.ttfbMs != null ? enriched.ttfbMs : null,
      ttfb_ms: enriched.ttfbMs != null ? enriched.ttfbMs : null,
      domInteractiveMs: enriched.domInteractiveMs != null ? enriched.domInteractiveMs : null,
      dom_interactive_ms: enriched.domInteractiveMs != null ? enriched.domInteractiveMs : null,
      dclMs: enriched.dclMs != null ? enriched.dclMs : null,
      baselineMs: enriched.baselineMs,
      prevMs: enriched.prevMs,
      bestMs: enriched.bestMs,
      cache: enriched.cache || null,
      level: enriched.level || null,
      reasons: enriched.reasons,
      reason: enriched.reason,
      error: enriched.error || null
    });
    while (pending.length > settings.maxPendingUploads) pending.pop();
    patch.pending = pending;
  }

  await chrome.storage.local.set(patch);

  if (j.anomaly && !isIgnoredLocalHost(enriched.host) && settings.autoUpload && hasUploadTarget(settings)) {
    scheduleFlush(0.5);
  }
  return { reported };
}

/* ========== 路由器通信 / 在线探测 / 热点离线补传 ========== */

function normalizeBase(url) {
  if (!url || typeof url !== "string") return "";
  let u = url.trim().replace(/\/+$/, "");
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  try {
    const parsed = new URL(u);
    // 只允许 http(s) 到主机，不要 path 里乱塞
    return parsed.origin;
  } catch {
    return "";
  }
}

function endpointFromLegacyUploadUrl(uploadUrl) {
  if (!uploadUrl) return null;
  try {
    const u = new URL(uploadUrl);
    return { base: u.origin, postUrl: uploadUrl, pingUrl: null };
  } catch {
    return null;
  }
}

function candidateList(settings) {
  const list = [];
  const push = (b) => {
    const n = normalizeBase(b);
    if (n && !list.includes(n)) list.push(n);
  };
  push(settings.routerBaseUrl);
  if (Array.isArray(settings.candidateBases)) {
    for (const c of settings.candidateBases) push(c);
  }
  return list;
}

function hasUploadTarget(settings) {
  return !!(settings.uploadUrl || settings.routerBaseUrl || (settings.candidateBases && settings.candidateBases.length) || settings.uploadToken);
}

function authHeaders(settings) {
  const h = { "content-type": "application/json" };
  if (settings.uploadToken) {
    h["x-c2000-ultra-token"] = settings.uploadToken;
    h["authorization"] = "Bearer " + settings.uploadToken;
  }
  return h;
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, cache: "no-store" });
  } finally {
    clearTimeout(t);
  }
}

async function pingBase(base, settings) {
  const tok = encodeURIComponent(settings.uploadToken || "");
  const url = base.replace(/\/+$/, "") + "/cgi-bin/c2000_ultra_page_load?op=ping" + (tok ? ("&token=" + tok) : "");
  try {
    const res = await fetchWithTimeout(url, {
      method: "GET",
      headers: authHeaders(settings)
    }, settings.pingTimeoutMs || 1500);
    if (!res.ok) return { ok: false, base, reason: "http_" + res.status };
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true || data.service !== "c2000_ultra_page_load") {
      return { ok: false, base, reason: "bad_body" };
    }
    return { ok: true, base, pingUrl: url };
  } catch (e) {
    return { ok: false, base, reason: (e && e.name === "AbortError") ? "timeout" : "network" };
  }
}

/**
 * 判断路由器接收端是否可达。
 * - 热点 / 不在家：ping 失败 → offline，不发、不狂重试
 * - 成功时记住当前可用的 base，写回 settings.routerBaseUrl（可改）
 */
async function findOnlineRouter(settings) {
  const legacy = endpointFromLegacyUploadUrl(settings.uploadUrl);
  if (legacy && settings.uploadUrl && !settings.routerBaseUrl) {
    // 旧的整段 uploadUrl：只做一次 POST 可达性试探，没有 ping 就当作 online 交给 flush 处理
    return { online: true, mode: "legacy", postUrl: legacy.postUrl, base: legacy.base };
  }
  const bases = candidateList(settings);
  if (!bases.length) return { online: false, reason: "no_base" };
  for (const base of bases) {
    const p = await pingBase(base, settings);
    if (p.ok) return { online: true, mode: "cgi", base: p.base, postUrl: p.base + "/cgi-bin/c2000_ultra_page_load" };
  }
  return { online: false, reason: "unreachable", tried: bases };
}

async function setRouterState(patch) {
  const cur = await chrome.storage.local.get("routerState");
  const next = { ...(cur.routerState || {}), ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ routerState: next });
  return next;
}

function scheduleFlush(delaySec) {
  const when = Date.now() + Math.max(0.2, delaySec) * 1000;
  chrome.alarms.create("flushPending", { when });
}

function scheduleOfflineRetry(settings) {
  const mins = Math.max(5, settings.offlineRetryMinutes || 15);
  chrome.alarms.create("flushPending", { delayInMinutes: mins });
}

async function flushPendingOnce() {
  const data = await chrome.storage.local.get(["settings", "pending", "routerState"]);
  const settings = { ...DEFAULTS, ...(data.settings || {}) };
  const pending = Array.isArray(data.pending) ? data.pending : [];
  if (!settings.autoUpload || !pending.length) return { skipped: true, reason: "nothing" };
  if (!hasUploadTarget(settings)) return { skipped: true, reason: "no_target" };

  // 先轻量判断在不在线；不在线（含手机热点）只留本地，稀疏再试
  const found = await findOnlineRouter(settings);
  if (!found.online) {
    await setRouterState({ online: false, reason: found.reason || "offline", lastError: found.reason || "offline" });
    scheduleOfflineRetry(settings);
    return { skipped: true, reason: "offline", detail: found };
  }

  await setRouterState({ online: true, base: found.base || null, lastError: null });

  // 若发现了可用 base，且和设置里不同，记住它（不写死；设置页仍可改）
  if (found.mode === "cgi" && found.base && found.base !== normalizeBase(settings.routerBaseUrl)) {
    const nextSettings = { ...settings, routerBaseUrl: found.base };
    const cands = candidateList(nextSettings);
    if (!cands.includes(found.base)) cands.unshift(found.base);
    nextSettings.candidateBases = cands.slice(0, 8);
    await chrome.storage.local.set({ settings: nextSettings });
    settings.routerBaseUrl = found.base;
    settings.candidateBases = nextSettings.candidateBases;
  }

  const batch = pending.slice(0, settings.flushBatchSize || 10);
  const postUrl = found.postUrl;
  try {
    const res = await fetchWithTimeout(postUrl, {
      method: "POST",
      headers: authHeaders(settings),
      body: JSON.stringify({ source: "page-load-monitor", token: settings.uploadToken || "", items: batch })
    }, settings.flushTimeoutMs || 4000);
    if (!res.ok) {
      await setRouterState({ online: false, lastError: "http_" + res.status });
      scheduleOfflineRetry(settings);
      return { ok: false, reason: "http_" + res.status };
    }
    // 成功：去掉已发送的那一段（按引用相等的前缀）
    const left = pending.slice(batch.length);
    await chrome.storage.local.set({ pending: left });
    await setRouterState({ online: true, lastFlushAt: Date.now(), lastFlushCount: batch.length, lastError: null, failStreak: 0 });
    if (left.length) scheduleFlush(2); // 还有剩余就再发一小批，避免一次打爆
    return { ok: true, sent: batch.length, left: left.length };
  } catch (e) {
    const reason = (e && e.name === "AbortError") ? "timeout" : "network";
    const failStreak = ((data.routerState && data.routerState.failStreak) || 0) + 1;
    await setRouterState({ online: false, lastError: reason, failStreak });
    // 失败就停，按离线间隔再试，不刷屏
    scheduleOfflineRetry(settings);
    return { ok: false, reason };
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "flushPending") return;
  await flushPendingOnce();
});

// 安装/启动时载入 config.defaults.json（可配置，不是唯一写死值），并安排一次温和检查
async function bootstrapDefaults() {
  const data = await chrome.storage.local.get("settings");
  let settings = { ...DEFAULTS, ...(data.settings || {}) };
  let changed = false;
  try {
    const res = await fetch(chrome.runtime.getURL("config.defaults.json"));
    if (res.ok) {
      const conf = await res.json();
      if (!settings.routerBaseUrl && conf.routerBaseUrl) {
        settings.routerBaseUrl = conf.routerBaseUrl;
        changed = true;
      }
      if ((!settings.candidateBases || !settings.candidateBases.length) && Array.isArray(conf.candidateBases)) {
        settings.candidateBases = conf.candidateBases;
        changed = true;
      }
      if (!settings.uploadToken && conf.uploadToken) {
        settings.uploadToken = conf.uploadToken;
        changed = true;
      }
      if (data.settings == null && conf.autoUpload != null) {
        settings.autoUpload = !!conf.autoUpload;
        changed = true;
      }
    }
  } catch {}
  if (changed) await chrome.storage.local.set({ settings });
  if (settings.autoUpload && hasUploadTarget(settings)) {
    // 启动后稍等再 ping，避免装上就刷
    scheduleFlush(5);
  }
}
chrome.runtime.onInstalled.addListener(() => { bootstrapDefaults(); });
chrome.runtime.onStartup.addListener(() => { bootstrapDefaults(); });
bootstrapDefaults();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "getStatus") {
    chrome.storage.local.get(["records", "pending", "settings", "samples", "wikiHosts", "routerState"]).then((data) => {
      const settings = { ...DEFAULTS, ...(data.settings || {}) };
      sendResponse({
        records: data.records || [],
        pending: data.pending || [],
        settings,
        sampleHosts: Object.keys(data.samples || {}).length,
        wikiRefMs: wikiRefOf(data.wikiHosts || {}, settings),
        wikiSampleCount: wikiSamples(data.wikiHosts || {}).length,
        routerState: data.routerState || null
      });
    }).catch((e) => sendResponse({ records: [], pending: [], settings: DEFAULTS, routerState: null, error: String(e) }));
    return true;
  }
  if (msg?.type === "saveSettings") {
    chrome.storage.local.get("settings").then(async (data) => {
      const next = { ...DEFAULTS, ...(data.settings || {}), ...(msg.settings || {}) };
      if (typeof next.routerBaseUrl === "string") next.routerBaseUrl = normalizeBase(next.routerBaseUrl);
      if (typeof next.candidateBases === "string") {
        next.candidateBases = next.candidateBases.split(/[\s,]+/).map(normalizeBase).filter(Boolean);
      } else if (Array.isArray(next.candidateBases)) {
        next.candidateBases = next.candidateBases.map(normalizeBase).filter(Boolean);
      }
      await chrome.storage.local.set({ settings: next });
      sendResponse({ ok: true, settings: next });
      if (next.autoUpload && hasUploadTarget(next)) scheduleFlush(1);
    });
    return true;
  }
  if (msg?.type === "clearRecords") {
    chrome.storage.local.set({ records: [], pending: [], samples: {}, wikiHosts: {}, hostSeen: {}, pages: {}, streaks: {} }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "pingRouter") {
    (async () => {
      const data = await chrome.storage.local.get("settings");
      const settings = { ...DEFAULTS, ...(data.settings || {}) };
      try { const found = await findOnlineRouter(settings); await setRouterState({ online: !!found.online, base: found.base || null, lastError: found.online ? null : (found.reason || "offline") }); sendResponse(found); } catch (e) { sendResponse({ online: false, reason: String(e) }); }
    })();
    return true;
  }
  if (msg?.type === "flushNow") {
    flushPendingOnce().then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg?.type === "setAutoUpload") {
    chrome.storage.local.get("settings").then(async (data) => {
      const next = { ...DEFAULTS, ...(data.settings || {}), autoUpload: !!msg.enabled };
      await chrome.storage.local.set({ settings: next });
      sendResponse({ ok: true, autoUpload: next.autoUpload });
    });
    return true;
  }
  if (msg?.type === "manualReportSlow") {
    (async () => {
      try {
        const data = await chrome.storage.local.get("settings");
        const settings = { ...DEFAULTS, ...(data.settings || {}) };
        const url = typeof msg.url === "string" ? msg.url : "";
        const host = (typeof msg.host === "string" && msg.host) ? msg.host : hostOf(url);
        if (!host) {
          sendResponse({ ok: false, error: "当前标签页不是可排查的网页" });
          return;
        }
        if (isIgnoredLocalHost(host)) {
          sendResponse({ ok: false, error: "本地管理页无需上报给外网代理排查" });
          return;
        }
        const found = await findOnlineRouter(settings);
        if (!found.online) {
          await setRouterState({ online: false, lastError: found.reason || "offline" });
          sendResponse({ ok: false, error: "未连上 C2000 Ultra（10.10.10.1），请确认在家庭局域网内" });
          return;
        }
        await setRouterState({ online: true, base: found.base || null, lastError: null });
        let liveScan = null;
        let activeTabId = null;
        try {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const atab = tabs && tabs[0];
          if (atab && typeof atab.id === "number" && atab.id >= 0) {
            activeTabId = atab.id;
            const res = await chrome.scripting.executeScript({ target: { tabId: atab.id }, func: scanPageSubresourcesOnce });
            liveScan = res?.[0]?.result || null;
          }
        } catch {}
        const ttfbVal = typeof msg.ttfbMs === "number" ? msg.ttfbMs : (liveScan && typeof liveScan.ttfbMs === "number" ? liveScan.ttfbMs : null);
        const loadVal = typeof msg.loadMs === "number" ? msg.loadMs : (liveScan && typeof liveScan.loadMs === "number" ? liveScan.loadMs : null);
        const domVal = typeof msg.domInteractiveMs === "number" ? msg.domInteractiveMs : (liveScan && typeof liveScan.domInteractiveMs === "number" ? liveScan.domInteractiveMs : null);
        const slowSubs = (liveScan && Array.isArray(liveScan.slowSubresources)) ? liveScan.slowSubresources.slice(0, 3) : [];
        const brokenCnt = (liveScan && Number(liveScan.brokenImgCount)) || 0;
        const failedInfo = mergeFailedSubresources(activeTabId, host, liveScan ? liveScan.brokenImgHosts : []);
        const inferredSym = classifySymptomKind({ ok: true, ttfbMs: ttfbVal, loadMs: loadVal, domInteractiveMs: domVal, slowSubresources: slowSubs, brokenImgCount: brokenCnt }, failedInfo);
        const item = {
          kind: "manual_slow",
          symptom_kind: inferredSym || "manual_slow",
          ts: Date.now(),
          host,
          url: truncateUrl(url, settings.urlMaxLen || 200),
          ok: true,
          ttfbMs: ttfbVal,
          loadMs: loadVal,
          domInteractiveMs: domVal,
          slow_subresources: slowSubs,
          failed_subresources: failedInfo.list,
          broken_img_count: brokenCnt,
          level: "manual",
          reason: "user_manual_slow",
          note: typeof msg.note === "string" ? msg.note.slice(0, 140) : "用户手动点击「我觉得慢」"
        };
        const res = await fetchWithTimeout(found.postUrl, {
          method: "POST",
          headers: authHeaders(settings),
          body: JSON.stringify({ source: "page-load-monitor", token: settings.uploadToken || "", items: [item] })
        }, settings.flushTimeoutMs || 4000);
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body.ok) {
          sendResponse({ ok: false, error: body.error || ("HTTP " + res.status) });
          return;
        }
        sendResponse({ ok: true, host: body.host || host, group: body.group || "Proxies", queued: !!body.queued, ticket_id: body.ticket_id || null, status: body.status || "queued", reported_at: body.reported_at || null, reported_iso: body.reported_iso || null, eta_ts: body.eta_ts || null, eta_text: body.eta_text || null });
      } catch (e) {
        sendResponse({ ok: false, error: (e && e.name === "AbortError") ? "请求路由器超时" : "网络请求失败" });
      }
    })();
    return true;
  }
  if (msg?.type === "getTicketStatus" && msg.ticket_id) {
    (async () => {
      try {
        const data = await chrome.storage.local.get("settings");
        const settings = { ...DEFAULTS, ...(data.settings || {}) };
        const found = await findOnlineRouter(settings);
        if (!found.online) { sendResponse({ ok: false, error: "offline" }); return; }
        const url = found.postUrl + "?ticket=" + encodeURIComponent(String(msg.ticket_id));
        const res = await fetchWithTimeout(url, { method: "GET", headers: authHeaders(settings) }, 3500);
        const body = await res.json().catch(() => ({}));
        sendResponse(body && body.ok ? body : { ok: false, error: body.error || ("HTTP " + res.status) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
  if (msg?.type === "getRecentTickets") {
    (async () => {
      try {
        const data = await chrome.storage.local.get("settings");
        const settings = { ...DEFAULTS, ...(data.settings || {}) };
        const found = await findOnlineRouter(settings);
        if (!found.online) { sendResponse({ ok: false, error: "offline" }); return; }
        const lim = Number(msg.limit) || 5;
        const url = found.postUrl + "?recent=" + encodeURIComponent(String(lim));
        const res = await fetchWithTimeout(url, { method: "GET", headers: authHeaders(settings) }, 3500);
        const body = await res.json().catch(() => ({}));
        sendResponse(body && body.ok ? body : { ok: false, error: body.error || ("HTTP " + res.status) });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
});
