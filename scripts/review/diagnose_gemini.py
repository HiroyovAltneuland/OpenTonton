"""One-off bounded API comparison using fixed, public diagnostic text."""
import html
import json
import os
import random
import re
import time
import urllib.error
import urllib.request
from gemini_review import NoRedirect, extract_text, ReviewError

KEY = os.environ["GEMINI_API_KEY"]
TOKEN = os.environ["GH_TOKEN"]
RESULTS = []

def sanitize(value):
    text = json.dumps(value, ensure_ascii=False)
    for secret in (KEY, TOKEN):
        if secret:
            text = text.replace(secret, "[REDACTED]")
    text = re.sub(r"(?:AIza|AQ\\.)[A-Za-z0-9_.-]{12,}", "[REDACTED_KEY]", text)
    text = re.sub(r"projects/[A-Za-z0-9_-]+", "projects/[REDACTED]", text)
    text = re.sub(r"[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+", "[REDACTED_EMAIL]", text)
    return text[:12000]

def call(model, attempt):
    body = {"model": model, "input": "Reply with OK only.", "store": False}
    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        headers={"x-goog-api-key": KEY, "Content-Type": "application/json",
                 "Api-Revision": "2026-05-20"},
        data=json.dumps(body).encode())
    result = {"model": model, "attempt": attempt}
    delay = 0
    start = time.monotonic()
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=180) as response:
            result["http"] = response.status
            raw = response.read(1_000_001)
            if len(raw) > 1_000_000:
                result["response"] = "too_large"
            else:
                try:
                    text = extract_text(json.loads(raw))
                    result["completed"] = True
                    result["output_chars"] = len(text)
                except (ReviewError, ValueError):
                    result["completed"] = False
    except urllib.error.HTTPError as error:
        result["http"] = error.code
        raw = error.read(65537)
        if len(raw) <= 65536:
            try:
                result["error_body"] = sanitize(json.loads(raw))
            except ValueError:
                result["error_body"] = "non_JSON_body_omitted"
        else:
            result["error_body"] = "oversized_body_omitted"
        retry = error.headers.get("Retry-After", "")
        if retry.isdigit():
            delay = int(retry)
            result["retry_after_seconds"] = delay
    except (urllib.error.URLError, TimeoutError, OSError):
        result["transport_error"] = True
    result["seconds"] = round(time.monotonic() - start, 2)
    RESULTS.append(result)
    print(sanitize(result), flush=True)
    return result, delay

def main():
    for attempt in range(1, 4):
        result, server_delay = call("gemini-4-hydrogen", attempt)
        if result.get("http") not in (429, 500, 502, 503, 504) or attempt == 3:
            break
        delay = max(30 * 2 ** (attempt - 1), server_delay)
        if delay > 120:
            break
        print(json.dumps({"waiting_seconds": delay}), flush=True)
        time.sleep(delay + random.uniform(0, 1))
    call("gemini-3.1-flash-lite", 1)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write("<pre>" + html.escape(sanitize(RESULTS)) + "</pre>\n")
    if not any(r.get("completed") for r in RESULTS):
        raise SystemExit(1)

if __name__ == "__main__":
    main()
