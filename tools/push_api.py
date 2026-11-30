# -*- coding: utf-8 -*-
"""在 git 直连被墙、代理也不通的情况下，用 GitHub Data API 推整个仓库。"""
import base64
import json
import os
import subprocess
import sys
import tempfile

GH = r"C:\Program Files\GitHub CLI\gh.exe"
OWNER, REPO = "XWTXwjz", "flightguard"
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def api(method, endpoint, body=None):
    cmd = [GH, "api", "-X", method, endpoint]
    tmp = None
    if body is not None:
        fd, tmp = tempfile.mkstemp(suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(body, f, ensure_ascii=False)
        cmd += ["--input", tmp]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    finally:
        if tmp and os.path.exists(tmp):
            os.remove(tmp)
    if r.returncode != 0:
        raise RuntimeError(f"{method} {endpoint} -> {r.stderr[:300]}")
    return json.loads(r.stdout) if r.stdout.strip() else {}


def files():
    r = subprocess.run(["git", "ls-files"], cwd=BASE, capture_output=True, text=True)
    return [p for p in r.stdout.split("\n") if p.strip()]


def main():
    paths = files()
    print("files", len(paths))
    ok = 0
    for p in paths:
        full = os.path.join(BASE, p)
        raw = open(full, "rb").read()
        path = p.replace(chr(92), '/')
        body = {
            "message": "update " + path,
            "content": base64.b64encode(raw).decode(),
            "branch": "main",
        }
        try:
            cur = api("GET", f"repos/{OWNER}/{REPO}/contents/{path}?ref=main")
            if cur.get("sha"):
                body["sha"] = cur["sha"]
        except RuntimeError:
            pass
        try:
            api("PUT", f"repos/{OWNER}/{REPO}/contents/{path}", body)
            ok += 1
            print("  put", p, len(raw))
        except RuntimeError as e:
            print("  FAIL", p, str(e)[:160])
    print("uploaded", ok, "/", len(paths))
    print("https://github.com/%s/%s" % (OWNER, REPO))


if __name__ == "__main__":
    main()
