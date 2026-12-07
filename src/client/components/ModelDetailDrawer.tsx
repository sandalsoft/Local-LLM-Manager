import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import { AlertTriangle, Ban, CheckCircle2, ShieldAlert, Trash2, X } from "lucide-react";
import {
  api,
  formatBytes,
  type AlignmentProfile,
  type ModelRecord,
} from "../api.js";
import { AlignmentBadge } from "./AlignmentBadge.js";

interface ModelDetailDrawerProps {
  readonly model: ModelRecord | null;
  readonly onClose: () => void;
  readonly onUpdated: () => void;
  readonly onBlacklistChanged?: () => void;
}

export const ModelDetailDrawer: React.FC<ModelDetailDrawerProps> = ({
  model,
  onClose,
  onUpdated,
  onBlacklistChanged,
}) => {
  const [markdown, setMarkdown] = useState(model?.note?.markdown ?? "");
  const [tagsInput, setTagsInput] = useState(model?.note?.tags.join(", ") ?? "");
  const [previewMode, setPreviewMode] = useState(false);
  const [shaConfirmInput, setShaConfirmInput] = useState("");
  const [confirmDeleteStep, setConfirmDeleteStep] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  React.useEffect(() => {
    setMarkdown(model?.note?.markdown ?? "");
    setTagsInput(model?.note?.tags.join(", ") ?? "");
    setShaConfirmInput("");
    setConfirmDeleteStep(false);
    setStatusMsg(null);
    setErrorMsg(null);
  }, [model?.id]);

  if (!model) return null;

  const handleSaveNote = async () => {
    setErrorMsg(null);
    const tags = tagsInput
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      await api.saveNote(model.id, markdown, tags);
      setStatusMsg("Note saved and persisted by artifact fingerprint.");
      onUpdated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTrustOverride = async () => {
    setErrorMsg(null);
    try {
      await api.grantSecurityOverride(model.id, shaConfirmInput);
      setStatusMsg("SHA-256 trust override recorded for this exact file digest.");
      onUpdated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmedDelete = async () => {
    setErrorMsg(null);
    try {
      await api.deleteWeights(model.id);
      onUpdated();
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAlignmentChange = async (next: AlignmentProfile | null) => {
    setErrorMsg(null);
    try {
      await api.setAlignment(model.id, next);
      setStatusMsg(
        next === null
          ? "Alignment status reset to automatic keyword/tag detection."
          : `Alignment status manually locked to "${next}".`,
      );
      onUpdated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBlacklistModel = async () => {
    setErrorMsg(null);
    const fileBase = model.filePath
      ? model.filePath.split(/[/\\]/).pop() ?? model.name
      : model.name;
    try {
      const res = await api.addBlacklistEntry({
        input: fileBase,
        kind: "model",
      });
      setStatusMsg(
        `Added to blacklist: ${res.entries.map((e) => `${e.kind} "${e.target}"`).join(", ")}.`,
      );
      onBlacklistChanged?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-slate-950 p-6 shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-lg font-semibold text-white">{model.name}</h2>
            <p className="mt-0.5 font-mono text-xs text-slate-400">
              {model.backend} • {formatBytes(model.fileSizeBytes)} (est. RAM{" "}
              {formatBytes(model.estimatedRamBytes)})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 flex-1 space-y-6 overflow-y-auto pr-1">
          {statusMsg && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              {statusMsg}
            </div>
          )}
          {errorMsg && (
            <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {errorMsg}
            </div>
          )}

          {/* Security & Malware Scan Details */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Malware & Header Inspection
              </h3>
              <span className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-0.5 font-mono text-xs text-slate-200">
                {model.runtimeState === "downloading"
                  ? "scan-pending (downloading)"
                  : model.securityScanTag}
              </span>
            </div>
            {model.runtimeState === "downloading" && (
              <p className="mt-2 rounded-lg border border-sky-500/30 bg-sky-950/30 px-2.5 py-1.5 text-xs text-sky-300">
                Partial or in-progress download detected on disk (
                {formatBytes(model.fileSizeBytes)} written so far). Header and
                malware verification will run automatically once the file
                completes.
              </p>
            )}
            {model.sha256 && (
              <p className="mt-2 break-all font-mono text-[11px] text-slate-400">
                SHA-256: {model.sha256}
              </p>
            )}
            {model.filePath && (
              <p className="mt-1 break-all font-mono text-[11px] text-slate-500">
                Path: {model.filePath}
              </p>
            )}
            {model.securityScanFindings.length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-rose-300">
                {model.securityScanFindings.map((f, idx) => (
                  <li key={idx}>{f}</li>
                ))}
              </ul>
            )}

            {model.securityScanStatus === "unsafe" && (
              <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/40 p-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-rose-300">
                  <ShieldAlert className="h-4 w-4" />
                  Execution Blocked (`REQ-INV-004`)
                </div>
                <p className="mt-1 text-xs text-slate-300">
                  To override and trust this exact file, paste its full SHA-256
                  digest below:
                </p>
                <div className="mt-2 flex gap-2">
                  <input
                    value={shaConfirmInput}
                    onChange={(e) => setShaConfirmInput(e.target.value)}
                    placeholder={model.sha256 ?? "Enter file SHA-256"}
                    className="flex-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() => void handleTrustOverride()}
                    className="rounded bg-rose-600 px-3 py-1 text-xs font-medium text-white hover:bg-rose-500"
                  >
                    Trust Digest
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Alignment / Guardrail Profile Override */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Alignment / Guardrail Profile
              </h3>
              <AlignmentBadge
                profile={model.alignmentProfile}
                locked={model.alignmentLocked}
                showAligned
              />
            </div>
            <p className="mt-1.5 text-xs text-slate-400">
              Auto-detected from filename, repo, and note tags (`#ablated`,
              `#uncensored`), or override manually:
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(
                [
                  [null, "Auto-Detect"],
                  ["aligned", "Standard"],
                  ["ablated", "Ablated"],
                  ["uncensored", "Uncensored"],
                ] as const
              ).map(([val, label]) => {
                const isSelected =
                  val === null
                    ? !model.alignmentLocked
                    : model.alignmentLocked && model.alignmentProfile === val;
                const handleBlacklistModel = async () => {
    setErrorMsg(null);
    const fileBase = model.filePath
      ? model.filePath.split(/[/\\]/).pop() ?? model.name
      : model.name;
    try {
      const res = await api.addBlacklistEntry({
        input: fileBase,
        kind: "model",
      });
      setStatusMsg(
        `Added to blacklist: ${res.entries.map((e) => `${e.kind} "${e.target}"`).join(", ")}.`,
      );
      onBlacklistChanged?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
                  <button
                    key={label}
                    type="button"
                    onClick={() => void handleAlignmentChange(val)}
                    className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                      isSelected
                        ? "border-indigo-500 bg-indigo-500/20 text-indigo-200"
                        : "border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Persistent Markdown Notes */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Model Notes & Tags
              </h3>
              <button
                type="button"
                onClick={() => setPreviewMode((v) => !v)}
                className="text-xs text-indigo-400 hover:text-indigo-300"
              >
                {previewMode ? "Edit Markdown" : "Preview Markdown"}
              </button>
            </div>

            <div className="mt-3">
              <label className="block text-xs text-slate-400">
                Tags (comma-separated)
              </label>
              <input
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="favorite, fast-coder, local-rag"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
              />
            </div>

            <div className="mt-3">
              <label className="block text-xs text-slate-400">
                Markdown Notes (prompts, optimal temperature, observations)
              </label>
              {previewMode ? (
                <div className="prose prose-invert prose-sm mt-1 min-h-36 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-200">
                  <ReactMarkdown>{markdown || "*No notes yet.*"}</ReactMarkdown>
                </div>
              ) : (
                <textarea
                  rows={6}
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                  placeholder="Best with temp 0.6, top_p 0.95. Great at TypeScript refactors..."
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-white"
                />
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleSaveNote()}
              className="mt-3 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              Save Note
            </button>
          </section>

          {/* Confirmed Disk Weight Deletion & Download Blacklisting */}
          <section className="rounded-xl border border-rose-900/40 bg-rose-950/15 p-4">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-rose-300">
              Danger Zone — Weight Removal & Blacklist
            </h3>
            <p className="mt-1 text-xs text-slate-400">
              Unload and delete weights on disk, or blacklist this model (along
              with its repository and HF user) to prevent future downloads.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {!confirmDeleteStep ? (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteStep(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Unload & Delete Weights...
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void handleConfirmedDelete()}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
                  >
                    Confirm Permanent Delete ({formatBytes(model.fileSizeBytes)})
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteStep(false)}
                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void handleBlacklistModel()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-slate-950 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/15"
              >
                <Ban className="h-3.5 w-3.5" /> Blacklist Model (+ Repo & User)
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
