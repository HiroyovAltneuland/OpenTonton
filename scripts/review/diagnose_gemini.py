"""Bounded manual diagnostic. Logs only allowlisted metadata, never API bodies."""
import json
import os
import time
import urllib.error
import urllib.request
from gemini_review import MODEL, SYSTEM, NoRedirect, collect_review, request_json, extract_text, ReviewError

KEY = os.environ["GEMINI_API_KEY"]
TOKEN = os.environ["GH_TOKEN"]
CODES = {"service_unavailable", "UNAVAILABLE", "invalid_request", "parameter_unknown",
         "permission_denied", "authentication", "rate_limit_exceeded", "quota_exceeded",
         "model_not_found", "not_found", "failed_precondition", "api_error"}
results = []

def probe(label, body, revision=True, version="v1beta"):
    headers = {"x-goog-api-key": KEY, "Content-Type": "application/json"}
    if revision:
        headers["Api-Revision"] = "2026-05-20"
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/{version}/interactions",
        headers=headers, data=json.dumps(body).encode())
    result = {"case": label, "input_chars": len(body.get("input", ""))}
    start = time.monotonic()
    response = None
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=240) as res:
            result["http"] = res.status
            raw = res.read(4_000_001)
            if len(raw) <= 4_000_000:
                response = json.loads(raw)
                try:
                    output = extract_text(response)
                    result["completed"] = True
                    result["output_chars"] = len(output)
                except ReviewError:
                    result["completed"] = False
    except urllib.error.HTTPError as error:
        result["http"] = error.code
        try:
            raw = error.read(65537)
            if len(raw) <= 65536:
                detail = json.loads(raw).get("error", {})
                code = detail.get("code")
                status = detail.get("status")
                result["error_code"] = code if code in CODES else "other"
                result["error_status"] = status if status in CODES else "other"
                # Classify known messages without exposing reflected input or credentials.
                message = str(detail.get("message", "")).lower()
                result["message_category"] = next((word for word in
                    ("overload", "unavailable", "capacity", "quota", "revision", "unsupported")
                    if word in message), "other")
        except (ValueError, AttributeError, TypeError):
            result["error_format"] = "unrecognized"
        retry = error.headers.get("Retry-After", "")
        if retry.isdigit() and len(retry) < 7:
            result["retry_after_seconds"] = int(retry)
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        result["transport_error"] = True
    result["seconds"] = round(time.monotonic() - start, 2)
    results.append(result)
    print(json.dumps(result), flush=True)
    return result

def main():
    minimal = {"model": MODEL, "store": False, "input": "Reply with OK only.",
               "generation_config": {"max_output_tokens": 8192}}
    first = probe("short-current", minimal)
    selected = (True, "v1beta") if first.get("completed") else None
    if selected is None:
        time.sleep(5)
        second = probe("short-without-revision", minimal, revision=False)
        if second.get("completed"):
            selected = (False, "v1beta")
    if selected is None:
        time.sleep(10)
        third = probe("short-stable-v1", minimal, revision=False, version="v1")
        if third.get("completed"):
            selected = (False, "v1")
    if selected is None:
        time.sleep(20)
        last = probe("short-current-retry", minimal)
        if last.get("completed"):
            selected = (True, "v1beta")
    if selected:
        revision, version = selected
        small = {**minimal, "system_instruction": SYSTEM,
                 "input": 'Review this JavaScript: function add(a, b) { return a + b; }'}
        if probe("small-code", small, revision, version).get("completed"):
            headers = {"Authorization": f"Bearer {TOKEN}", "Accept": "application/vnd.github+json",
                       "User-Agent": "OpenTonton-review-diagnostic"}
            data = collect_review(10, lambda path: request_json(
                f"https://api.github.com/repos/HiroyovAltneuland/OpenTonton{path}", headers))
            full = {**minimal, "system_instruction": SYSTEM,
                    "input": json.dumps(data, ensure_ascii=False)}
            probe("full-pr-10", full, revision, version)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as out:
        out.write("Gemini diagnostic results\n\n")
        out.write("\n".join("- " + json.dumps(r) for r in results) + "\n")
    if not selected:
        raise SystemExit(1)

if __name__ == "__main__":
    main()
