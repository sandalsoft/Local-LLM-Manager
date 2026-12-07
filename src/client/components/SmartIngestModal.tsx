import React, { useState } from "react";
import {
  Ban,
  CheckCircle2,
  Download,
  Link2,
  Loader2,
  Pause,
  Play,
  ShieldAlert,
  Sparkles,
  Unlock,
  X,
  XCircle,
} from "lucide-react";
import {
  api,
  ApiClientError,
  formatBytes,
  type BlacklistEntry,
  type IngestionJob,
  type LinkResolutionPreview,
} from "../api.js";
import { AlignmentBadge } from "./AlignmentBadge.js";
import {
  blacklistKindBadgeClasses,
  BlacklistRemovalModal,
} from "./BlacklistRemovalModal.js";

interface SmartIngestModalProps {
  readonly open: boolean;
  readonly jobs: readonly IngestionJob[];
  readonly onClose: () => void;
  readonly onTriggered: () => void;
  readonly onBlacklistChanged: () => void;
}

export const SmartIngestModal: React.FC<SmartIngestModalProps> = ({
  open,
  jobs,
  onClose,
  onTriggered,
  onBlacklistChanged,
}) => {
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<LinkResolutionPreview | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [blockedEntriesFromError, setBlockedEntriesFromError] = useState<
    readonly BlacklistEntry[]
  >([]);
  const [unblockEntries, setUnblockEntries] = useState<
    readonly BlacklistEntry[] | null
  >(null);

  if (!open) return null;

  const refreshPreview = async (existingPreview: LinkResolutionPreview) => {
    setLoading(true);
    setErrorMsg(null);
    setBlockedEntriesFromError([]);
    try {
      const res = existingPreview.resolvedRepoId
        ? await api.confirmIngestionRepo(
            existingPreview.job.id,
            existingPreview.resolvedRepoId,
          )
        : await api.resolveIngestion(existingPreview.job.sourceInput);
      setPreview(res);
      setSelectedCandidateId((prev) =>
        res.candidates.some((c) => c.id === prev)
          ? prev
          : (res.recommendedCandidate?.id ?? res.candidates[0]?.id ?? ""),
      );
      onTriggered();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleResolve = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;
    setLoading(true);
    setErrorMsg(null);
    setStatusMsg(null);
    setBlockedEntriesFromError([]);
    setPreview(null);
    try {
      const res = await api.resolveIngestion(input.trim());
      setPreview(res);
      setSelectedCandidateId(
        res.recommendedCandidate?.id ?? res.candidates[0]?.id ?? "",
      );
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
    setStatusMsg(null);
    setBlockedEntriesFromError([]);
    try {
      const res = await api.confirmIngestionRepo(preview.job.id, repoId);
      setPreview(res);
      setSelectedCandidateId(
        res.recommendedCandidate?.id ?? res.candidates[0]?.id ?? "",
      );
      onTriggered();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const captureError = (err: unknown) => {
    if (
      err instanceof ApiClientError &&
      err.code === "BLACKLISTED_ENTITY_BLOCKED" &&
      Array.isArray(err.metadata["matchedEntries"])
    ) {
      setBlockedEntriesFromError(
        err.metadata["matchedEntries"] as BlacklistEntry[],
      );
    } else {
      setBlockedEntriesFromError([]);
    }
    setErrorMsg(err instanceof Error ? err.message : String(err));
  };

  const handleStartDownload = async () => {
    if (!preview || !selectedCandidateId) return;
    setLoading(true);
    setErrorMsg(null);
    setStatusMsg(null);
    setBlockedEntriesFromError([]);
    try {
      await api.startIngestionDownload(preview.job.id, selectedCandidateId);
      setPreview(null);
      setInput("");
      onTriggered();
    } catch (err) {
      captureError(err);
    } finally {
      setLoading(false);
    }
  };

  const handleJobControl = async (
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ) => {
    setErrorMsg(null);
    setBlockedEntriesFromError([]);
    try {
      await api.controlIngestionJob(jobId, action);
      onTriggered();
    } catch (err) {
      captureError(err);
    }
  };

  const handleQuickBlacklistModel = async (
    fileName: string,
    repoId: string | null,
  ) => {
    if (!preview) return;
    setLoading(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.addBlacklistEntry({
        input: fileName,
        kind: "model",
        repoId,
      });
      setStatusMsg(
        `Blacklisted ${res.entries.map((e) => `${e.kind} "${e.target}"`).join(", ")}.`,
      );
      onBlacklistChanged();
      await refreshPreview(preview);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  };

  const handleQuickBlacklistRepo = async (repoId: string) => {
    if (!preview) return;
    setLoading(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.addBlacklistEntry({
        input: repoId,
        kind: "repo",
      });
      setStatusMsg(`Blacklisted repository "${res.primaryEntry.target}".`);
      onBlacklistChanged();
      await refreshPreview(preview);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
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
              <Link2 className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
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

          {statusMsg && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
              <span>{errorMsg}</span>
              {blockedEntriesFromError.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUnblockEntries(blockedEntriesFromError)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-500"
                >
                  <Unlock className="h-3.5 w-3.5" /> Remove from Blacklist...
                </button>
              )}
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
                {preview.candidateRepos.map((repo) => {
                  const owner = repo.split("/")[0]?.toLowerCase() ?? "";
                  const isRepoBlocked = preview.blacklistMatches.some(
                    (m) =>
                      (m.kind === "repo" &&
                        m.target.toLowerCase() === repo.toLowerCase()) ||
                      (m.kind === "user" && m.target.toLowerCase() === owner),
                  );
                  return (
                    <button
                      key={repo}
                      type="button"
                      onClick={() => void handleConfirmRepo(repo)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs ${
                        isRepoBlocked
                          ? "border-rose-500/40 bg-rose-950/30 text-rose-300 hover:border-rose-500"
                          : "border-slate-700 bg-slate-900 text-indigo-300 hover:border-indigo-500 hover:bg-slate-800"
                      }`}
                    >
                      {isRepoBlocked && <Ban className="h-3 w-3 text-rose-400" />}
                      {repo}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Ranked Quantization Candidate Picker */}
          {preview && preview.candidates.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs text-slate-400">Resolved Repo: </span>
                  <span className="font-mono text-xs font-semibold text-indigo-300">
                    {preview.resolvedRepoId}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {preview.resolvedRepoId && (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() =>
                        void handleQuickBlacklistRepo(preview.resolvedRepoId!)
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:border-rose-500/50 hover:text-rose-300"
                      title="Blacklist this Hugging Face repository"
                    >
                      <Ban className="h-3 w-3" /> Blacklist Repo
                    </button>
                  )}
                  <span className="text-xs text-slate-400">
                    {preview.candidates.length} downloadable variants
                  </span>
                </div>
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
                      {cand.blacklisted
                        ? "⛔ BLACKLISTED — "
                        : cand.recommended
                          ? "★ RECOMMENDED — "
                          : ""}
                      {cand.alignmentProfile === "ablated"
                        ? "[ABLATED] "
                        : cand.alignmentProfile === "uncensored"
                          ? "[UNCENSORED] "
                          : ""}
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

                const matchingBlacklistEntries = preview.blacklistMatches.filter(
                  (m) => active.blacklistEntryIds.includes(m.id),
                );
                const originRepoForCascade = active.communityConversion
                  ? (preview.resolvedRepoId ?? active.repoId)
                  : active.repoId;

                return (
                  <div className="mt-3 space-y-3">
                    <div
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-xs ${
                        active.blacklisted
                          ? "border-rose-500/40 bg-rose-950/30"
                          : "border-slate-800 bg-slate-950"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 font-medium text-white">
                          <span>{active.fileName}</span>
                          {active.blacklisted && (
                            <span className="inline-flex items-center gap-1 rounded border border-rose-500/50 bg-rose-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-rose-300">
                              <Ban className="h-3 w-3" /> Blacklisted
                            </span>
                          )}
                          <AlignmentBadge profile={active.alignmentProfile} />
                          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                            {active.securityScanTag}
                          </span>
                          {active.communityConversion && (
                            <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] text-indigo-300">
                              Community GGUF ({active.repoId})
                            </span>
                          )}
                        </div>
                        <p
                          className={`mt-1 ${
                            active.blacklisted ? "text-rose-300" : "text-slate-400"
                          }`}
                        >
                          {active.rationale}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {!active.blacklisted && (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() =>
                              void handleQuickBlacklistModel(
                                active.fileName,
                                originRepoForCascade,
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:border-rose-500/50 hover:text-rose-300"
                            title="Blacklist this model along with its repository and Hugging Face user"
                          >
                            <Ban className="h-3.5 w-3.5" /> Blacklist Model
                          </button>
                        )}

                        {active.blacklisted ? (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() =>
                              setUnblockEntries(
                                matchingBlacklistEntries.length > 0
                                  ? matchingBlacklistEntries
                                  : preview.blacklistMatches,
                              )
                            }
                            className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                          >
                            <Unlock className="h-4 w-4" /> Remove from Blacklist...
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={
                              loading || active.securityScanStatus === "unsafe"
                            }
                            onClick={() => void handleStartDownload()}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            <Download className="h-4 w-4" /> Download (
                            {formatBytes(active.fileSizeBytes)})
                          </button>
                        )}
                      </div>
                    </div>

                    {active.blacklisted && matchingBlacklistEntries.length > 0 && (
                      <div className="rounded-xl border border-rose-500/30 bg-rose-950/20 p-3 text-xs text-rose-200">
                        <div className="flex items-center gap-2 font-semibold text-rose-300">
                          <ShieldAlert className="h-4 w-4 shrink-0" />
                          Download Blocked by Active Blacklist Rules
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {matchingBlacklistEntries.map((entry) => (
                            <span
                              key={entry.id}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-[11px]"
                            >
                              <span
                                className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold uppercase ${blacklistKindBadgeClasses(entry.kind)}`}
                              >
                                {entry.kind}
                              </span>
                              <span className="text-white">{entry.target}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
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
                    ? Math.min(
                        100,
                        Math.round((job.bytesDownloaded / job.totalBytes) * 100),
                      )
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
                            onClick={() => void handleJobControl(job.id, "pause")}
                            className="rounded bg-amber-500/20 p-1 text-amber-300 hover:bg-amber-500/30"
                            title="Pause download"
                          >
                            <Pause className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {job.status === "paused" && (
                          <button
                            type="button"
                            onClick={() => void handleJobControl(job.id, "resume")}
                            className="rounded bg-emerald-500/20 p-1 text-emerald-300 hover:bg-emerald-500/30"
                            title="Resume via HTTP Range"
                          >
                            <Play className="h-3.5 w-3.5" />
                          </button>
                        )}
                        {(job.status === "downloading" ||
                          job.status === "paused") && (
                          <button
                            type="button"
                            onClick={() => void handleJobControl(job.id, "cancel")}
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

      <BlacklistRemovalModal
        open={unblockEntries !== null}
        entriesToRemove={unblockEntries ?? []}
        onClose={() => setUnblockEntries(null)}
        onRemoved={() => {
          setUnblockEntries(null);
          setErrorMsg(null);
          setBlockedEntriesFromError([]);
          setStatusMsg(
            "Removed blocking blacklist rule(s). You may now start or resume the download.",
          );
          onBlacklistChanged();
          if (preview) {
            void refreshPreview(preview);
          }
        }}
      />
    </div>
  );
};
