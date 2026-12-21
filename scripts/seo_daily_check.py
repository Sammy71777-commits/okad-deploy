#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
OKAD AFRICA 站点 SEO 每日检查
只读检查，不修改任何站点文件。

用法: cd /workspace && python3 seo_daily_check.py
输出: /workspace/reports/seo-report-YYYY-MM-DD.md
"""
import json
import os
import re
import subprocess
import sys
import time
from datetime import date, datetime, timedelta

BASE = "https://www.okadafrica.com"
APEX = "https://okadafrica.com"
UA = "Mozilla/5.0 (compatible; OKAD-SEO-Monitor/1.0)"
INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow"

# 仓库内运行时本文件在 <repo>/scripts/，ROOT 指向仓库根
_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(_HERE) if os.path.basename(_HERE) == "scripts" else _HERE
REPORT_DIR = os.path.join(ROOT, "reports")
DATA_DIR = os.path.join(ROOT, "reports", ".history")
TODAY = date.today()
YESTERDAY = TODAY - timedelta(days=1)


def curl(url, method="GET", data=None, max_time=30, follow=True):
    """返回 (http_code, total_time_sec, body_bytes, header_text)"""
    cmd = ["curl", "-sS", "-o", "/tmp/_seo_body", "-w", "%{http_code} %{time_total} %{size_download}",
           "--max-time", str(max_time), "-A", UA, "-D", "/tmp/_seo_hdr"]
    if follow:
        cmd.append("-L")
    if method == "POST":
        cmd += ["-X", "POST", "-H", "Content-Type: application/json; charset=utf-8", "--data-binary", data]
    cmd.append(url)
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=max_time + 10).stdout.strip()
        code, t, size = out.split()
        body = open("/tmp/_seo_body", "rb").read()
        hdr = open("/tmp/_seo_hdr", "r", errors="replace").read()
        return int(code), float(t), body, hdr
    except Exception as e:  # noqa: BLE001
        return 0, 0.0, b"", str(e)


def get_sitemap_urls(retries=3):
    """带重试：CDN/Worker 偶发抖动会造成单次误判，连续 3 次都拿不到才认定失效。"""
    last = (0, b"", "")
    for i in range(retries):
        code, _, body, hdr = curl(BASE + "/sitemap.xml")
        xml = body.decode("utf-8", "replace")
        if code == 200 and ("<urlset" in xml or "<sitemapindex" in xml):
            locs = re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", xml)
            if locs:
                return locs
        last = (code, body, hdr)
        if i < retries - 1:
            time.sleep(2)
    return []


def get_fallback_urls():
    """sitemap 失效时的兜底:至少检查核心页面,避免健康度虚高。"""
    return [BASE + p for p in (
        "/", "/about", "/landing", "/business-match", "/blog/",
        "/ship/china-to-ghana", "/ship/china-to-ghana-cars",
    )]


def find_indexnow_key(html):
    # 1) 显式声明:<meta name="indexnow-key" content="..."> 或 <link rel="indexnow" href=".../<key>.txt">
    m = re.search(r'<meta[^>]+name=["\']indexnow-key["\'][^>]+content=["\']([A-Za-z0-9\-]{8,128})["\']', html, re.I)
    if m:
        return m.group(1)
    m = re.search(r'<link[^>]+rel=["\']indexnow["\'][^>]+href=["\'][^"\']*?([A-Za-z0-9\-]{8,128})\.txt["\']', html, re.I)
    if m:
        return m.group(1)
    # 2) 旧写法:IndexNow ... key = "..."
    m = re.search(r'IndexNow[\s\S]{0,800}?key\s*=\s*["\']([A-Za-z0-9\-]{8,128})["\']', html)
    if m:
        return m.group(1)
    # 3) 任意 32 位十六进制串
    m = re.search(r'["\']([a-f0-9]{32})["\']', html)
    return m.group(1) if m else None


def check_key_file(key):
    """IndexNow 密钥文件必须: 200 + 纯文本 + 内容等于密钥"""
    code, _, body, hdr = curl(f"{BASE}/{key}.txt")
    ctype = ""
    m = re.search(r"(?im)^content-type:\s*(.+)$", hdr)
    if m:
        ctype = m.group(1).strip().lower()
    content = body.decode("utf-8", "replace").strip()
    ok = code == 200 and content == key and "text/html" not in ctype
    return {"code": code, "ctype": ctype, "content_ok": content == key, "ok": ok}


def check_titles(html):
    """基础 on-page 检查，返回问题列表"""
    issues = []
    t = re.search(r"<title[^>]*>(.*?)</title>", html, re.S | re.I)
    title = re.sub(r"\s+", " ", t.group(1)).strip() if t else ""
    if not title:
        issues.append("缺少 <title>")
    elif not (15 <= len(title) <= 65):
        issues.append(f"<title> 长度 {len(title)} 不在 15-65 字符")

    d = re.search(r'<meta\s+name=["\']description["\']\s+content=["\'](.*?)["\']', html, re.S | re.I)
    desc = d.group(1).strip() if d else ""
    if not desc:
        issues.append("缺少 meta description")
    elif not (70 <= len(desc) <= 165):
        issues.append(f"meta description 长度 {len(desc)} 不在 70-165 字符")

    c = re.search(r'<link\s+rel=["\']canonical["\']\s+href=["\'](.*?)["\']', html, re.I)
    if not c:
        issues.append("缺少 canonical")
    else:
        canon = c.group(1).strip()
        # 2026-12-21 起全站 URL 规范为「带斜杠」形态（Pages 对目录页强制 308 -> /xxx/）。
        # canonical 若写无斜杠，等于指向一个会 308 的中间页。
        if not canon.endswith("/"):
            issues.append(f"canonical 未带斜杠：{canon}")

    h1s = re.findall(r"<h1\b", html, re.I)
    if len(h1s) == 0:
        issues.append("缺少 H1")
    elif len(h1s) > 1:
        issues.append(f"H1 数量为 {len(h1s)}（应为 1）")

    if re.search(r'name=["\']robots["\'][^>]*content=["\'][^"\']*noindex', html, re.I):
        issues.append("页面标记 noindex")

    schema = len(re.findall(r"application/ld\+json", html, re.I))
    return {"title": title, "desc_len": len(desc), "h1": len(h1s), "schema": schema, "issues": issues}


def bing_index_count():
    """Bing site: 收录数。当前环境 Bing 返回被污染结果，做有效性校验后再采信。"""
    h = subprocess.run(
        ["curl", "-sS", "--max-time", "25", "-A",
         "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36",
         "-H", "Accept-Language: en-US,en;q=0.9",
         f"https://www.bing.com/search?q=site%3Aokadafrica.com&setlang=en&count=50"],
        capture_output=True, text=True).stdout
    blocks = re.findall(r'<li class="b_algo".*?</li>', h, flags=re.S)
    titles = []
    for b in blocks:
        t = re.search(r"<h2>(.*?)</h2>", b, flags=re.S)
        if t:
            titles.append(re.sub(r"<[^>]+>", "", t.group(1)).strip().lower())
    related = [x for x in titles if "okad" in x or "africa" in x or "ghana" in x or "china" in x]
    valid = len(blocks) > 0 and len(related) >= max(1, len(blocks) // 2)
    return {"blocks": len(blocks), "related": len(related), "valid": valid}


def load_prev():
    """读取昨日快照；不存在则返回 None"""
    p = os.path.join(DATA_DIR, f"{YESTERDAY.isoformat()}.json")
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return None


def save_snapshot(snap):
    os.makedirs(DATA_DIR, exist_ok=True)
    p = os.path.join(DATA_DIR, f"{TODAY.isoformat()}.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(snap, f, ensure_ascii=False, indent=2)
    return p


def main():
    os.makedirs(REPORT_DIR, exist_ok=True)
    urls = get_sitemap_urls()
    sitemap_broken = not urls
    if sitemap_broken:
        # sitemap 失效时不能空跑 —— 否则健康度会虚高(0 页面 = 0 分母项)
        urls = get_fallback_urls()

    checks, page_issues = [], []
    home_html = ""
    for u in urls:
        code, t, body, hdr = curl(u)
        html = body.decode("utf-8", "replace")
        if u == BASE + "/":
            home_html = html
        info = check_titles(html) if code == 200 else {"title": "", "desc_len": 0, "h1": 0, "schema": 0,
                                                       "issues": [f"HTTP {code}"]}
        # X-Robots-Tag: noindex 会把页面挡在索引外,必须单独计入问题
        if code == 200 and re.search(r"(?im)^x-robots-tag:\s*.*noindex", hdr):
            info["issues"].append("响应头含 X-Robots-Tag: noindex")
        checks.append({"url": u, "code": code, "time": round(t, 3), "issues": info["issues"],
                       "title": info["title"], "desc_len": info["desc_len"], "h1": info["h1"],
                       "schema": info["schema"]})
        for i in info["issues"]:
            page_issues.append(f"`{u}` — {i}")

    # 入口与基础文件（裸域需不跟随跳转，才能看到真实 301）
    apex_code, apex_t, _, apex_hdr = curl(APEX, follow=False)
    redir = ""
    m = re.search(r"(?im)^location:\s*(.+)$", apex_hdr)
    if m:
        redir = m.group(1).strip()
    robots_code, _, robots_body, _ = curl(BASE + "/robots.txt")
    robots = robots_body.decode("utf-8", "replace")
    sitemap_code, _, sitemap_body, _ = curl(BASE + "/sitemap.xml")
    sitemap_locs = re.findall(r"<loc>", sitemap_body.decode("utf-8", "replace"))
    # sitemap 里的 URL 是否都是带斜杠规范形态（2026-12-21 起）
    sitemap_urls = re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", sitemap_body.decode("utf-8", "replace"))
    sitemap_no_slash = [u for u in sitemap_urls if not u.endswith("/")]

    # 软 404 检测（SPA 常见问题）
    # 软 404：必须是「200 + 内容等于首页」才算，返回正常 404 页面则视为已修复
    r404_code, _, r404_body, _ = curl(BASE + "/zzz-seo-soft404-probe-9931")
    _, _, home_body, _ = curl(BASE + "/")
    is_html = b"<!doctype html" in r404_body[:300].lower()
    soft404 = r404_code == 200 and is_html and r404_body == home_body

    # IndexNow
    key = find_indexnow_key(home_html) if home_html else None
    key_res = check_key_file(key) if key else None
    push_code, push_t, push_body, _ = (0, 0.0, b"", "")
    if key:
        payload = json.dumps({
            "host": "www.okadafrica.com",
            "key": key,
            "keyLocation": f"{BASE}/{key}.txt",
            "urlList": urls[:4],
        })
        push_code, push_t, push_body, _ = curl(INDEXNOW_ENDPOINT, "POST", payload, max_time=30)

    bing = bing_index_count()

    # 问题汇总
    issues = []
    bad_pages = [c for c in checks if c["code"] != 200]
    if sitemap_broken:
        issues.append("sitemap.xml 失效或未返回 <urlset>，本次已用核心页面兜底检查")
    if bad_pages:
        issues.append(f"{len(bad_pages)} 个页面状态码非 200")
    if apex_code not in (301, 308):
        issues.append(f"裸域 {APEX} 返回 {apex_code}，未正确 301 到 www")
    elif not redir.startswith(BASE):
        issues.append(f"裸域 301 目标异常：{redir}")
    if robots_code != 200 or "Sitemap:" not in robots:
        issues.append("robots.txt 缺失或未声明 Sitemap")
    if sitemap_no_slash:
        issues.append(f"sitemap 有 {len(sitemap_no_slash)} 条 URL 未带斜杠（会 308 跳转）：{sitemap_no_slash[:3]}")
    if sitemap_code != 200:
        issues.append(f"sitemap.xml 返回 {sitemap_code}")
    elif not sitemap_locs:
        issues.append("sitemap.xml 返回 200 但无 <loc>（空 sitemap）")
    if key_res and not key_res["ok"]:
        issues.append(f"IndexNow 密钥文件异常（HTTP {key_res['code']}）")
    if not key:
        issues.append("首页未找到 IndexNow key 声明")
    if push_code not in (200, 202):
        issues.append(f"IndexNow 推送返回 {push_code}，推送通道异常")
    if soft404:
        issues.append("疑似软 404：不存在的路径返回 200 + HTML（SPA 回退）")
    issues.extend(page_issues)

    # 健康度：基础设施 5 项 + 每页 5 项 on-page(title/desc/canonical/H1/robots)
    infra = [
        apex_code in (301, 308),
        robots_code == 200 and "Sitemap:" in robots,
        sitemap_code == 200 and len(sitemap_locs) > 0,
        bool(key_res and key_res["ok"]),
        push_code in (200, 202),
    ]
    total_checks = len(infra) + len(checks) * 5
    failed = (len(infra) - sum(infra)) + len(page_issues)
    health = round(max(0.0, (total_checks - failed) / total_checks * 100), 1)

    snap = {
        "date": TODAY.isoformat(),
        "health": health,
        "pages": checks,
        "apex": apex_code,
        "indexnow": {"key": key, "key_code": key_res["code"] if key_res else None, "push": push_code},
        "bing": bing,
        "issues_count": len(issues),
    }
    prev = load_prev()
    save_snapshot(snap)

    avg_t = round(sum(c["time"] for c in checks) / len(checks), 3) if checks else 0

    L = []
    L.append(f"# OKAD AFRICA · SEO 每日检查报表\n")
    L.append(f"- 检查时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    L.append(f"- 检查域名：{BASE}")
    L.append(f"- sitemap 页面数：{len(checks)}" + ("（**sitemap 失效，已用核心页面兜底**）" if sitemap_broken else ""))
    L.append(f"- 站点健康度：**{health}%**")
    L.append("")
    L.append("## 一、核心页面状态与耗时\n")
    L.append("| 页面 | 状态码 | 耗时(s) | 大小 | Title | H1 | Schema |")
    L.append("|---|---|---|---|---|---|---|")
    for c in checks:
        L.append(f"| `{c['url'].replace(BASE,'') or '/'}` | {c['code']} | {c['time']} | - | {c['title'][:40]} | {c['h1']} | {c['schema']} |")
    L.append(f"\n平均响应：**{avg_t}s**；全部页面 {'均为 200' if not bad_pages else f'有 {len(bad_pages)} 个异常'}。")
    L.append("")
    L.append("## 二、基础 SEO 设施\n")
    L.append("| 检查项 | 结果 |")
    L.append("|---|---|")
    L.append(f"| 裸域 301 → www | {apex_code} → {redir or '无'} |")
    L.append(f"| robots.txt | {robots_code}，{'已声明 Sitemap' if 'Sitemap:' in robots else '未声明 Sitemap'} |")
    L.append(f"| sitemap.xml | {sitemap_code}，{len(sitemap_locs)} 条 URL |")
    L.append(f"| sitemap 声明 URL 实测 | {len(checks)} 条已逐一请求，{sum(1 for c in checks if c['code']==200)} 条 200 |")
    L.append(f"| 软 404 探测 | {'⚠️ 返回 200 HTML（软 404）' if soft404 else '正常'} |")
    L.append("")
    L.append("## 三、IndexNow 推送\n")
    L.append("| 项目 | 值 |")
    L.append("|---|---|")
    L.append(f"| 密钥 | `{key}` |")
    L.append(f"| 密钥文件 HTTP | {key_res['code'] if key_res else 'N/A'}（{key_res['ctype'] if key_res else '-'}，内容匹配：{'是' if key_res and key_res['content_ok'] else '否'}） |")
    L.append(f"| 推送 HTTP | {push_code}（耗时 {round(push_t,3)}s） |")
    L.append("")
    L.append("## 四、问题清单\n")
    if issues:
        for i, s in enumerate(issues, 1):
            L.append(f"{i}. {s}")
    else:
        L.append("无待处理问题。")
    L.append("")
    L.append("## 五、与昨日对比\n")
    if prev:
        L.append(f"- 健康度：{prev['health']}% → {health}%（{health - prev['health']:+.1f} 个百分点）")
        L.append(f"- 问题数：{prev['issues_count']} → {len(issues)}（{len(issues) - prev['issues_count']:+d}）")
        if prev.get("bing", {}).get("valid") and bing.get("valid"):
            L.append(f"- Bing 收录：{prev['bing'].get('count', 'N/A')} → {bing.get('count', 'N/A')}")
    else:
        L.append(f"- 无 {YESTERDAY.isoformat()} 历史快照，本次为基线（baseline），已写入 `reports/.history/{TODAY.isoformat()}.json`，明日可自动对比。")
    L.append("")
    L.append("## 六、Bing 收录\n")
    if bing["valid"]:
        L.append(f"- site:okadafrica.com 结果块 {bing['blocks']} 条（有效）")
    else:
        L.append(f"- ⚠️ Bing 查询返回结果与本域无关（{bing['blocks']} 个结果块，仅 {bing['related']} 个相关），本环境无法取得可信收录数，已跳过对比。")
    L.append("")

    path = os.path.join(REPORT_DIR, f"seo-report-{TODAY.isoformat()}.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(L))
    print(f"OK health={health}% issues={len(issues)} report={path}")

    # ── 自动修复钩子（有问题才触发）──
    if issues:
        try:
            # auto_fix.py 与本站脚本同目录（仓库内 scripts/，旧工作区为根目录）
            _fixer = os.path.join(os.path.dirname(os.path.abspath(__file__)), "auto_fix.py")
            if not os.path.exists(_fixer):
                _fixer = os.path.join(ROOT, "auto_fix.py")
            r = subprocess.run([sys.executable, _fixer],
                               capture_output=True, text=True, timeout=900, cwd=ROOT)
            print("[auto_fix] " + (r.stdout or r.stderr).strip()[-500:])
        except Exception as e:  # noqa: BLE001
            print(f"[auto_fix] failed: {e}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
