"""More request types from real Strands through claudish serve. Prints one JSON line per case."""
import json, time, traceback
from pydantic import BaseModel
from strands import Agent, tool
from strands.models.anthropic import AnthropicModel

def model(mid="ollama@lfm3:1.7b", max_tokens=2048, **kw):
    return AnthropicModel(client_args={"base_url": "http://127.0.0.1:4791", "api_key": "unused", "max_retries": 0}, model_id=mid, max_tokens=max_tokens, **kw)

@tool
def get_weather(city: str) -> str:
    """Get the current temperature of a city in degrees Celsius."""
    return {"sydney": "21 C", "paris": "8 C"}.get(city.lower(), "15 C")

class Weather(BaseModel):
    """Weather of one city."""
    city: str
    celsius: float

def case(name, fn, n=1):
    for i in range(1, n + 1):
        t = time.time()
        try: out = {"ok": True, **fn()}
        except Exception as e: out = {"ok": False, "error": type(e).__name__, "text": str(e)[:400]}
        print(json.dumps({"case": name, "run": i, "seconds": round(time.time() - t, 1), **out}, default=str), flush=True)

def calls(a): return [b["toolUse"]["name"] + json.dumps(b["toolUse"]["input"]) for m in a.messages for b in m["content"] if "toolUse" in b]

def multi():
    a = Agent(model=model(), callback_handler=None, system_prompt="Answer in one short sentence.")
    a("My locker code is 4817. Please remember it."); a("What is the capital of France?")
    r = a("What is my locker code?")
    return {"answer": str(r)[:200], "pass": "4817" in str(r), "messages": len(a.messages)}

def structured():
    a = Agent(model=model(), tools=[get_weather], callback_handler=None)
    r = a("What is the weather in Sydney?", structured_output_model=Weather)
    s = r.structured_output
    return {"value": s.model_dump() if s else None, "pass": bool(s and s.celsius == 21), "calls": calls(a)}

def effort(level):
    def f():
        a = Agent(model=model(params={"output_config": {"effort": level}}), callback_handler=None)
        r = a("Is 391 a prime number? Answer yes or no with the factors.")
        return {"answer": str(r)[:160], "out_tokens": r.metrics.accumulated_usage["outputTokens"], "pass": len(str(r).strip()) > 0}
    return f

def two_cities():
    a = Agent(model=model(), tools=[get_weather], callback_handler=None, system_prompt="Use get_weather once for each city.")
    r = a("What is the temperature in Sydney and in Paris?")
    c = calls(a)
    return {"calls": c, "most_in_one_message": max(sum("toolUse" in b for b in m["content"]) for m in a.messages), "answer": str(r)[:160], "pass": "21" in str(r) and "8" in str(r)}

def simple(mid, mt):
    def f():
        a = Agent(model=model(mid, mt), callback_handler=None)
        r = a("Explain in detail how rain forms."); return {"stop": r.stop_reason, "answer": str(r)[:120]}
    return f

def second():
    a = Agent(model=model("ollama@qwen2.5:0.5b"), tools=[get_weather], callback_handler=None, system_prompt="Use get_weather, then answer.")
    r = a("What is the temperature in Sydney in Celsius?")
    return {"calls": calls(a), "answer": str(r)[:160], "pass": "21" in str(r)}

case("multi-turn", multi, 3)
case("structured-output", structured, 3)
case("effort-low", effort("low"), 2)
case("effort-high", effort("high"), 2)
case("two-tool-calls", two_cities, 3)
case("token-limit-20", simple("ollama@lfm3:1.7b", 20))
case("unknown-model", simple("ollama@no-such-model:1b", 200))
case("second-model-qwen2.5-0.5b", second, 3)
