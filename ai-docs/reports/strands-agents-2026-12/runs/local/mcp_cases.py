"""Real Strands agents that use our MCP servers over stdio. Prints one JSON line per case."""
import json, os, sys, time
from mcp import StdioServerParameters, stdio_client
from strands import Agent
from strands.models.ollama import OllamaModel
from strands.tools.mcp import MCPClient
which = sys.argv[1]
BUN = "~/.bun/bin/bun"
env = dict(os.environ)
if which == "claudish":
    env["CLAUDISH_MCP_TOOLS"] = "low-level"
    params = StdioServerParameters(command=BUN, args=["--no-env-file", "run", "<claudish>/packages/cli/src/index.ts", "--mcp"], env=env, cwd="<proofs>/p3")
    allowed, direct = ["run_prompt"], ("run_prompt", {"model": "ollama@lfm3:1.7b", "prompt": "Reply with the single word: pong", "user_required_provider": True})
    task = "Call run_prompt with model 'ollama@lfm3:1.7b', user_required_provider true, and prompt 'Reply with the single word: pong'. Then tell me the exact reply."
    want = "pong"
else:
    params = StdioServerParameters(command="~/.bun/bin/mnemex", args=["--mcp"], env=env, cwd="<proofs>/p4/sample")
    allowed, direct = ["symbol", "callers", "read_file"], ("symbol", {"symbol": "serveProxyOptions"})
    task = "In which file is the symbol serveProxyOptions defined? Use the symbol tool, then answer with the file path."
    want = "serve-command.ts"
def show(**k): print(json.dumps(k, default=str), flush=True)
t = time.time()
with MCPClient(lambda: stdio_client(params), startup_timeout=60) as all_tools:
    names = [x.tool_name for x in all_tools.list_tools_sync()]
    show(case="list", ok=True, count=len(names), names=names, seconds=round(time.time() - t, 1))
    t = time.time(); r = all_tools.call_tool_sync("t1", *direct)
    show(case="direct-call", status=r["status"], text=json.dumps(r["content"], default=str)[:500], seconds=round(time.time() - t, 1), ok=want in json.dumps(r["content"], default=str))
    tools = [x for x in all_tools.list_tools_sync() if x.tool_name in allowed]
    for i in range(3):
        t = time.time()
        a = Agent(model=OllamaModel("http://127.0.0.1:11434", model_id="lfm3:1.7b", temperature=0.2), tools=tools, callback_handler=None, system_prompt="Use the tools. Do not guess.")
        try:
            r = a(task)
            blocks = [b for m in a.messages for b in m["content"]]
            show(case="agent", run=i + 1, calls=[b["toolUse"]["name"] + json.dumps(b["toolUse"]["input"]) for b in blocks if "toolUse" in b], statuses=[b["toolResult"]["status"] for b in blocks if "toolResult" in b],
                 answer=str(r).strip()[:250], ok=want in str(r).lower() and any(b["toolResult"]["status"] == "success" for b in blocks if "toolResult" in b), seconds=round(time.time() - t, 1))
        except Exception as e: show(case="agent", run=i + 1, ok=False, error=type(e).__name__, text=str(e)[:300])
