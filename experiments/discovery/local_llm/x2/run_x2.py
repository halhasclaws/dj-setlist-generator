"""Cross-product experiment: a local model on the GitHub runner judges the labelled backtest sets
with a given artist profile and prompt. No API, no secrets, no database.

Env: MODEL_NAME, PROFILE, PROMPT (v2 | hunter | confirmer | base), SHARD, SHARDS, BATCH.
"""
import json, os, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import prompts as P

MODEL, PROFILE, PROMPT = os.environ["MODEL_NAME"], os.environ["PROFILE"], os.environ.get("PROMPT", "v2")
SHARD, SHARDS = int(os.environ.get("SHARD", "0")), int(os.environ.get("SHARDS", "1"))
BATCH = int(os.environ.get("BATCH", "10"))
URL = "http://127.0.0.1:8080/v1/chat/completions"


def ask(prompt):
    body = {"messages": [{"role": "system", "content": P.SYSTEM}, {"role": "user", "content": prompt}],
            "temperature": 0, "max_tokens": 4000,
            "response_format": {"type": "json_schema", "json_schema": {"name": "v", "schema": P.VSCHEMA}}}
    req = urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=1800) as r:
        out = json.load(r)
    return json.loads(out["choices"][0]["message"]["content"])["verdicts"], out.get("usage", {})


def main():
    data = json.load(open(os.path.join(HERE, "items.json")))
    profiles = json.load(open(os.path.join(HERE, "profiles", PROFILE + ".json")))
    batches = []
    for a in sorted({i["a"] for i in data["items"]}):
        its = [i for i in data["items"] if i["a"] == a]
        for s in range(0, len(its), BATCH):
            batches.append((a, its[s:s + BATCH]))
    mine = batches[SHARD::SHARDS]
    res, timings = {}, []
    for a, chunk in mine:
        names = ", ".join([a, *data["aliases"].get(a, [])])
        p = profiles.get(a, "")
        prof = (p + "\n" if p else "") + f"Performs as: {names}"
        rows = "\n".join(P.line(k, c) for k, c in enumerate(chunk))
        t0 = time.time()
        try:
            vs, usage = ask(P.PROMPTS[PROMPT](a, prof, rows))
        except Exception as e:
            print("FAIL", a, str(e)[:200], flush=True); vs, usage = [], {}
        dt = time.time() - t0
        timings.append({"n": len(chunk), "sec": round(dt, 1), "usage": usage})
        by = {v.get("i"): v for v in vs}
        for k, c in enumerate(chunk):
            v = by.get(k) or {"verdict": "unsure", "kind": "other", "reason": "missing"}
            res[c["id"]] = {"v": v.get("verdict"), "kind": v.get("kind"), "r": v.get("reason")}
        print(a, len(chunk), f"{dt:.0f}s", flush=True)
    os.makedirs(os.path.join(HERE, "results"), exist_ok=True)
    json.dump({"model": MODEL, "profile": PROFILE, "prompt": PROMPT, "shard": SHARD, "shards": SHARDS,
               "verdicts": res, "timings": timings},
              open(os.path.join(HERE, "results", f"{MODEL}__{PROFILE}__{PROMPT}__{SHARD}.json"), "w"), indent=0)


if __name__ == "__main__":
    main()
