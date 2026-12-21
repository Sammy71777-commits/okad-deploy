#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
OKAD AFRICA · SEO 自动修复器

用法:
  python3 auto_fix.py            # 检查线上问题 → 生成/更新修复产物 → 尝试部署 → 复验
  python3 auto_fix.py --dry-run  # 只生成，不部署

逻辑:
  1. 跑 seo_daily_check 的核心检查（或读取今日快照）拿到问题清单
  2. 对已知可自动修的问题类型，确认修复产物（_worker.js / 404.html / _headers / robots.txt / meta）是最新
  3. 若环境有 Cloudflare 凭证 (CLOUDFLARE_API_TOKEN)，自动执行 wrangler pages deploy 并复验
  4. 无凭证 → 写 reports/AUTO-FIX-PENDING.md，列出待部署文件与一键命令
"""
import json
import os
import re
import subprocess
import sys
from datetime import date

# 仓库内运行时本文件在 <repo>/scripts/，ROOT 需要指向仓库根；
# 若被单独拷到旧工作区（<ws>/auto_fix.py）则 ROOT 仍是该目录。
_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(_HERE) if os.path.basename(_HERE) == "scripts" else _HERE
# 部署目录：仓库里是 deploy/，旧工作区里是 out/site/
SITE = os.path.join(ROOT, "deploy")
if not os.path.isdir(SITE):
    SITE = os.path.join(ROOT, "out", "site")
PATCH = os.path.join(ROOT, "out", "patch")
REPORTS = os.path.join(ROOT, "reports")
HIST = os.path.join(REPORTS, ".history")
TODAY = date.today().isoformat()

# 已由 worker 处理的路径（META_FIX）
META_FIX_PATHS = set()


def load_snapshot():
    p = os.path.join(HIST, f"{TODAY}.json")
    if not os.path.exists(p):
        return None
    return json.load(open(p, encoding="utf-8"))


def check_worker_syntax():
    r = subprocess.run(["node", "--check", os.path.join(SITE, "_worker.js")],
                       capture_output=True, text=True)
    return r.returncode == 0


def ensure_worker_sync():
    """确保 out/site、out/patch、out/sync/deploy 三处 _worker.js 一致"""
    base = os.path.join(SITE, "_worker.js")
    if not os.path.exists(base):
        return False, "missing _worker.js in %s" % SITE
    src = open(base, encoding="utf-8").read()
    for dst in (os.path.join(PATCH, "_worker.js"),
                os.path.join(ROOT, "out", "sync", "deploy", "_worker.js"),
                os.path.join(ROOT, "deploy", "_worker.js")):
        if os.path.exists(dst) and open(dst, encoding="utf-8").read() != src:
            open(dst, "w", encoding="utf-8").write(src)
    return True, "worker synced"


def sync_live_pages():
    """部署前从线上 sitemap 拉全量页面补进 out/site，防止快照缺页把新页删掉"""
    import urllib.request, re as _re
    ua = {"User-Agent": "Mozilla/5.0 (compatible; OKAD-SEO-Monitor/1.0)"}
    req = urllib.request.Request("https://www.okadafrica.com/sitemap.xml", headers=ua)
    xml = urllib.request.urlopen(req, timeout=30).read().decode("utf-8", "replace")
    urls = _re.findall(r"<loc>\s*([^<\s]+)", xml)
    added = 0
    for u in urls:
        p = u.replace("https://www.okadafrica.com", "").strip("/")
        if not p:
            continue
        d = os.path.join(SITE, p)
        f = os.path.join(d, "index.html")
        if not os.path.exists(f):
            os.makedirs(d, exist_ok=True)
            try:
                rq = urllib.request.Request(u, headers=ua)
                body = urllib.request.urlopen(rq, timeout=30).read()
                open(f, "wb").write(body)
                added += 1
            except Exception:
                pass
    return added


def try_deploy():
    """有 CLOUDFLARE_API_TOKEN 才部署"""
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account = "252c97d55b93ab211e9836a0893e0566"
    if not token:
        return False, "no CLOUDFLARE_API_TOKEN"
    env = dict(os.environ, CLOUDFLARE_API_TOKEN=token, CLOUDFLARE_ACCOUNT_ID=account)
    cmd = ["npx", "wrangler", "pages", "deploy", os.path.relpath(SITE, ROOT),
           "--project-name", "okad-africa", "--branch", "main", "--commit-dirty=true"]
    r = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=ROOT, timeout=600)
    ok = r.returncode == 0
    return ok, (r.stdout + r.stderr)[-2000:]


def verify_live():
    """部署后复验：软 404 / 404 页面 / 首页 200"""
    import urllib.request

    def code(url):
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, len(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, 0
        except Exception:
            return 0, 0

    r404, _ = code("https://www.okadafrica.com/zzz-autofix-probe")
    r_home, _ = code("https://www.okadafrica.com/")
    r_about, _ = code("https://www.okadafrica.com/about")
    return {"soft404_probe": r404, "home": r_home, "about": r_about,
            "soft404_fixed": r404 == 404}


def main():
    dry = "--dry-run" in sys.argv
    snap = load_snapshot()
    issues = snap.get("issues_count", 0) if snap else None

    ok, msg = ensure_worker_sync()
    syntax_ok = check_worker_syntax()

    result = {"date": TODAY, "issues": issues, "worker_synced": ok, "syntax_ok": syntax_ok,
              "deployed": False, "verify": None}

    if dry:
        print(json.dumps(result, ensure_ascii=False))
        return 0

    # 有问题才部署
    if issues and issues > 0:
        added = sync_live_pages()
        result["live_pages_added"] = added
        okd, out = try_deploy()
        result["deployed"] = okd
        result["deploy_log"] = out[-800:] if not okd else "ok"
        if okd:
            result["verify"] = verify_live()

    # 没有问题就不需要人工介入，也不应写出「待部署」的误导性提示
    if not issues:
        print(json.dumps(result, ensure_ascii=False))
        return 0

    # 写 pending 报告
    pending = os.path.join(REPORTS, "AUTO-FIX-PENDING.md")
    with open(pending, "w", encoding="utf-8") as f:
        f.write(f"# OKAD AFRICA · SEO 自动修复状态（{TODAY}）\n\n")
        f.write(f"- 今日问题数：{issues}\n")
        f.write(f"- 修复产物：out/site/_worker.js（语法检查 {'通过' if syntax_ok else '失败'}）\n")
        f.write(f"- 自动部署：{'已部署' if result['deployed'] else '未部署（无 CLOUDFLARE_API_TOKEN）'}\n")
        if result.get("verify"):
            f.write(f"- 复验：{json.dumps(result['verify'], ensure_ascii=False)}\n")
        if not result["deployed"]:
            f.write("\n## 待部署（需人工执行一次）\n\n")
            f.write("```bash\nexport CLOUDFLARE_API_TOKEN=你的token\n"
                    "cd <repo> && python3 scripts/auto_fix.py\n```\n")
            f.write("\n或 Cloudflare 控制台：Workers & Pages → okad-africa → 上传 deploy 目录。\n")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
