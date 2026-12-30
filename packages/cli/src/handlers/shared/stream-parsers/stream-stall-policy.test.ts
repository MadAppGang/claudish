/** When a request gets a limit on a stream without content, and how long it is. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as logger from "../../../logger.js";
import { isLocalNetworkAddress } from "../connection-error.js";
import { resolveStreamStall } from "./stream-stall.js";

const spy = spyOn(logger, "log");
afterEach(() => spy.mockClear());

const resolve = (value?: string, local = false) =>
  resolveStreamStall({ env: { CLAUDISH_STREAM_STALL_MS: value }, local, provider: "Test Cloud" });

describe("the limit on a stream without content", () => {
  test("a cloud provider has 300 s", () => {
    expect(resolve()).toEqual({ limitMs: 300_000, provider: "Test Cloud" });
    expect(resolve(" ")).toEqual({ limitMs: 300_000, provider: "Test Cloud" });
  });

  test("the variable changes it, and 0 turns it off", () => {
    expect(resolve("1234")?.limitMs).toBe(1234);
    expect(resolve("0")).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  test.each(["-1", "ten", "5m", "Infinity"])("%s is ignored with a log line", (value) => {
    expect(resolve(value)?.limitMs).toBe(300_000);
    expect(spy.mock.calls.flat().join("\n")).toContain(`CLAUDISH_STREAM_STALL_MS=${value}`);
  });

  test("a value longer than a timer can hold does not fire at once", () => {
    expect(resolve("99999999999")?.limitMs).toBe(2 ** 31 - 1);
  });

  test("a local server has no limit, whatever the variable says", () => {
    for (const value of [undefined, "1234", "0", "ten"]) {
      expect(resolve(value, true)).toBeUndefined();
    }
  });
});

describe("an address on this machine or the local network", () => {
  test.each([
    "http://localhost:8000/v1",
    "http://127.0.0.1:1234",
    "http://0.0.0.0:8000",
    "http://10.1.2.3/v1",
    "http://172.16.0.1",
    "http://172.31.255.1",
    "http://192.168.1.20:11434",
    "http://169.254.1.1",
    "http://100.64.0.7:8000",
    "http://[::1]:8000",
    "http://[fd12::1]:8000",
    "http://[fe80::1]:8000",
    "http://[::ffff:127.0.0.1]:8000",
    "http://[::ffff:7f00:1]:8000",
    "http://[::ffff:0.0.0.0]:8000",
    "http://[::ffff:10.0.0.7]:8000",
    "http://[::ffff:172.16.0.1]:8000",
    "http://[::ffff:192.168.1.20]:8000",
    "http://[::ffff:100.64.0.7]:8000",
    "http://gpu-box:8000",
    "http://studio.local:1234",
    "http://host.docker.internal:11434",
    "http://box.tail1234.ts.net",
  ])("%s", (endpoint) => expect(isLocalNetworkAddress(endpoint)).toBe(true));

  test.each([
    "https://api.example.com/v1",
    "https://10.example.com",
    "https://localhost.example.com",
    "http://172.32.0.1",
    "http://100.128.0.1",
    "http://192.169.1.1",
    "http://8.8.8.8",
    "https://[2606:4700::1]/v1",
    "http://[::ffff:8.8.8.8]",
    "http://[::ffff:172.32.0.1]",
    "http://[::ffff:192.169.1.1]",
    "not a url",
  ])("not %s", (endpoint) => expect(isLocalNetworkAddress(endpoint)).toBe(false));
});
