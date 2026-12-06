import React, { useState } from "react";
import {
  CheckCircle2,
  Download,
  Link2,
  Loader2,
  Pause,
  Play,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import {
  api,
  formatBytes,
  type IngestionJob,
  type LinkResolutionPreview,
} from "../api.js";

interface SmartIngestModalProps {
  readonly open: boolean;
  readonly jobs: readonly IngestionJob[];
  readonly onClose: () => void;
  readonly onTriggered: () => void;
}

export const SmartIngestModal: React.FC<SmartIngestModalProps> = ({
  open,
  jobs,
  onClose,
  onTriggered,
}) => {
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<LinkResolutionPreview | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const handleResolve = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    setLoading(true);
    setErrorMsg(null);
    setPreview(null);
    try {
      const res = await api.resolveIngestion(input.trim());
      setPreview(res);
      setSelectedCandidateId(res.recommendedCandidate?.id ?? res.candidates[0]?.id ?? "");
      onTriggered();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmRepo = async (repoId: string) => {
    if (!preview) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.confirmIngestionRepo(preview.job.id, repoId);
      setPreview(res);
      setSelectedCandidateId(res.recommendedCandidate?.id ?? res.candidates[0]?.id ?? "");
      onTriggered();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleStartDownload = async () => {
    if (!preview || !selectedCandidateId) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      await api.startIngestionDownload(preview.job.id, selectedCandidateId);
      setPreview(null);
      setInput("");
      onTriggered();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-400">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">
                Smart Model Ingestion (Hugging Face & X Posts)
              </h2>
              <p className="text-xs text-slate-400">
                Paste an HF repo URL, an X post URL, or a post snippet—auto-selects
                the optimal quantization for your 128 GB Apple Silicon memory.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 flex-1 space-y-5 overflow-y-auto pr-1">
          <form onSubmit={(e) => void handleResolve(e)} className="flex gap-2">
            <div className="relative flex-1">
              <Link2 className=" absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="https://huggingface.co/Qwen/Qwen3-32B or https://x.com/... status link"
                className="w-full rounded-xl border border-slate-700 bg-slate-900 py-2 pl-9 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
              />
            </div>
            <button
              type="submit"
              disabled={loading || !input.trim()}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              Analyze Link
            </button>
          </form>

          {errorMsg && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
              {errorMsg}
            </div>
          )}

          {/* Linkless X post repo confirmation step (REQ-ING-002) */}
          {preview && preview.job.status === "awaiting_confirmation" && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-950/20 p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                Confirm Target Hugging Face Repository
              </h3>
              <p className="mt-1 text-xs text-slate-300">
                No direct HF URL was present in the pasted text. Select a matching
                repository below to inspect variants:
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {preview.candidateRepos.map((repo) => (
                  <button
                    key={repo}
                    type="button"
                    onClick={() => void handleConfirmRepo(repo)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-indigo-300 hover:border-indigo-500 hover:bg-slate-800"
                  >
                    {repo}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Ranked Quantization Candidate Picker */}
          {preview && preview.candidates.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-xs text-slate-400">Resolved Repo: </span>
                  <span className="font-mono text-xs font-semibold text-indigo-300">
                    {preview.resolvedRepoId}
                  </span>
                </div>
                <span className="text-xs text-slate-400">
                  {preview.candidates.length} downloadable variants
                </span>
              </div>

              <div className="mt-3">
                <label className="block text-xs font-medium text-slate-300">
                  Selected Variant (Recommended pre-selected for 65% RAM headroom)
                </label>
                <select
                  value={selectedCandidateId}
                  onChange={(e) => setSelectedCandidateId(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                >
                  {preview.candidates.map((cand) => (
                    <option
                      key={cand.id}
                      value={cand.id}
                      disabled={cand.securityScanStatus === "unsafe"}
                    >
                      {cand.recommended ? "★ RECOMMENDED — " : ""}
                      {cand.fileName} ({formatBytes(cand.fileSizeBytes)} • est. RAM{" "}
                      {formatBytes(cand.estimatedRuntimeBytes)} •{" "}
                      {cand.securityScanTag}
                      {cand.communityConversion ? ` • via ${cand.repoId}` : ""})
                    </option>
                  ))}
                </select>
              </div>

              {(() => {
                const active = preview.candidates.find(
                  (c) => c.id === selectedCandidateId,
                );
                if (!active) return null;
                return (
                  <div className="mt-3 flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs">
                    <div>
                      <div className="flex items-center gap-2 font-medium text-white">
                        <span>{active.fileName}</span>
                        <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                          {active.securityScanTag}
                        </span>
                        {active.communityConversion && (
                          <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] text-indigo-300">
                            Community GGUF ({active.repoId})
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-slate-400">{active.rationale}</p>
                    </div>
                    <button
                      type="button"
                      disabled={loading || active.securityScanStatus === "unsafe"}
                      onClick={() => void handleStartDownload()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      <Download className="h-4 w-4" /> Download ({formatBytes(active.fileSizeBytes)})
                    </button>
                  </div>
                );
              })()}
            </div>
          )}

          {/* Active & Recent Ingestion Queue */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Ingestion & Download Queue
            </h3>
            {jobs.length === 0 ? (
              <p className="text-xs text-slate-500">No recent download jobs.</p>
            ) : (
              jobs.slice(0, 8).map((job) => {
                const pct =
                  job.totalBytes > 0
                    ? Math.min(100, Math.round((job.bytesDownloaded / job.totalBytes) * 100))
                    : 0;
                return (
                  <div
                    key={job.id}
                    className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="truncate font-medium text-slate-200">
                        {job.selectedCandidate?.fileName ??
                          job.resolvedRepoId ??
                          job.sourceInput}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] uppercase text-slate-300">
                          {job.status}
                        </span>
                        {job.status === "downloading" && (
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .controlIngestionJob(job.id, "pause")
                                .then(onTriggered)
                            }
                            className="rounded bg-amber-500/20 p-1 text-amber-300 hover:bg-amber-500/30"
                            title="Pause download"
                          >
                            <Pause className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {job.status === "paused" && (
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .controlIngestionJob(job.id, "resume")
                                .then(onTriggered)
                            }
                            className="rounded bg-emerald-500/20 p-1 text-emerald-300 hover:bg-emerald-500/30"
                            title="Resume via HTTP Range"
                          >
                            <Play className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {(job.status === "downloading" || job.status === "paused") && (
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .controlIngestionJob(job.id, "cancel")
                                .then(onTriggered)
                            }
                            className="rounded bg-rose-500/20 p-1 text-rose-300 hover:bg-rose-500/30"
                            title="Cancel"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {job.status === "completed" && (
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        )}
                      </div>
                    </div>

                    {(job.status === "downloading" ||
                      job.status === "paused" ||
                      job.status === "verifying") && (
                      <div className="mt-2">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                          <div
                            className="h-full bg-indigo-500 transition-all"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="mt-1 flex justify-between font-mono text-[11px] text-slate-400">
                          <span>
                            {formatBytes(job.bytesDownloaded)} /{" "}
                            {formatBytes(job.totalBytes)}
                          </span>
                          <span>{pct}%</span>
                        </div>
                      </div>
                    )}

                    {job.errorMessage && (
                      <p className="mt-1 text-rose-400">{job.errorMessage}</p>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
