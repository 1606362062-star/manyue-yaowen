/* 前端公开配置：只填 anon public key，绝对不要填 service_role key。
   两项留空时，反黑页显示「未配置 Supabase」，并回退读取 antiblack.json。 */
window.SUPABASE_URL = 'https://qtwrxfssethvjyycxkqv.supabase.co';
window.SUPABASE_ANON_KEY = 'sb_publishable__iXunvu-ImQI7-brjc9eVg_SP-ggm91';

/* ------------------------------------------------------------------
 * 第三方访问统计（P0：只做配置位 + 延迟加载，不阻塞首屏）
 * ------------------------------------------------------------------
 * 填法：
 *   - Umami：把站点 ID 填进 umami.websiteId；自建 Umami 时改 umami.src。
 *   - 百度统计：把 hm.js 后面的那串 ID 填进 baidu.id。
 * 两项都留空 = 完全不加载任何第三方脚本、不产生任何请求。
 * 管理页（admin.html）永远不会加载这里的脚本。
 * ------------------------------------------------------------------ */
window.MANYUE_ANALYTICS = {
  umami: {
    src: 'https://cloud.umami.is/script.js',
    websiteId: '' // TODO: 填 Umami 站点 ID，例如 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
  },
  baidu: {
    id: '' // TODO: 填百度统计站点 ID，例如 '0123456789abcdef0123456789abcdef'
  }
};

(function () {
  'use strict';

  /* ---------- 访问上报前端兜底：同一浏览器每天最多 100 次 ----------
     服务端 site_visit 里也有同样的上限；这里是第二道闸，避免本地
     反复刷新时把请求打出去。只拦截 rpc/site_visit，其它请求原样放行。 */
  var VISIT_CAP = 100;
  var VISIT_KEY = 'manyue.visit.guard.v1';

  function shanghaiDay() {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function readGuard() {
    try {
      var raw = localStorage.getItem(VISIT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeGuard(record) {
    try {
      localStorage.setItem(VISIT_KEY, JSON.stringify(record));
    } catch (e) {}
  }

  if (typeof window.fetch === 'function') {
    var nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var method = String(
          (init && init.method) || (input && input.method) || 'GET'
        ).toUpperCase();
        if (method === 'POST' && /\/rest\/v1\/rpc\/site_visit(\?|$)/.test(url)) {
          var day = shanghaiDay();
          var record = readGuard();
          if (!record || record.day !== day) record = { day: day, count: 0 };
          if (record.count >= VISIT_CAP) {
            return Promise.resolve(new Response(null, { status: 204 }));
          }
          record.count += 1;
          writeGuard(record);
        }
      } catch (e) {}
      return nativeFetch(input, init);
    };
  }

  /* ---------- 第三方脚本：首屏之后延迟加载 ---------- */
  function loadAnalytics() {
    if (/\/admin\.html?$/i.test(location.pathname)) return;
    if (navigator.doNotTrack === '1' || window.doNotTrack === '1') return;

    var cfg = window.MANYUE_ANALYTICS || {};

    var umami = cfg.umami || {};
    if (umami.websiteId && umami.src) {
      var umamiScript = document.createElement('script');
      umamiScript.async = true;
      umamiScript.src = umami.src;
      umamiScript.setAttribute('data-website-id', umami.websiteId);
      umamiScript.setAttribute('data-do-not-track', 'true');
      document.head.appendChild(umamiScript);
    }

    var baidu = cfg.baidu || {};
    if (baidu.id) {
      window._hmt = window._hmt || [];
      var baiduScript = document.createElement('script');
      baiduScript.async = true;
      baiduScript.src = 'https://hm.baidu.com/hm.js?' + encodeURIComponent(baidu.id);
      document.head.appendChild(baiduScript);
    }
  }

  function scheduleAnalytics() {
    setTimeout(loadAnalytics, 1200);
  }

  if (document.readyState === 'complete') scheduleAnalytics();
  else window.addEventListener('load', scheduleAnalytics, { once: true });
})();
