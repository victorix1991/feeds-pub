// FongMi / TVBox 客户端 JS 爬虫（QuickJS T3 格式，由 __jsEvalReturn() 导出方法）。
// 数据源：静态 douban/bundle.json（由 douban_gen.py 生成，不改格式），客户端在本脚本里拆 bundle：
//   home        -> bundle.home {class, filters, list}
//   homeVod     -> {list: bundle.home.list}
//   category(tid, pg) -> bundle.c[tid + "_" + pg]，缺失回落到空页
// 不依赖 Worker /douban、不依赖外部模块，只用引擎注入的 req(url)。

var DOUBAN_BUNDLE_URL = "https://cdn.jsdelivr.net/gh/victorix1991/feeds-pub@main/douban/bundle.json";
var _doubanCache = { url: null, data: null };
var _doubanExt = null;

// ext 可传 bundle 完整 URL（字符串），或 {bundle: "..."}；否则用静态 jsDelivr 地址。
// ext 由 init(cfg) 传入，也兼容引擎注入的全局 ext。
function _doubanBundleUrl() {
  var e = _doubanExt;
  if (!e && typeof ext !== "undefined") e = ext;
  if (e) {
    if (typeof e === "string" && /^https?:\/\//i.test(e)) return e;
    if (typeof e === "object" && typeof e.bundle === "string" && e.bundle) return e.bundle;
  }
  return DOUBAN_BUNDLE_URL;
}

function _doubanLoad() {
  var url = _doubanBundleUrl();
  if (_doubanCache.data && _doubanCache.url === url) return _doubanCache.data;
  // FongMi 注入的 req 返回 {content: "..."}，部分引擎直接返回字符串，两者都兼容。
  var resp = req(url);
  var text = typeof resp === "string" ? resp : (resp && typeof resp.content === "string" ? resp.content : "");
  var data = null;
  try { data = JSON.parse(text || "{}"); } catch (e) { data = null; }
  if (!data || typeof data !== "object") data = {};
  _doubanCache.url = url;
  _doubanCache.data = data;
  return data;
}

function _doubanEmptyPage(pg) {
  var n = Number(pg);
  if (!isFinite(n) || n < 1) n = 1;
  return { page: n, pagecount: 1, limit: 30, total: 0, list: [] };
}

function doubanHome() {
  var b = _doubanLoad();
  var h = b.home && typeof b.home === "object" ? b.home : {};
  return JSON.stringify({
    class: Array.isArray(h.class) ? h.class : [],
    filters: h.filters && typeof h.filters === "object" ? h.filters : {},
    list: Array.isArray(h.list) ? h.list : []
  });
}

function doubanHomeVod() {
  var b = _doubanLoad();
  var h = b.home && typeof b.home === "object" ? b.home : {};
  return JSON.stringify({ list: Array.isArray(h.list) ? h.list : [] });
}

function doubanCategory(tid, pg) {
  var b = _doubanLoad();
  var n = Number(pg);
  if (!isFinite(n) || n < 1) n = 1;
  var c = b.c && typeof b.c === "object" ? b.c : {};
  var page = c[tid + "_" + n];
  if (!page || typeof page !== "object") return JSON.stringify(_doubanEmptyPage(n));
  if (!Array.isArray(page.list)) page.list = [];
  return JSON.stringify(page);
}

function __jsEvalReturn() {
  return {
    init: function (cfg) { if (cfg) _doubanExt = cfg; },
    home: function () { return doubanHome(); },
    homeVod: function () { return doubanHomeVod(); },
    category: function (tid, pg, filter, extend) { return doubanCategory(tid, pg); },
    // vod_id 是 msearch: 前缀，详情/播放由客户端走搜索；这里返回空结构。
    detail: function (vodId) { return JSON.stringify({ list: [] }); },
    play: function (flag, id, flags) { return JSON.stringify({ parse: 0, url: "" }); },
    search: function (wd, quick, pg) { return JSON.stringify({ list: [] }); },
    isVideoFormat: function (url) { return /\.(m3u8|mp4|flv|mkv|ts)(\?|#|$)/i.test(String(url || "")); },
    manualVideoCheck: function () { return false; }
  };
}
