import { useState } from "react";
import type { OrganizationResult } from "./crew-organizer";
import type { EngineResult } from "./server";
import type { CrewCoverage } from "./crew-organizer-history";

export function CleanupAction({ cleanup, preview, audit }: { cleanup?: () => Promise<EngineResult<OrganizationResult>>; preview?: () => Promise<EngineResult<OrganizationResult>>; audit?: () => Promise<EngineResult<CrewCoverage>> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OrganizationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [coverage, setCoverage] = useState<CrewCoverage | null>(null);
  const [isPreview, setIsPreview] = useState(false);

  async function run() {
    if (busy || !cleanup) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setCoverage(null);
    setIsPreview(false);
    try {
      const response = await cleanup();
      if (response.ok) setResult(response.data);
      else setError(response.error.message);
    } catch {
      setError("Could not clean finished threads. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function runPreview() {
    if (busy || !preview || !audit) return;
    setBusy(true); setError(null); setResult(null); setCoverage(null); setIsPreview(true);
    try {
      const result = await preview();
      if (!result.ok) { setError(result.error.message); return; }
      const inventory = await audit();
      if (!inventory.ok) { setError(inventory.error.message); return; }
      setResult(result.data); setCoverage(inventory.data);
    } catch { setError("Could not preview finished threads. Please try again."); }
    finally { setBusy(false); }
  }

  const details = result?.entries.filter(entry => entry.outcome === "skipped" || entry.outcome === "error") ?? [];
  const hidden = (result?.omitted ?? 0) + Math.max(0, details.length - 10);
  return (
    <div className="mb-3 space-y-2">
      {preview && audit ? <button type="button" onClick={runPreview} disabled={busy} className="mr-2 rounded border border-border px-2 py-1 text-sm disabled:opacity-50">Preview finished threads</button> : null}
      {cleanup ? <button type="button" onClick={run} disabled={busy} className="rounded border border-border px-2 py-1 text-sm disabled:opacity-50">
        {busy ? "Cleaning…" : "Clean finished threads"}
      </button> : <p className="text-xs text-muted-foreground">Use the Postbox Organizer companion panel to clean up finished threads.</p>}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {result ? <div role="status" className="text-sm text-muted-foreground">
        <p>{isPreview ? `${result.eligible} eligible · ${result.skipped} skipped · ${result.errors} failed` : `${result.archived} archived · ${result.skipped} skipped · ${result.errors} failed`}</p>
        {coverage ? <div><p>{`${coverage.candidates} visible Postbox-looking threads · ${coverage.matched} matched · ${coverage.unmatched} unmatched`}</p>{coverage.entries.length ? <ul className="mt-1 list-inside list-disc">{coverage.entries.slice(0, 10).map(entry => <li key={entry.id} className="break-words">{`${entry.id}: ${entry.title}`}</li>)}</ul> : null}{coverage.unmatched > 10 ? <p>{`${coverage.unmatched - 10} additional unmatched threads not shown`}</p> : null}</div> : null}
        {details.length ? <ul className="mt-1 list-inside list-disc">{details.slice(0, 10).map((entry, index) => <li key={`${entry.threadId}-${index}`} className="break-words">{`Thread ${entry.threadId}: ${entry.reason}`}</li>)}</ul> : null}
        {hidden ? <p>{`${hidden} additional results not shown`}</p> : null}
      </div> : null}
    </div>
  );
}
