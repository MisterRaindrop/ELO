#!/usr/bin/env python3
"""Small cancellable bridge for one streaming Ollama reply."""

import json
import sys
from urllib.request import ProxyHandler, Request, build_opener


OPENER = build_opener(ProxyHandler({}))


def main():
    message = json.loads(sys.stdin.readline())
    question = str(message.get("question", "")).strip()
    if not question:
        raise ValueError("The question is empty")
    prompt = ("You are speaking in a live call. Reply in the user's language in one to three short, natural sentences. "
              "Give a complete first sentence promptly (15–40 characters in Chinese), keeping any conditions and negation. "
              "Output only what should be spoken, with normal punctuation. "
              "Omit labels, stage directions, quotation marks, and Markdown.\n"
              f"User: {question}\nReply:")
    payload = json.dumps({
        "model": "qwen3.8:latest", "prompt": prompt, "stream": True,
        "think": False, "options": {"temperature": 0.7, "num_predict": 140},
    }, ensure_ascii=False).encode()
    request = Request("http://127.0.0.1:11434/api/generate", data=payload,
                      headers={"Content-Type": "application/json"})
    with OPENER.open(request, timeout=120) as response:
        for line in response:
            item = json.loads(line)
            if item.get("response"):
                print(json.dumps({"delta": item["response"]}, ensure_ascii=False),
                      flush=True)
            if item.get("done"):
                break


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        pass
    except Exception as exc:
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"},
                         ensure_ascii=False), flush=True)
        raise
