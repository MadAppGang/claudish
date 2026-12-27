"""Several turns: claudish serve against Ollama's own Anthropic endpoint, with and without client retries."""
import json, sys, asyncio
from strands import Agent
from strands.models.anthropic import AnthropicModel
def mk(where, retries):
    url, mid = ("http://127.0.0.1:4791", "ollama@lfm3:1.7b") if where == "claudish" else ("http://127.0.0.1:11434", "lfm3:1.7b")
    args = {"base_url": url, "api_key": "unused"}
    if retries is not None: args["max_retries"] = retries
    return Agent(model=AnthropicModel(client_args=args, model_id=mid, max_tokens=2048), callback_handler=None, system_prompt="Answer in one short sentence.")
Q = ["My locker code is 4817. Please remember it.", "What is the capital of France?", "What is my locker code?"]
def chain(e):
    out = []
    while e is not None: out.append(type(e).__name__ + ": " + str(e)[:80]); e = e.__cause__ or e.__context__
    return out
async def one_loop(a):
    for q in Q: r = await a.invoke_async(q)
    return r
for where in ("claudish", "ollama-direct"):
    for label, retries, mode in (("no retries", 0, "sync"), ("default retries", None, "sync"), ("no retries, one event loop", 0, "async")):
        for i in range(3):
            a = mk(where, retries)
            try:
                if mode == "async": r = asyncio.run(one_loop(a))
                else:
                    for q in Q: r = a(q)
                print(json.dumps({"where": where, "setup": label, "run": i + 1, "ok": "4817" in str(r), "answer": str(r).strip()[:100], "messages": len(a.messages)}), flush=True)
            except Exception as e: print(json.dumps({"where": where, "setup": label, "run": i + 1, "ok": False, "turns_done": len(a.messages) // 2, "error": chain(e)[:5]}), flush=True)
