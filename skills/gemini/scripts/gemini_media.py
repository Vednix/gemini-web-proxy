#!/usr/bin/env python3
"""Generate/edit images and videos through a Gemini Web Proxy (standard library only).

Commands: configure, health, quota, models, text-models, chat, generate, edit, video.
Media is saved on THIS machine (the agent's workspace); the proxy itself stores nothing.
"""
import argparse
import base64
import getpass
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_URL = "http://127.0.0.1:4458/v1"
RATIOS_IMAGE = ["1:1", "9:16", "3:4", "4:3", "16:9"]
RATIOS_VIDEO = ["16:9", "9:16"]


def config_dir():
    if os.name == "nt":
        base = os.environ.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "gemini-web-skill"
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "gemini-web-skill"


CONFIG_FILE = config_dir() / "config.json"
KEY_FILE = config_dir() / "api-key"


def die(message, code=1):
    print(f"error: {message}", file=sys.stderr)
    sys.exit(code)


def normalize_url(value):
    url = str(value or "").strip().rstrip("/")
    if not url:
        die("empty proxy URL")
    if "://" not in url:
        url = "http://" + url
    if not url.endswith("/v1"):
        url += "/v1"
    return url


def write_private(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def configure(url, auth, save_key):
    cfg = {"url": normalize_url(url), "auth": auth}
    write_private(CONFIG_FILE, json.dumps(cfg, indent=2))
    print(f"saved {CONFIG_FILE} (url={cfg['url']}, auth={auth})")
    if save_key:
        if not sys.stdin.isatty():
            die("--save-key must be run by the user in their own terminal")
        key = getpass.getpass("Gemini Web Proxy API key (input hidden): ").strip()
        if not key:
            die("no key entered")
        write_private(KEY_FILE, key)
        print(f"saved API key to {KEY_FILE} (mode 0600)")


def proxy_settings():
    url = os.environ.get("GEMINI_PROXY_URL")
    auth = "none"
    if not url and CONFIG_FILE.exists():
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
        url, auth = cfg.get("url"), cfg.get("auth", "none")
    if not url:
        url = DEFAULT_URL
    key = os.environ.get("GEMINI_PROXY_API_KEY", "").strip()
    if not key and KEY_FILE.exists():
        key = KEY_FILE.read_text(encoding="utf-8").strip()
    if auth == "bearer" and not key:
        die("this proxy needs an API key: set GEMINI_PROXY_API_KEY or run `configure --save-key` in your terminal")
    return {"url": normalize_url(url), "key": key}


def request_json(proxy, path, payload=None, timeout=30):
    url = proxy["url"] + path if path.startswith("/") else path
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST" if data is not None else "GET")
    req.add_header("Accept", "application/json")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if proxy["key"]:
        req.add_header("Authorization", f"Bearer {proxy['key']}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            body = json.loads(res.read().decode("utf-8") or "{}")
            return body, dict(res.headers)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            detail = json.loads(raw).get("error", {})
        except ValueError:
            detail = {"message": raw[:300]}
        code = detail.get("code") or detail.get("type") or ""
        msg = detail.get("message") or raw[:300]
        if err.code == 400 and code == "content_policy_violation":
            die(f"Gemini refused this request (HTTP 400, content_policy_violation): {msg}", 3)
        die(f"HTTP {err.code}{f' {code}' if code else ''}: {msg}")
    except urllib.error.URLError as err:
        die(f"cannot reach the proxy at {proxy['url']} ({err.reason}); is it running? (`configure --url` sets the address)")


def extension_for(data, fallback=".bin"):
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if data[4:8] == b"ftyp":
        return ".mp4"
    return fallback


def save_items(items, output, label):
    out = Path(output) if output else Path("generated-images")
    single_file = bool(output) and out.suffix != "" and len(items) == 1
    saved = []
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for idx, item in enumerate(items, 1):
        b64 = item.get("b64_json")
        if not b64 and str(item.get("url", "")).startswith("data:"):
            b64 = item["url"].split(",", 1)[1]
        if not b64:
            die("the proxy returned no media data")
        data = base64.b64decode(b64)
        ext = extension_for(data)
        if single_file:
            path = out
        else:
            out.mkdir(parents=True, exist_ok=True)
            suffix = f"-{idx}" if len(items) > 1 else ""
            path = out / f"{stamp}-{label}{suffix}{ext}"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        saved.append(path)
    return saved


def report(saved, served, kind="image"):
    for path in saved:
        print(f"saved {path} ({path.stat().st_size} bytes){f' served by {served}' if served else ''}")
    for path in saved:
        if kind == "image":
            print(f"![{path.stem}]({path.as_posix()})")
        else:
            print(f"[{path.name}]({path.as_posix()})")


def image_data_url(path):
    data = Path(path).read_bytes()
    ext = extension_for(data, ".png")
    mime = {".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif"}.get(ext, "image/png")
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    setup = modes.add_parser("configure", help="Save the proxy URL and authentication mode")
    setup.add_argument("--url", required=True)
    setup.add_argument("--auth", choices=["none", "bearer"], default="none")
    setup.add_argument("--save-key", action="store_true", help="Prompt for the API key (run in your own terminal)")
    modes.add_parser("health", help="Proxy health (accounts, pooled quota)")
    modes.add_parser("quota", help="Remaining 5-hour and weekly units (summed across accounts)")
    models = modes.add_parser("models", help="Image and video models with their controls")
    models.add_argument("--operation", choices=["generation", "edit", "video"], default="generation")
    modes.add_parser("text-models", help="Text models")
    chat = modes.add_parser("chat", help="One non-streaming text request")
    chat.add_argument("--model", default="gemini-4-hydrogen")
    chat.add_argument("--effort", choices=["low", "medium", "high"])
    chat.add_argument("--prompt", required=True)
    gen = modes.add_parser("generate", help="Generate an image")
    gen.add_argument("--prompt", required=True)
    gen.add_argument("--aspect-ratio", choices=RATIOS_IMAGE)
    gen.add_argument("--model", default="gemini-image")
    gen.add_argument("--output", help="File or folder (default ./generated-images/)")
    edit = modes.add_parser("edit", help="Edit an image (the whole picture is redrawn)")
    edit.add_argument("--image", required=True)
    edit.add_argument("--prompt", required=True)
    edit.add_argument("--aspect-ratio", choices=RATIOS_IMAGE)
    edit.add_argument("--model", default="gemini-image")
    edit.add_argument("--output")
    vid = modes.add_parser("video", help="Generate a short video (Veo; uses video quota)")
    vid.add_argument("--prompt", required=True)
    vid.add_argument("--aspect-ratio", choices=RATIOS_VIDEO, default="16:9")
    vid.add_argument("--image", help="Optional reference image")
    vid.add_argument("--output")
    args = parser.parse_args()

    if args.mode == "configure":
        configure(args.url, args.auth, args.save_key)
        return
    proxy = proxy_settings()

    if args.mode == "health":
        base = proxy["url"][: -len("/v1")]
        body, _ = request_json(proxy, base + "/health")
        print(json.dumps(body, indent=2))
    elif args.mode == "quota":
        body, _ = request_json(proxy, "/quota")
        print(json.dumps({k: body.get(k) for k in ("accountIds", "accountId", "tier", "quota")}, indent=2))
    elif args.mode == "models":
        path = "/videos/models" if args.operation == "video" else "/images/models"
        body, _ = request_json(proxy, path)
        section = body.get(args.operation) if args.operation in ("generation", "edit") else body
        print(json.dumps(section or body, indent=2))
    elif args.mode == "text-models":
        body, _ = request_json(proxy, "/models")
        for m in body.get("data", []):
            gw = m.get("gemini_web") or {}
            efforts = ",".join(m.get("supported_reasoning_efforts") or gw.get("supported_reasoning_efforts") or []) or "-"
            print(f"{m.get('id')}\tcontext={m.get('context_length')}\treasoning={efforts}")
    elif args.mode == "chat":
        payload = {"model": args.model, "messages": [{"role": "user", "content": args.prompt}]}
        if args.effort:
            payload["reasoning_effort"] = args.effort
        body, headers = request_json(proxy, "/chat/completions", payload, timeout=360)
        print(body["choices"][0]["message"].get("content", ""))
        served = (body.get("gemini_web") or {}).get("served_model")
        if served:
            print(f"(served by {served})", file=sys.stderr)
    elif args.mode in ("generate", "edit"):
        payload = {"model": args.model, "prompt": args.prompt, "response_format": "b64_json"}
        if args.aspect_ratio:
            payload["aspect_ratio"] = args.aspect_ratio
        endpoint = "/images/generations"
        if args.mode == "edit":
            payload["image"] = image_data_url(args.image)
            endpoint = "/images/edits"
        body, headers = request_json(proxy, endpoint, payload, timeout=360)
        served = headers.get("X-Gemini-Served-Model") or (body.get("gemini_web") or {}).get("served_model")
        report(save_items(body.get("data") or [], args.output, args.mode), served)
    elif args.mode == "video":
        payload = {"model": "gemini-video", "prompt": args.prompt, "aspect_ratio": args.aspect_ratio}
        if args.image:
            payload["image"] = image_data_url(args.image)
        body, headers = request_json(proxy, "/videos/generations", payload, timeout=900)
        served = headers.get("X-Gemini-Served-Model") or (body.get("gemini_web") or {}).get("served_model")
        report(save_items(body.get("data") or [], args.output or "generated-videos", "video"), served, "video")


if __name__ == "__main__":
    main()
