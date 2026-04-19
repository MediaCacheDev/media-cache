/**
 * TestRegistry — deep-link dispatcher for Maestro e2e.
 *
 * Lets mctest://run/<op-id> URLs invoke the op fn directly, bypassing
 * UI scroll/tap/label-match. TestRunnerPage registers its ops table
 * on mount and App.tsx wires the appUrlOpen listener from @capacitor/app.
 *
 * Result format: { ok, data?, error?, _opId } written to the same
 * data-testid="result" element the UI uses — the "RESULT OK" / "RESULT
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
    const seq = ++this.lastSeq;
    const ops = this.opProvider?.() ?? [];
    const op = ops.find((o) => o.id === id);
    this.writer?.('');
    if (!op) {
      this.writer?.(
        JSON.stringify({
          ok: false,
          error: `unknown op: ${id}`,
          _opId: id,
          _seq: seq,
        }),
      );
      return;
    }
    try {
      const r = await op.fn();
      this.writer?.(JSON.stringify({ ...r, _opId: id, _seq: seq }));
    } catch (err: any) {
      this.writer?.(
        JSON.stringify({
          ok: false,
          error: err?.message ?? String(err),
          _opId: id,
          _seq: seq,
        }),
      );
    }
  }
}

export const testRegistry = new TestRegistry();

export function parseMcTestUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /^mctest:\/\/run\/([^/?#]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}
