/**
 * TestRegistry - deep-link dispatcher for Maestro e2e.
 *
 * Lets mctest://run/<op-id> URLs invoke the op fn directly, bypassing
 * UI scroll/tap/label-match. TestRunnerPage registers its ops table
 * on mount and App.tsx wires the appUrlOpen listener from @capacitor/app.
 *
 * Result format: { ok, data?, error?, _opId } written to the same
 * data-testid="result" element the UI uses - the "RESULT OK" / "RESULT
 * FAIL" status button reflects the latest run, which Maestro asserts
 * against with extendedWaitUntil.
 */
export type TestOpResult = { ok: boolean; data?: unknown; error?: string };

export type TestOp = {
  id: string;
  label: string;
  fn: () => Promise<TestOpResult>;
};

type ResultWriter = (jsonOrEmpty: string) => void;
type OpProvider = () => ReadonlyArray<TestOp>;

class TestRegistry {
  private opProvider: OpProvider | null = null;
  private writer: ResultWriter | null = null;
  private lastSeq = 0;
  private pendingOpId: string | null = null;

  setOpProvider(p: OpProvider | null) {
    this.opProvider = p;
    if (p && this.pendingOpId) {
      const opId = this.pendingOpId;
      this.pendingOpId = null;
      void this.run(opId);
    }
  }

  setResultWriter(w: ResultWriter | null) {
    this.writer = w;
  }

  has(id: string): boolean {
    return !!this.opProvider?.().find((o) => o.id === id);
  }

  /** Queue an op id to run as soon as the op table is registered. */
  enqueue(id: string) {
    if (this.opProvider) void this.run(id);
    else this.pendingOpId = id;
  }

  async run(id: string): Promise<void> {
    await this.runAndWait(id);
  }

  /**
   * Run an op and resolve to the structured result.
   *
   * Behaves identically to {@link run} from the writer's perspective
   * (still updates `data-testid="result"`), but additionally returns
   * the parsed `{ ok, data?, error?, _opId, _seq }` object so callers
   * driving the registry programmatically (e.g. Playwright via
   * `window.__mctest.runAndWait`) don't have to scrape the DOM to
   * read it back.
   */
  async runAndWait(
    id: string,
  ): Promise<TestOpResult & { _opId: string; _seq: number }> {
    const seq = ++this.lastSeq;
    const ops = this.opProvider?.() ?? [];
    const op = ops.find((o) => o.id === id);
    this.writer?.('');
    if (!op) {
      const out = {
        ok: false,
        error: `unknown op: ${id}`,
        _opId: id,
        _seq: seq,
      };
      this.writer?.(JSON.stringify(out));
      return out;
    }
    try {
      const r = await op.fn();
      const out = { ...r, _opId: id, _seq: seq };
      this.writer?.(JSON.stringify(out));
      return out;
    } catch (err: any) {
      const out = {
        ok: false,
        error: err?.message ?? String(err),
        _opId: id,
        _seq: seq,
      };
      this.writer?.(JSON.stringify(out));
      return out;
    }
  }

  /** List all registered op ids (for Playwright debug / listing). */
  list(): string[] {
    return (this.opProvider?.() ?? []).map((o) => o.id);
  }
}

export const testRegistry = new TestRegistry();

export function parseMcTestUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /^mctest:\/\/run\/([^/?#]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}
