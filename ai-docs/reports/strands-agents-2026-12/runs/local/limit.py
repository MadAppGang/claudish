"""Does max_tokens hold? claudish serve against Ollama's own Anthropic endpoint."""
import json
from strands import Agent
from strands.models.anthropic import AnthropicModel
for where, url, mid in (("claudish", "http://127.0.0.1:4791", "ollama@lfm3:1.7b"), ("ollama-direct", "http://127.0.0.1:11434", "lfm3:1.7b"), ("claudish", "http://127.0.0.1:4791", "ollama@qwen2.5:0.5b"), ("ollama-direct", "http://127.0.0.1:11434", "qwen2.5:0.5b")):
    for limit in (20, 200):
        a = Agent(model=AnthropicModel(client_args={"base_url": url, "api_key": "unused"}, model_id=mid, max_tokens=limit), callback_handler=None)
        try:
            r = a("Explain in detail how rain forms."); o = {"stop": r.stop_reason, "out_tokens": r.metrics.accumulated_usage["outputTokens"]}
        except Exception as e: o = {"error": type(e).__name__, "text": str(e)[:160], "out_tokens": a.event_loop_metrics.accumulated_usage["outputTokens"]}
        print(json.dumps({"where": where, "model": mid, "max_tokens": limit, **o}), flush=True)
