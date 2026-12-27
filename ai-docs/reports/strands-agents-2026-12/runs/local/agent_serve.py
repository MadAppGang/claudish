"""Run one Strands agent on a local Ollama model. Usage: agent.py <mode> <trace.json> <hooks.jsonl>"""
import ast, json, operator, sys, time
from strands import Agent, tool
from strands.models.anthropic import AnthropicModel
from strands.hooks.events import (BeforeInvocationEvent, AfterInvocationEvent, MessageAddedEvent,
    BeforeToolCallEvent, AfterToolCallEvent, BeforeModelCallEvent, AfterModelCallEvent)

mode, trace_path, hooks_path = sys.argv[1:4]
MODEL = "ollama@lfm3:1.7b"
PROMPT = "What is the temperature in Sydney in degrees Fahrenheit?"
SYSTEM = ("Use the tools you have. First call get_weather to read the temperature in Celsius. "
          "Then call calculator with the expression C * 9 / 5 + 32, with the real number in place of C. "
          "Then answer in one sentence with the calculator result.")
OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv}

def ev(n):
    if isinstance(n, ast.Constant) and isinstance(n.value, (int, float)): return n.value
    if isinstance(n, ast.BinOp): return OPS[type(n.op)](ev(n.left), ev(n.right))
    if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub): return -ev(n.operand)
    raise ValueError("unsupported expression")

@tool
def get_weather(city: str) -> str:
    """Get the current temperature of a city in degrees Celsius."""
    if mode == "broken": raise RuntimeError("weather service is down")
    return "21 C"

@tool
def calculator(expression: str) -> str:
    """Evaluate an arithmetic expression, for example 10 * 9 / 5 + 32."""
    return str(round(ev(ast.parse(expression, mode="eval").body), 2))

out = open(hooks_path, "w")
def log(kind, **kw):
    out.write(json.dumps({"t": time.time(), "event": kind, **kw}, default=str) + "\n"); out.flush()

agent = Agent(model=AnthropicModel(client_args={"base_url": "http://127.0.0.1:4791", "api_key": "unused", "max_retries": 0}, model_id=MODEL, max_tokens=2048),
              tools=[] if mode == "none" else [get_weather, calculator], system_prompt=SYSTEM, callback_handler=None)
agent.add_hook(lambda e: log("before_invocation"), BeforeInvocationEvent)
agent.add_hook(lambda e: log("after_invocation"), AfterInvocationEvent)
agent.add_hook(lambda e: log("message", message=e.message), MessageAddedEvent)
agent.add_hook(lambda e: log("before_model"), BeforeModelCallEvent)
agent.add_hook(lambda e: log("after_model", exception=e.exception), AfterModelCallEvent)
agent.add_hook(lambda e: log("before_tool", tool_use=e.tool_use), BeforeToolCallEvent)
agent.add_hook(lambda e: log("after_tool", tool_use=e.tool_use, result=e.result, duration=e.duration), AfterToolCallEvent)

t = time.time()
r = agent(PROMPT)
json.dump({"note": "Real Strands run through claudish serve, strands-agents 1.70.0", "mode": mode, "prompt": PROMPT, "model_id": MODEL, "seconds": round(time.time() - t, 2),
           "stop_reason": r.stop_reason, "messages": agent.messages,
           "metrics": {"accumulated_usage": r.metrics.accumulated_usage}}, open(trace_path, "w"), indent=2, default=str)
print(mode, r.stop_reason, str(r).strip()[:200])
