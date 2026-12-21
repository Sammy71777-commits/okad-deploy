/**
 * OKAD AFRICA —— Cloudflare Pages Advanced 模式 Worker (_worker.js)
 *
 * 为什么要这个文件:
 *   okadafrica.com 的 NS 委派在注册商侧失效 —— .com 父区对本域返回 NOANSWER,
 *   导致 api.okadafrica.com 在公网完全无法解析(客户注册时上报 "Network error")。
 *   Cloudflare 自己的 NS 上记录是对的,只是没人把流量指过去。
 *
 *   本文件让站点通过可解析的 pages.dev 域名访问 API:
 *   - /api/*  → 反向代理到后端 Worker(走内网,不经过失效的公网 DNS)
 *   - 其他路径 → 回落到静态资源(assets)
 *
 *   注意:后端 Worker 通过 workers.dev 访问。若该账号未启用 workers.dev 路由,
 *   可用环境变量 WORKER_ORIGIN 指定后端 Worker 的其它可达地址。
 *
 * ── 2026-12-14 更新 ──────────────────────────────────────────
 *   ① 软 404:静态资源未命中时返回真 404(带 noindex),不再回退首页。
 *      同时拦截 Pages 的 SPA 回退(未命中却返回 200 + 首页 HTML)。
 *   ② 小写 301:Pages 对大小写不敏感,同页会有 2 个 URL,统一 301 到小写。
 *   ③ meta 文案修正:21 个页面 title/description 超长,响应时精确替换。
 *   ④ 补 HSTS / nosniff / Referrer-Policy 响应头(缺哪补哪,不覆盖已有)。
 *   ⑤ 把 sitemap 里的站内域名统一成 www.okadafrica.com(防 staging 域名外泄)。
 *   ⑥ 拦截 /ai-worker/、/db/、/tests/ —— 这些是后端源码与 D1 schema,
 *      已在 2026-12-21 从 deploy/ 移到仓库根 backend/;此处保留兜底 404。
 */

const ASSETS = { binding: 'ASSETS' };
const ACCOUNT_SUBDOMAIN = 'sammy71777';
const WORKER_NAME = 'shrill-wave-7c04';

const CANONICAL_HOST = 'www.okadafrica.com';

/* 首页 HTML 体积基准 —— 用于识别 Pages 的 SPA 回退(未命中却返回首页) */
const HOME_HTML_SIZE = 260588;   /* 线上首页 HTML 字节数,改版后需同步 */

/* 不应透传的逐跳头 */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'host', 'content-length'
]);

const NOT_FOUND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,follow">
<title>404 — Page not found | OKAD AFRICA</title>
<link rel="canonical" href="https://www.okadafrica.com/">
<style>body{font-family:Inter,system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;
align-items:center;justify-content:center;background:#0B1426;color:#fff;text-align:center;padding:24px}
.box{max-width:440px}h1{font-size:64px;margin:0;color:#FF6B2C;letter-spacing:-2px}
p{color:#94a3b8;line-height:1.7;margin:12px 0 0}
a{display:inline-block;margin-top:24px;padding:12px 24px;background:#10B981;color:#fff;
text-decoration:none;border-radius:10px;font-weight:700}
.nav{margin-top:28px;font-size:14px}.nav a{background:none;color:#94a3b8;padding:0 10px;font-weight:400}
.nav a:hover{color:#10B981}</style></head>
<body><div class="box"><h1>404</h1>
<p>This page doesn't exist or has moved.</p>
<a href="/">← Back to OKAD AFRICA</a>
<div class="nav"><a href="/ship/china-to-ghana">Shipping to Ghana</a> ·
<a href="/blog/">Blog</a> · <a href="/business-match">Business Test</a></div>
</div></body></html>`;

/* ── ③ meta 文案修正:path → { t: title, d: description } ──
   只改 title / description / og / twitter,不动正文。
   未列出的路径原样返回。 */
const META_FIX = {
  '/': {
    t: 'OKAD AFRICA — Ship from China to Africa, From 1KG',
    d: 'Ship from China to Africa from 1KG. AI sourcing, air & sea freight, China warehouse, customs clearance. Nigeria, Ghana, Kenya, South Africa.',
  },
  '/about': {
    t: 'About OKAD AFRICA — Build Your Own Business',
    d: 'OKAD helps African entrepreneurs know their resources and skills, match the right business path, and start independent with $100 — not shelves.',
  },
  '/business-match': {
    t: 'Free Business Matching Test for African Entrepreneurs',
    d: 'Not sure what business to start? Our free test reads your resources, personality and skills, then suggests 3 low-cost paths to validate with $100.',
  },
  '/ship/china-to-ghana': {
    t: 'Ship from China to Ghana — $230/CBM to Tema Port',
    d: 'Sea freight from China to Tema Port from $230/CBM, FCL lower, air cargo from 1KG. Instant quote in 30 seconds. Start importing with $100.',
  },
  '/ship/china-to-ghana-cars': {
    t: 'Import Cars from China to Ghana — Used Cars & Parts',
    d: 'Import used cars, motorbikes and auto parts from China to Ghana. Sea freight from $230/CBM, samples from 1KG, delivered to Tema Port.',
  },
  '/business-match-tool': {
    t: 'Free 6-Step Business Path Finder for Africans',
    d: 'A free 6-step test that reads your resources, goals and skills, then suggests 3 low-cost business paths with starter products. Validate demand first.',
  },
  '/what-business-fits-me': {
    t: 'What Business Fits Me? Free 4-Minute Test',
    d: 'Not sure what business to start? Answer a few questions about your resources, skills and goals, and discover 3 low-cost business paths that fit you.',
  },
  '/blog/china-to-lagos-shipping-time': {
    t: 'China to Lagos Shipping Time: Sea & Air in 2026',
    d: 'How long does China to Lagos shipping really take? Realistic sea and air transit times, plus what causes delays at Apapa and how to plan around them.',
  },
  '/blog/china-to-africa-shipping-cost-guide': {
    t: 'China to Africa Shipping Cost Guide 2026: Ports Compared',
    d: 'Compare 2026 shipping costs from China to Africa: LCL and FCL rates for Lagos, Tema, Mombasa, Durban and Dar es Salaam, plus destination charges.',
  },
  '/blog/africa-import-business-start-guide': {
    t: 'How to Start an Import Business in Africa With $100',
    d: 'You can start importing from China to Africa with modest capital. This guide shows how to begin small, test demand and grow without risking everything.',
  },
  '/blog/china-to-tanzania-shipping-cost': {
    t: 'China to Tanzania Shipping Costs 2026: Rates to Dar',
    d: '2026 sea and air freight rates from China to Tanzania, including LCL, FCL and Dar es Salaam destination charges. Plan your import budget with real numbers.',
  },
  '/blog/nigeria-supplier-guide': {
    t: 'Vetting Chinese Suppliers for Nigeria: A Full Guide',
    d: 'How to find and verify reliable suppliers in China for your Nigerian business: licence checks, factory audits, sample orders and safe payment terms.',
  },
  '/blog/china-to-ethiopia-customs-clearance-guide': {
    t: 'Ethiopia Customs Clearance: A Step-by-Step Guide',
    d: 'Clear goods from China through Ethiopian customs: required documents, duty and VAT rates, valuation rules, and how to avoid long delays at Djibouti.',
  },
  '/blog/china-to-egypt-packing-guide': {
    t: 'Packing Goods for China-Egypt Shipping: Full Guide',
    d: 'Make sure your cargo arrives safely in Egypt: packing, labelling and palletising standards for sea freight to Alexandria Port, plus container loading tips.',
  },
  '/blog/china-to-mozambique-how-to-import': {
    t: 'Importing from China to Mozambique: Step-by-Step',
    d: 'How to import from China to Mozambique: finding suppliers, freight to Maputo or Beira, customs documents, duty rates and clearing your first shipment.',
  },
  '/blog/china-to-kenya-returns-damaged': {
    t: 'Damaged Goods From China in Kenya: Returns Guide',
    d: 'What to do when goods from China arrive damaged or wrong in Kenya: your rights, who pays, repair vs return vs write-off, and how to claim with evidence.',
  },
  '/blog/china-to-south-africa-returns-damaged': {
    t: 'Returns to China From South Africa: Damaged Goods',
    d: 'How to handle damaged or wrong goods from China in South Africa: SARS re-export rules, return freight costs, and when a local repair beats shipping back.',
  },
  '/blog/china-to-algeria-shipping-cost': {
    t: 'China to Algeria Freight Costs 2026: Rates to Algiers',
    d: '2026 sea and air freight rates from China to Algeria, with LCL, FCL and Algiers Port destination charges, plus tips to cut your landed cost.',
  },
  '/blog/china-to-algeria-how-to-import': {
    t: "Importing From China to Algeria: A Beginner's Guide",
    d: 'The steps to import from China to Algeria: supplier sourcing, shipping to Algiers, customs documents, duty and VAT, and common beginner mistakes.',
  },
  '/blog/china-to-mauritius-shipping-cost': {
    t: 'China to Mauritius Freight Costs 2026: Port Louis',
    d: '2026 sea and air freight rates from China to Mauritius, including LCL, FCL and Port Louis destination charges, so you can price your import budget.',
  },
  '/blog/china-to-uganda-import-duties-guide': {
    t: 'Uganda Import Duties & Taxes: A Guide for 2026',
    d: 'How to calculate Uganda import duty, VAT and other taxes on goods from China in 2026, with worked examples and the documents URA expects to see.',
  },
  '/blog/china-to-ethiopia-shipping-time': {
    t: 'China to Ethiopia Shipping: Sea & Air Transit Times',
    d: 'Realistic 2026 transit times from China to Ethiopia by sea via Djibouti and by air to Addis Ababa, plus the customs steps that add days.',
  },
  '/blog/china-to-cote-divoire-freight-forwarder': {
    t: "Choosing a Freight Forwarder for Côte d'Ivoire",
    d: "How to pick a freight forwarder for China to Côte d&#39;Ivoire: questions to ask, red flags to avoid, and what a good quote to Abidjan should include.",
  },
};

function workerOrigin(env) {
  const custom = (env && env.WORKER_ORIGIN && String(env.WORKER_ORIGIN).trim()) || '';
  if (custom) return custom.replace(/\/+$/, '');
  return `https://${WORKER_NAME}.${ACCOUNT_SUBDOMAIN}.workers.dev`;
}

/* 把 /api/* 转发到后端 Worker */
async function proxyApi(request, env, url) {
  const target = `${workerOrigin(env)}${url.pathname}${url.search}`;

  const headers = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers.set(k, v);
  }

  const init = {
    method: request.method,
    headers,
    redirect: 'manual'
  };

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer();
  }

  let upstream;
  try {
    upstream = await fetch(target, init);
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: 'Upstream API unreachable',
        detail: String(err && err.message ? err.message : err)
      }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const resHeaders = new Headers();
  for (const [k, v] of upstream.headers.entries()) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    resHeaders.set(k, v);
  }
  if (!resHeaders.has('Content-Type')) {
    resHeaders.set('Content-Type', 'application/json; charset=utf-8');
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders
  });
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* META_FIX 的键是无斜杠形态(/about);2026-12-21 起 URL 规范为带斜杠(/about/)。
   这里做一次归一查找,保证两种形态都能命中。 */
function metaFixFor(path) {
  return META_FIX[path] || META_FIX[path.replace(/\/+$/, '')] || null;
}

/* ── ③ 对 HTML 响应做 meta 精确替换 ── */
function applyMetaFix(path, html) {
  const fix = metaFixFor(path);
  if (!fix) return html;
  let out = html;
  const t = escapeHtml(fix.t);
  const d = escapeHtml(fix.d);

  if (/<title[^>]*>[\s\S]*?<\/title>/i.test(out)) {
    out = out.replace(/<title[^>]*>[\s\S]*?<\/title>/i, `<title>${t}</title>`);
  } else {
    out = out.replace(/<head[^>]*>/i, `$&\n<title>${t}</title>`);
  }

  const tag = `<meta name="description" content="${d}">`;
  const re1 = /<meta\s+name=["']description["']\s+content=["'][^"']*["'][^>]*>/i;
  const re2 = /<meta\s+content=["'][^"']*["']\s+name=["']description["'][^>]*>/i;
  if (re1.test(out)) out = out.replace(re1, tag);
  else if (re2.test(out)) out = out.replace(re2, tag);
  else out = out.replace(/<\/title>/i, `</title>\n${tag}`);

  out = out.replace(/(<meta\s+property=["']og:title["']\s+content=["'])[^"']*/i, `$1${t}`);
  out = out.replace(/(<meta\s+name=["']twitter:title["']\s+content=["'])[^"']*/i, `$1${t}`);
  out = out.replace(/(<meta\s+property=["']og:description["']\s+content=["'])[^"']*/i, `$1${d}`);
  out = out.replace(/(<meta\s+name=["']twitter:description["']\s+content=["'])[^"']*/i, `$1${d}`);
  return out;
}

/* ── ⑤ sitemap:站内域名统一到 www ── */
function fixSitemap(xml) {
  return xml.replace(/<loc>\s*([^<\s]+)\s*<\/loc>/gi, (m, u) => {
    try {
      const x = new URL(u);
      if (!/^https?:$/i.test(x.protocol)) return m;
      return `<loc>https://${CANONICAL_HOST}${x.pathname}${x.search}</loc>`;
    } catch (_) {
      return m;
    }
  });
}

/* ── ④ 统一安全响应头(缺才补,已有的一律不动) ── */
function harden(headers) {
  if (!headers.has('strict-transport-security')) {
    headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  }
  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  return headers;
}

const NOT_FOUND_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-robots-tag': 'noindex, follow',
  'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    /* API → 后端 Worker */
    if (path === '/api' || path.startsWith('/api/')) {
      return proxyApi(request, env, url);
    }

    /* ── 服务端源码不该被当静态文件公开 ──
       2026-12-21 起 ai-worker/、db/、tests/ 已从 deploy/ 移出到仓库根 backend/,
       这里保留兜底拦截:万一将来有人误放回 deploy/,也仍然返回 404。
       实测线上 /ai-worker/worker.js、/db/schema.sql 均 404。 */
    if (path.startsWith('/ai-worker/') || path.startsWith('/db/') || path.startsWith('/tests/')) {
      return new Response(NOT_FOUND_HTML, { status: 404, headers: NOT_FOUND_HEADERS });
    }

    /* ── ② 大写路径 301 到小写:Pages 大小写不敏感,避免同页多 URL ──
       只处理 GET/HEAD,避免影响 POST 与接口。
       2026-12-21: 直接跳到带斜杠的规范形态,避免 /About → /about → /about/ 二次跳转。 */
    if (/[A-Z]/.test(path) && (request.method === 'GET' || request.method === 'HEAD')) {
      let lower = path.toLowerCase();
      if (!lower.endsWith('/') && !/\.[a-z0-9]+$/i.test(lower)) lower += '/';
      return new Response(null, {
        status: 301,
        headers: {
          location: lower + url.search,
          'cache-control': 'public, max-age=3600',
        },
      });
    }

    /* 静态资源 → Pages assets */
    let res;
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      res = await env.ASSETS.fetch(request);
    } else {
      res = new Response('OK', { status: 200 });   /* 本地调试兜底 */
    }

    /* ── ① 软 404:未命中就返回真 404,不再回退首页 ──
       两种形态都要拦:
         a) assets 直接返回 404
         b) Pages 的 SPA 回退:未命中却返回 200 + 首页 HTML
       /admin/ 是真实登录页,assets 命中时不会走到这里。 */
    if (res.status === 404) {
      return new Response(NOT_FOUND_HTML, { status: 404, headers: NOT_FOUND_HEADERS });
    }

    const headers = harden(new Headers(res.headers));
    const ctype = headers.get('content-type') || '';

    /* b) SPA 回退识别(不依赖 content-length —— Pages 响应是 chunked,没有该头)。
       判定: 200 + HTML + 非首页路径 + 正文与首页字节一致(用 canonical 指向根做快判,
       再比对长度/内容)。正常内页 canonical 指向自身,不会命中。
       首页 canonical = https://www.okadafrica.com/ 是首页独有的指纹。 */
    if (res.status === 200 && ctype.includes('text/html') && path !== '/' && !path.startsWith('/admin/') && path !== '/admin') {
      const html = await res.text();
      const looksLikeHome = /<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/www\.okadafrica\.com\/["']/i.test(html)
        && /<title>OKAD AFRICA — Ship from China to Africa · AI Sourcing/i.test(html);
      if (looksLikeHome) {
        return new Response(NOT_FOUND_HTML, { status: 404, headers: NOT_FOUND_HEADERS });
      }
      /* 不是首页 → 落到后面的 sitemap/meta 逻辑(正文已读出,回放) */
      if (metaFixFor(path)) {
        const fixed = applyMetaFix(path, html);
        headers.delete('content-length');
        headers.set('content-type', 'text/html; charset=utf-8');
        return new Response(fixed, { status: res.status, statusText: res.statusText, headers });
      }
      headers.delete('content-length');
      return new Response(html, { status: res.status, statusText: res.statusText, headers });
    }

    /* ── ⑤ sitemap 域名统一 ── */
    if (path === '/sitemap.xml' && res.status === 200) {
      const xml = fixSitemap(await res.text());
      headers.set('content-type', 'application/xml; charset=utf-8');
      headers.delete('content-length');
      return new Response(xml, { status: 200, headers });
    }

    /* ── ③ HTML 响应做 meta 替换 ── */
    if (ctype.includes('text/html') && metaFixFor(path)) {
      const html = applyMetaFix(path, await res.text());
      headers.delete('content-length');
      headers.set('content-type', 'text/html; charset=utf-8');
      return new Response(html, { status: res.status, statusText: res.statusText, headers });
    }

    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
};
