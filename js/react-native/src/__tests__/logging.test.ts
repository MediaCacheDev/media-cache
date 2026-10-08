/**
 * The bridge's logging facade: gating, redaction, and the guarantee that a
 * broken sink cannot take the app down with it.
 *
 * These mirror the core's own logging tests. The duplication is deliberate -
 * this facade is a separate copy so that a native-only app need not install the
 * JavaScript engine, and a copy that is not tested is a copy that will drift.
 */
import { describe, it, expect, vi } from "vitest";

import { createLog, redactUrl, silentLog, type Logger } from "../logging";
import { LogEvent } from "../log-vocabulary";

function recordingSink(): { sink: Logger; records: Array<[string, string, unknown]> } {
  const records: Array<[string, string, unknown]> = [];
  return {
    records,
    sink: { log: (level, event, context) => records.push([level, event, context]) },
  };
}

describe("createLog gating", () => {
  it("drops records below the configured level", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: "warn" });

    log.trace(LogEvent.videoReadProgress);
    log.debug(LogEvent.bridgeCallFailed);
    log.info(LogEvent.lifecycleCreated);
    log.warn(LogEvent.apiMisuse);
    log.error(LogEvent.bridgeCallFailed);

    expect(records.map((r) => r[0])).toEqual(["warn", "error"]);
  });

  it("emits nothing at all when silent", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: "silent" });
    log.error(LogEvent.bridgeCallFailed);
    expect(records).toEqual([]);
  });

  it("reports the gate through enabled() so callers can skip building context", () => {
    const log = createLog({ sink: { log: () => {} }, level: "info" });
    expect(log.enabled("debug")).toBe(false);
    expect(log.enabled("info")).toBe(true);
    expect(log.enabled("error")).toBe(true);
  });

  it("defaults to warn when no level is configured", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink });
    log.info(LogEvent.lifecycleCreated);
    log.warn(LogEvent.apiMisuse);
    expect(records.map((r) => r[0])).toEqual(["warn"]);
  });

  it("never emits at all from the silent log", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    silentLog.warn(LogEvent.apiMisuse, { field: "cacheKey" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("createLog context", () => {
  it("merges child defaults under the call's own fields", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: "info" }).child({ cacheId: "c1", cacheKey: "from-default" });

    log.info(LogEvent.lifecycleCreated, { cacheKey: "from-call" });

    expect(records[0][2]).toEqual({ cacheId: "c1", cacheKey: "from-call" });
  });

  it("omits context entirely when a call passes none and there are no defaults", () => {
    const { sink, records } = recordingSink();
    createLog({ sink, level: "info" }).info(LogEvent.lifecycleCreated);
    expect(records[0][2]).toBeUndefined();
  });
});

describe("redaction", () => {
  it("strips the query string, which is where signatures live", () => {
    expect(redactUrl("https://cdn.test/v.mp4?X-Amz-Signature=deadbeef")).toBe(
      "https://cdn.test/v.mp4?…",
    );
  });

  it("strips embedded credentials", () => {
    expect(redactUrl("https://user:secret@cdn.test/v.mp4")).toBe("https://cdn.test/v.mp4");
  });

  it("leaves a clean URL untouched", () => {
    expect(redactUrl("https://cdn.test/v.mp4")).toBe("https://cdn.test/v.mp4");
  });

  it("redacts url-shaped fields and URL-valued cache keys by default", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: "info" });

    log.info(LogEvent.lifecycleCreated, {
      url: "https://cdn.test/a.mp4?sig=1",
      sourceUrl: "https://cdn.test/b.mp4?sig=2",
      cacheKey: "https://cdn.test/c.mp4?sig=3",
      field: "not-a-url?keep=this",
    });

    expect(records[0][2]).toEqual({
      url: "https://cdn.test/a.mp4?…",
      sourceUrl: "https://cdn.test/b.mp4?…",
      cacheKey: "https://cdn.test/c.mp4?…",
      field: "not-a-url?keep=this",
    });
  });

  it("can be turned off for a cache that logs to a trusted destination", () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: "info", redactUrls: false });
    log.info(LogEvent.lifecycleCreated, { url: "https://cdn.test/a.mp4?sig=1" });
    expect(records[0][2]).toEqual({ url: "https://cdn.test/a.mp4?sig=1" });
  });
});

describe("a broken sink", () => {
  it("does not propagate the throw to the caller", () => {
    const log = createLog({
      sink: {
        log: () => {
          throw new Error("sink is broken");
        },
      },
      level: "info",
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => log.info(LogEvent.lifecycleCreated)).not.toThrow();

    spy.mockRestore();
  });

  it("complains once rather than on every record", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = createLog({
      sink: {
        log: () => {
          throw new Error("sink is broken");
        },
      },
      level: "info",
    });

    log.info(LogEvent.lifecycleCreated);
    log.info(LogEvent.lifecycleCreated);
    log.info(LogEvent.lifecycleCreated);

    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
