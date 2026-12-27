"""Real Strands through claudish serve, one model per call. Usage: cloud_cases.py <provider@model>"""
import json, os, sys, time
from pydantic import BaseModel
from strands import Agent, tool
from strands.models.anthropic import AnthropicModel
spec = sys.argv[1]

class City(BaseModel):
    """A city and its country."""
    city: str
    country: str

calls = []
@tool
def get_weather(city: str) -> str:
    """Get the current temperature of a city in degrees Celsius."""
    calls.append("get_weather"); return "21 C"
@tool
def calculator(expression: str) -> str:
    """Evaluate an arithmetic expression, for example 10 * 9 / 5 + 32."""
    calls.append("calculator")
    if set(expression) - set("0123456789+-*/(). "): raise ValueError("unsupported expression")
    return str(round(eval(expression, {"__builtins__": {}}), 2))

def agent(limit=2048, **kw):
    return Agent(model=AnthropicModel(client_args={"base_url": "http://127.0.0.1:4791", "api_key": os.environ["CLAUDISH_SERVE_TOKEN"], "timeout": 120}, model_id=spec, max_tokens=limit), callback_handler=None, **kw)

def case(name, fn):
    calls.clear(); t = time.time(); a = None
    try: a, ok, note = fn()
    except Exception as e: ok, note = False, f"{type(e).__name__}: {str(e)[:220]}"
    u = a.event_loop_metrics.accumulated_usage if a else {}
    print(json.dumps({"model": spec, "case": name, "pass": bool(ok), "note": note, "tools": list(calls), "in": u.get("inputTokens"), "out": u.get("outputTokens"), "seconds": round(time.time() - t, 1)}), flush=True)

def weather():
    a = agent(tools=[get_weather, calculator], system_prompt="Use the tools. Call get_weather, then call calculator with C * 9 / 5 + 32. Then answer in one sentence.")
    r = a("What is the temperature in Sydney in degrees Fahrenheit?")
    return a, "69.8" in str(r) and calls[:1] == ["get_weather"] and "calculator" in calls, f"{r.stop_reason}: {str(r).strip()[-120:]}"
def structured():
    a = agent(); r = a("Paris is the capital of France. Return the city and the country.", structured_output_model=City)
    o = r.structured_output
    return a, o is not None and o.city == "Paris" and o.country == "France", str(o)
def turns():
    a = agent(); a("My number is 7431. Reply with OK."); r = a("What is my number? Reply with the number only.")
    return a, "7431" in str(r), f"{r.stop_reason}: {str(r).strip()[-60:]}"
def limit():
    a = agent(limit=64)
    try: r = a("Explain in detail how rain forms, in at least 500 words."); note = f"stop {r.stop_reason}"; ok = False
    except Exception as e: ok = type(e).__name__ == "MaxTokensReachedException"; note = type(e).__name__ + ": " + str(e)[:120]
    return a, ok, note
case("weather-1", weather); case("weather-2", weather); case("structured", structured); case("two-turns", turns); case("limit-64", limit)
