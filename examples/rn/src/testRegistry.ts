/**
 * TestRegistry — deep-link dispatcher for Detox e2e.
 *
 * Lets mctestrn://run/<op-id> URLs invoke the op fn directly, bypassing
 * UI scroll/tap/label-match. TestRunnerScreen registers its ops table
 * on mount and App.tsx wires the Linking handler.
 *
 * Result format: { ok, data?, error?, _opId } written to the same
 * testID="result" Text element the UI uses — Detox matches on _opId
 * so stale results from prior tests are ignored.
 *
 * Scheme note: the RN test app uses `mctestrn://` and the Ionic test
 * app uses `mctest://` so Android doesn't show an intent-chooser when
 * both apps are installed on the same emulator. iOS gates each custom
 * scheme with its own one-time confirmation dialog (see the Detox /
 * Maestro notes in AppDelegate / confirm-open.yaml).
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
  private pending: string[] = [];

  setOpProvider(p: OpProvider | null) {
    this.opProvider = p;
    this.flushPending();
  }

  setResultWriter(w: ResultWriter | null) {
    this.writer = w;
    this.flushPending();
  }

  /**
   * Flush any op-ids that arrived before the TestRunnerScreen mounted
   * (e.g. Detox `openURL` between launchApp and cache-init completing).
   * Called after both setters since order of registration isn't guaranteed.
   */
  private flushPending(): void {
    if (!this.opProvider || !this.writer || this.pending.length === 0) return;
    const queued = this.pending;
    this.pending = [];
    for (const id of queued) void this.run(id);
  }

  has(id: string): boolean {
    return !!this.opProvider?.().find((o) => o.id === id);
  }

  /**
   * Dispatch by id. If the ops table isn't registered yet, queue the id
   * and drain the queue when `setOpProvider` is next called. This is the
   * single entry point the Linking handler should use — it removes the
   * race between Detox `openURL` and the React tree mounting.
   */
  enqueue(id: string): void {
    if (this.opProvider && this.writer) {
      void this.run(id);
    } else {
      this.pending.push(id);
    }
  }

  async run(id: string): Promise<void> {
    await this.runAndWait(id);
  }

  /**
   * Run an op and resolve to the structured result.
   *
   * Behaves identically to {@link run} from the writer's perspective
   * (still updates the testID="result" Text element), but additionally
   * returns the parsed `{ ok, data?, error?, _opId, _seq }` object so
   * callers driving the registry programmatically (e.g. Playwright on
   * RN-Web via `window.__mctest.runAndWait`) don't have to scrape the
   * DOM to read it back.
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
  const m = /^mctestrn:\/\/run\/([^/?#]+)/.exec(url);
  return m ? decodeURIComponent(m[1]) : null;
}
