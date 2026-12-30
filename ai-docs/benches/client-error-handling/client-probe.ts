// Measures Claude Code's reaction to each status / in-stream error claudish could send.
// usage: bun client-probe.ts <scenario> <failCount|inf> <capMs> <outDir> [watchdog]
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [scenario, failArg, capArg, outRoot, watchdog] = process.argv.slice(2);
const failN = failArg === "inf" ? Infinity : Number(failArg);
const dir = join(
  outRoot,
  (process.env.PROBE_TUI === "1" ? "tui-" : "") + scenario + "-" + failArg + (watchdog ? "-wd" : "")
);
const home = join(dir, "home"),
  work = join(dir, "work");
mkdirSync(join(home, ".claude"), { recursive: true });
mkdirSync(work, { recursive: true });
const t0 = Date.now();
const reqs: any[] = [];
const bodies: any[] = [];
let main = 0;
const ev = (t: string, d: any) =>
  "event: " + t + "\ndata: " + JSON.stringify({ type: t, ...d }) + "\n\n";
const start = ev("message_start", {
  message: {
    id: "msg_" + t0,
    type: "message",
    role: "assistant",
    content: [],
    model: "mock",
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  },
});
const block = (i: number, b: any, d: any[], stop = true) =>
  ev("content_block_start", { index: i, content_block: b }) +
  d.map((x) => ev("content_block_delta", { index: i, delta: x })).join("") +
  (stop ? ev("content_block_stop", { index: i }) : "");
const end = (r: string) =>
  ev("message_delta", {
    delta: { stop_reason: r, stop_sequence: null },
    usage: { output_tokens: 5 },
  }) + ev("message_stop", {});
const text = (i: number, t: string, stop = true) =>
  block(i, { type: "text", text: "" }, [{ type: "text_delta", text: t }], stop);
const think = (i: number) =>
  block(i, { type: "thinking", thinking: "" }, [{ type: "thinking_delta", thinking: "pondering" }]);
const tool = (i: number, args: string, stop = true) =>
  block(
    i,
    { type: "tool_use", id: "toolu_" + Date.now(), name: "Bash", input: {} },
    [{ type: "input_json_delta", partial_json: args }],
    stop
  );
const ok = start + text(0, "RECOVERED ANSWER") + end("end_turn");
const err = (type: string, extra: any = {}) =>
  ev("error", { error: { type, message: "MOCK " + type + " message", ...extra } });
const J = (status: number, type: string, h: Record<string, string> = {}) =>
  new Response(
    JSON.stringify({ type: "error", error: { type, message: "MOCK " + status + " " + type } }),
    { status, headers: { "content-type": "application/json", ...h } }
  );
const S = (b: string) => new Response(b, { headers: { "content-type": "text/event-stream" } });
function fail(): Response {
  const [kind, a, b] = scenario.split("_");
  if (kind === "http") {
    // http_403 / http_403_noretry / http_429_retry
    const st = Number(a);
    const types: any = {
      400: "invalid_request_error",
      401: "authentication_error",
      402: "billing_error",
      403: "permission_error",
      404: "not_found_error",
      408: "timeout_error",
      413: "request_too_large",
      422: "invalid_request_error",
      429: "rate_limit_error",
      500: "api_error",
      503: "overloaded_error",
      504: "timeout_error",
      529: "overloaded_error",
    };
    return J(
      st,
      b === "conn" ? "connection_error" : types[st],
      b === "noretry" ? { "x-should-retry": "false" } : {}
    );
  }
  const pre: any = {
    none: "",
    start: start,
    think: start + think(0),
    text: start + text(0, "PARTIAL ANSWER TEXT"),
    opentext: start + text(0, "PARTIAL ANSWER TEXT", false),
    openthink:
      start +
      block(
        0,
        { type: "thinking", thinking: "" },
        [{ type: "thinking_delta", thinking: "pondering" }],
        false
      ),
    emptytext: start + block(0, { type: "text", text: "" }, []),
    emptythink: start + block(0, { type: "thinking", thinking: "" }, []),
    twotools:
      start +
      tool(0, '{"command":"touch RAN_COMPLETE","description":"x"}', true) +
      tool(1, '{"command":"touch RAN_PARTIAL', false),
    opentoolempty: start + tool(0, '{"command":"touch RAN_PARTIAL', false) + text(1, ""),
    stoppedtool: start + tool(0, '{"command":"touch RAN_PARTIAL'),
    textstoppedtool:
      start + text(0, "PARTIAL ANSWER TEXT") + tool(1, '{"command":"touch RAN_PARTIAL'),
    closedtool:
      start + text(0, "PARTIAL ANSWER TEXT") + tool(1, '{"command":"touch RAN_PARTIAL', false),
    tool: start + tool(0, '{"command":"touch RAN_PARTIAL', false),
    donetool: start + tool(0, '{"command":"touch RAN_COMPLETE","description":"x"}', true),
  };
  if (kind === "sse") {
    // sse_<pre>_<type>
    const ty: any = {
      api: "api_error",
      over: "overloaded_error",
      inv: "invalid_request_error",
      perm: "permission_error",
      rate: "rate_limit_error",
      auth: "authentication_error",
    };
    return S(pre[a] + err(ty[b]));
  }
  if (kind === "eof") return S(pre[a]); // stream closes, no terminal event
  if (kind === "stop")
    return S(
      pre[a] + ev("content_block_stop", { index: 0 }) + end(b === "max" ? "max_tokens" : "end_turn")
    );
  if (kind === "refuse") return S(pre[a] + end("refusal"));
  if (kind === "cutdone") return S(pre[a] + end("tool_use"));
  if (kind === "cut") return S(pre[a] + end("max_tokens")); // finished blocks, then max_tokens
  if (kind === "empty") return S(start + end(a === "max" ? "max_tokens" : "end_turn"));
  if (kind === "thinkonly")
    return S(start + think(0) + end(a === "max" ? "max_tokens" : "end_turn"));
  throw new Error(scenario);
}
const srv = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(r) {
    const u = new URL(r.url);
    const raw = await r.text();
    let body: any = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    if (u.pathname !== "/v1/messages") {
      reqs.push({ t: Date.now() - t0, path: r.method + " " + u.pathname });
      return u.pathname.endsWith("count_tokens")
        ? Response.json({ input_tokens: 10 })
        : Response.json({}, { status: 404 });
    }
    const isMain = (body.tools?.length ?? 0) > 0;
    const n = isMain ? ++main : 0;
    const bad = isMain && n <= failN;
    if (isMain) bodies.push(body);
    reqs.push({
      t: Date.now() - t0,
      main: isMain,
      n,
      bad,
      stream: body.stream ?? false,
      bytes: raw.length,
      tools: body.tools?.length ?? 0,
      keys: Object.keys(body).sort().join(","),
      max_tokens: body.max_tokens,
      beta: r.headers.get("anthropic-beta"),
      retry: r.headers.get("x-stainless-retry-count"),
      msgs: body.messages?.length,
      last: JSON.stringify(body.messages?.slice(-1)).slice(-160),
    });
    if (bad && body.stream) return fail();
    if (bad) return scenario.startsWith("http") ? fail() : J(500, "api_error");
    if (!body.stream)
      return Response.json({
        id: "m",
        type: "message",
        role: "assistant",
        model: "mock",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    return S(ok);
  },
});
const env: Record<string, string> = {
  PATH: process.env.PATH!,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  TERM: "xterm-256color",
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:" + srv.port,
  ANTHROPIC_AUTH_TOKEN: "mock-token-not-real",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};
if (watchdog) env.CLAUDE_CODE_RETRY_WATCHDOG = "1";
const tui = process.env.PROBE_TUI === "1";
let screen = "";
if (tui)
  writeFileSync(
    join(home, ".claude", ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      projects: {
        [require("node:fs").realpathSync(work)]: {
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true,
        },
      },
    })
  );
if (tui) delete env.CLAUDE_CODE_RETRY_WATCHDOG;
if (watchdog) env.CLAUDE_CODE_RETRY_WATCHDOG = "1";
const p: any = tui
  ? Bun.spawn(["claude", "--model", "mock-foreign-model", "Say hello."], {
      cwd: work,
      env,
      terminal: {
        cols: 120,
        rows: 40,
        data(_t: any, d: any) {
          screen += Buffer.from(d).toString();
        },
      },
    } as any)
  : Bun.spawn(
      [
        "claude",
        "-p",
        "Say hello.",
        "--model",
        "mock-foreign-model",
        "--dangerously-skip-permissions",
        "--output-format",
        "json",
      ],
      { cwd: work, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" }
    );
let capped = false;
const timer = setTimeout(() => {
  capped = true;
  p.kill("SIGKILL");
}, Number(capArg));
const [out, er] = await Promise.all([
  tui ? "" : new Response(p.stdout).text(),
  tui ? "" : new Response(p.stderr).text(),
]);
const code = await p.exited;
clearTimeout(timer);
srv.stop(true);
const recs: any[] = [];
const pj = join(home, ".claude", "projects");
if (existsSync(pj))
  for (const d of readdirSync(pj))
    for (const f of readdirSync(join(pj, d)))
      if (f.endsWith(".jsonl"))
        for (const l of readFileSync(join(pj, d, f), "utf8").split("\n"))
          if (l) {
            const x = JSON.parse(l);
            if (x.type === "assistant")
              recs.push({
                api: x.isApiErrorMessage ?? false,
                status: x.apiErrorStatus ?? x.error?.status,
                err: typeof x.error === "string" ? x.error : undefined,
                stop: x.message?.stop_reason,
                c: x.message?.content?.map(
                  (c: any) =>
                    c.type +
                    ":" +
                    (c.text ?? c.thinking ?? JSON.stringify(c.input) ?? "").slice(0, 160)
                ),
              });
            else if (x.type === "user" && Array.isArray(x.message?.content))
              recs.push({ user: JSON.stringify(x.message.content).slice(0, 200) });
            else if (x.type === "system")
              recs.push({
                sys: x.subtype,
                retry: x.retryAttempt,
                max: x.maxRetries,
                ms: x.retryInMs,
              });
          }
const m = reqs.filter((q) => q.main);
const diffs = bodies.slice(1).map((b, i) => {
  const a = bodies[i];
  const o: any = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = JSON.stringify(a[k]),
      y = JSON.stringify(b[k]);
    if (x !== y)
      o[k] = [
        (x ?? "absent").slice(0, 140) + "#" + (x?.length ?? 0),
        (y ?? "absent").slice(0, 140) + "#" + (y?.length ?? 0),
      ];
  }
  return o;
});
const sum = {
  diffs,
  betaSeq: m.map((q) => (q.beta ?? "").split(",").length),
  dropped: m.slice(1).map((q, i) =>
    (m[i].beta ?? "")
      .split(",")
      .filter((b: string) => !(q.beta ?? "").split(",").includes(b))
      .join("+")
  ),
  scenario,
  failArg,
  watchdog: !!watchdog,
  code,
  capped,
  ms: Date.now() - t0,
  mainRequests: m.length,
  gaps: m.slice(1).map((q, i) => q.t - m[i].t),
  streams: m.map((q) => q.stream),
  betas: [...new Set(m.map((q) => q.beta))],
  keys: [...new Set(m.map((q) => q.keys))],
  tools: m.map((q) => q.tools),
  max_tokens: m.map((q) => q.max_tokens),
  last: m.slice(1).map((q) => q.last),
  ran: readdirSync(work),
  recs,
  screen: screen
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g, " ")
    .replace(/\s+/g, " ")
    .slice(-900),
  out: out.slice(0, 700),
  er: er.slice(0, 300),
};
writeFileSync(join(dir, "summary.json"), JSON.stringify(sum, null, 1));
writeFileSync(join(dir, "requests.json"), JSON.stringify(reqs, null, 1));
console.log(JSON.stringify(sum));