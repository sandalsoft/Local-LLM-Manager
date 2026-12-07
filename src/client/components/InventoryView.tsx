import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  Lock,
  MessageSquarePlus,
  Pause,
  Play,
  Power,
  Search,
  ShieldCheck,
  ShieldX,
  Square,
  Trash2,
} from "lucide-react";
import type { ModelCategory, SecurityScanTag } from "../../../contracts/glossary.js";
import { api, ApiClientError, formatBytes, type ModelRecord } from "../api.js";
import { AlignmentBadge } from "./AlignmentBadge.js";

const ALL_CATEGORIES: ReadonlyArray<{ value: "all" | ModelCategory; label: string }> = [
  { value: "all", label: "All Categories" },
  { value: "general_purpose", label: "General" },
  { value: "coding", label: "Coding" },
  { value: "reasoning", label: "Reasoning" },
  { value: "vision", label: "Vision" },
  { value: "image_generation", label: "Image" },
  { value: "video_generation", label: "Video" },
  { value: "audio", label: "Audio" },
  { value: "embedding", label: "Embedding" },
];

function scanBadgeClasses(tag: SecurityScanTag): string {
  switch (tag) {
    case "safetensors-verified":
    case "gguf-verified":
    case "pickle-clean":
    case "hf-verified":
      return "border-emerald-500/40 bg-emerald-500/10 text-emerald-300";
    case "pickle-unsafe":
      return "border-rose-500/50 bg-rose-500/15 text-rose-300";
    case "scan-warning":
      return "border-amber-500/40 bg-amber-500/10 text-amber-300";
    default:
      return "border-slate-700 bg-slate-800 text-slate-300";
  }
}

function stateBadgeClasses(state: ModelRecord["runtimeState"]): string {
  switch (state) {
    case "downloading":
      return "bg-sky-500/20 text-sky-300 border-sky-500/40 animate-pulse";
    case "running":
      return "bg-emerald-500/20 text-emerald-300 border-emerald-500/40";
    case "paused":
      return "bg-amber-500/20 text-amber-300 border-amber-500/40";
    case "loading":
    case "stopping":
      return "bg-indigo-500/20 text-indigo-300 border-indigo-500/40 animate-pulse";
    case "error":
      return "bg-rose-500/20 text-rose-300 border-rose-500/40";
    default:
      return "bg-slate-800 text-slate-300 border-slate-700";
  }
}

interface InventoryViewProps {
  readonly models: readonly ModelRecord[];
  readonly selectedArenaIds: readonly string[];
  readonly onToggleArenaModel: (modelId: string) => void;
  readonly onOpenArenaWithModel: (modelId: string) => void;
  readonly onSelectModelDetail: (model: ModelRecord) => void;
  readonly onInventoryChanged: () => void;
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  models,
  selectedArenaIds,
  onToggleArenaModel,
  onOpenArenaWithModel,
  onSelectModelDetail,
  onInventoryChanged,
}) => {
  const [statusFilter, setStatusFilter] = useState<
    | "all"
    | "downloading"
    | "running"
    | "paused"
    | "downloaded"
    | "unrestricted"
    | "deprecated"
  >("all");
  const [categoryFilter, setCategoryFilter] = useState<"all" | ModelCategory>("all");
  const [search, setSearch] = useState("");
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [confirmCleanupId, setConfirmCleanupId] = useState<string | null>(null);
  const [memoryPromptModel, setMemoryPromptModel] = useState<{
    modelId: string;
    message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const filteredModels = useMemo(() => {
    return models.filter((m) => {
      if (statusFilter === "deprecated") {
        if (m.deprecationState !== "deprecated") return false;
      } else if (statusFilter === "unrestricted") {
        if (m.alignmentProfile !== "ablated" && m.alignmentProfile !== "uncensored") {
          return false;
        }
      } else if (statusFilter !== "all" && m.runtimeState !== statusFilter) {
        return false;
      }
      if (categoryFilter !== "all" && m.category !== categoryFilter) {
        return false;
      }
      if (search.trim()) {
        const q = search.toLowerCase();
        const hay = `${m.name} ${m.family} ${m.quantization ?? ""} ${m.alignmentProfile} ${m.securityScanTag} ${m.note?.markdown ?? ""} ${(m.note?.tags ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [models, statusFilter, categoryFilter, search]);

  const counts = useMemo(
    () => ({
      all: models.length,
      downloading: models.filter((m) => m.runtimeState === "downloading").length,
      running: models.filter((m) => m.runtimeState === "running").length,
      paused: models.filter((m) => m.runtimeState === "paused").length,
      downloaded: models.filter((m) => m.runtimeState === "downloaded").length,
      unrestricted: models.filter(
        (m) => m.alignmentProfile === "ablated" || m.alignmentProfile === "uncensored",
      ).length,
      deprecated: models.filter((m) => m.deprecationState === "deprecated").length,
    }),
    [models],
  );

  const runLifecycle = async (
    modelId: string,
    action: "load" | "pause" | "resume" | "unload",
    forceMemoryOverride = false,
  ) => {
    setBusyModelId(modelId);
    setActionError(null);
    setMemoryPromptModel(null);
    try {
      await api.transitionLifecycle({ modelId, action, forceMemoryOverride });
      onInventoryChanged();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "MEMORY_BUDGET_EXCEEDED") {
        setMemoryPromptModel({ modelId, message: err.message });
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyModelId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Status Summary Filter Pills + Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["all", `All (${counts.all})`],
              ["downloading", `Downloading (${counts.downloading})`],
              ["running", `Running (${counts.running})`],
              ["paused", `Paused (${counts.paused})`],
              ["downloaded", `Downloaded (${counts.downloaded})`],
              ["unrestricted", `Ablated / Uncensored (${counts.unrestricted})`],
              ["deprecated", `Deprecated (${counts.deprecated})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                statusFilter === key
                  ? "border-indigo-500 bg-indigo-500/20 text-indigo-200"
                  : "border-slate-800 bg-slate-900 text-slate-400 hover:border-slate-700 hover:text-slate-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-72">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search models, notes, scan tags..."
            className="w-full rounded-xl border border-slate-800 bg-slate-900 py-1.5 pl-9 pr-3 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden"
          />
        </div>
      </div>

      {/* Category Tabs */}
      <div className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3">
        {ALL_CATEGORIES.map((cat) => (
          <button
            key={cat.value}
            type="button"
            onClick={() => setCategoryFilter(cat.value)}
            className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              categoryFilter === cat.value
                ? "bg-slate-100 text-slate-950"
                : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"
            }`}
          >
            {cat.label}
          </button>
        ))}
      </div>

      {actionError && (
        <div className="flex items-center justify-between rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-rose-300 underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {memoryPromptModel && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/30 px-4 py-3 text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <span>{memoryPromptModel.message}</span>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() =>
                void runLifecycle(memoryPromptModel.modelId, "load", true)
              }
              className="rounded-lg bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-500"
            >
              Override Headroom & Load
            </button>
            <button
              type="button"
              onClick={() => setMemoryPromptModel(null)}
              className="rounded-lg border border-slate-700 px-3 py-1 text-slate-300"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Model Grid */}
      {filteredModels.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 py-16 text-center text-sm text-slate-400">
          No models match the active filters. Click <strong>Smart Ingest (HF / X)</strong> or{" "}
          <strong>Rescan</strong> to populate your inventory.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filteredModels.map((model) => {
            const isDownloading = model.runtimeState === "downloading";
            const isRunnableChat =
              !isDownloading &&
              (model.backend === "ollama" || model.backend === "llama_cpp") &&
              (model.category === "general_purpose" ||
                model.category === "coding" ||
                model.category === "reasoning" ||
                model.category === "vision");
            const inArena = selectedArenaIds.includes(model.id);

            return (
              <div
                key={model.id}
                className={`flex flex-col justify-between rounded-2xl border p-4 transition ${
                  isDownloading
                    ? "border-sky-500/40 bg-slate-900/70"
                    : model.deprecationState === "deprecated"
                      ? "border-amber-500/35 bg-slate-900/50"
                      : "border-slate-800 bg-slate-900/80 hover:border-slate-700"
                }`}
              >
                <div>
                  {/* Card Top Badges: State + Alignment Badge + Malware Scan Classification Tag */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium uppercase ${stateBadgeClasses(model.runtimeState)}`}
                      >
                        {isDownloading ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        )}
                        {model.runtimeState}
                      </span>

                      <AlignmentBadge
                        profile={model.alignmentProfile}
                        locked={model.alignmentLocked}
                      />
                    </div>

                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${
                        isDownloading
                          ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
                          : scanBadgeClasses(model.securityScanTag)
                      }`}
                      title={`Security scan status: ${model.securityScanStatus}`}
                    >
                      {isDownloading ? (
                        <Download className="h-3 w-3" />
                      ) : model.securityScanStatus === "unsafe" ? (
                        <ShieldX className="h-3 w-3" />
                      ) : (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      {isDownloading ? "scan-pending" : model.securityScanTag}
                    </span>
                  </div>

                  {/* Model Name & Spec Pills */}
                  <h3 className="mt-3 break-words text-sm font-semibold text-white">
                    {model.name}
                  </h3>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                    <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-slate-300">
                      {model.backend}
                    </span>
                    {model.parameterCountBillions !== null && (
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono">
                        {model.parameterCountBillions}B
                      </span>
                    )}
                    {model.quantization && (
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-indigo-300">
                        {model.quantization}
                      </span>
                    )}
                    {isDownloading ? (
                      <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-sky-300">
                        {formatBytes(model.fileSizeBytes)} on disk (partial)
                      </span>
                    ) : (
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-mono">
                        RAM ~{formatBytes(model.estimatedRamBytes)}
                      </span>
                    )}
                  </div>

                  {/* Category Picker */}
                  <div className="mt-3 flex items-center gap-2">
                    <select
                      value={model.category}
                      onChange={(e) =>
                        void api
                          .setCategory(model.id, e.target.value as ModelCategory)
                          .then(onInventoryChanged)
                      }
                      className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-xs text-slate-200"
                    >
                      {ALL_CATEGORIES.filter((c) => c.value !== "all").map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                    {model.categoryLocked && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] text-slate-400"
                        title="Category manually locked across rescans"
                      >
                        <Lock className="h-3 w-3" /> Locked
                      </span>
                    )}
                  </div>

                  {/* Deprecation Review Banner */}
                  {model.deprecationState === "deprecated" &&
                    model.deprecationReview && (
                      <div className="mt-3 rounded-xl border border-amber-500/40 bg-amber-950/25 p-3 text-xs">
                        <div className="flex items-center gap-1.5 font-semibold text-amber-300">
                          <Archive className="h-3.5 w-3.5 shrink-0" />
                          {model.deprecationReview.crossFamilyReview
                            ? "Suggested Cross-Family Replacement"
                            : "Deprecated by Newer Model"}
                        </div>
                        <p className="mt-1 text-slate-300">
                          {model.deprecationReview.rationale}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .deprecationAction(model.id, "dismiss")
                                .then(onInventoryChanged)
                            }
                            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
                          >
                            Keep Both (Dismiss)
                          </button>

                          {confirmCleanupId !== model.id ? (
                            <button
                              type="button"
                              onClick={() => setConfirmCleanupId(model.id)}
                              className="inline-flex items-center gap-1 rounded-lg bg-rose-600/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-rose-500"
                            >
                              <Trash2 className="h-3 w-3" /> Unload & Delete Old
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                void api
                                  .deprecationAction(model.id, "unload_and_delete")
                                  .then(() => {
                                    setConfirmCleanupId(null);
                                    onInventoryChanged();
                                  })
                              }
                              className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
                            >
                              Confirm Delete ({formatBytes(model.fileSizeBytes)})
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                  {/* Note Snippet */}
                  {model.note && model.note.markdown.trim() && (
                    <p className="mt-3 line-clamp-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5 text-xs text-slate-300">
                      {model.note.markdown}
                    </p>
                  )}
                </div>

                {/* Card Footer Actions */}
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
                  <div className="flex flex-wrap gap-1.5">
                    {isDownloading && (
                      <span className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-950/30 px-2.5 py-1 text-xs text-sky-300">
                        <Loader2 className="h-3 w-3 animate-spin" /> Waiting for
                        download to finish...
                      </span>
                    )}
                    {(model.backend === "ollama" || model.backend === "llama_cpp") && (
                      <>
                        {model.runtimeState === "downloaded" ||
                        model.runtimeState === "error" ? (
                          <button
                            type="button"
                            disabled={busyModelId === model.id}
                            onClick={() => void runLifecycle(model.id, "load")}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            <Power className="h-3 w-3" /> Load
                          </button>
                        ) : null}

                        {model.runtimeState === "running" && (
                          <button
                            type="button"
                            disabled={busyModelId === model.id}
                            onClick={() => void runLifecycle(model.id, "pause")}
                            className="inline-flex items-center gap-1 rounded-lg bg-amber-600/80 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                          >
                            <Pause className="h-3 w-3" /> Pause
                          </button>
                        )}

                        {model.runtimeState === "paused" && (
                          <button
                            type="button"
                            disabled={busyModelId === model.id}
                            onClick={() => void runLifecycle(model.id, "resume")}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600/80 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            <Play className="h-3 w-3" /> Resume
                          </button>
                        )}

                        {(model.runtimeState === "running" ||
                          model.runtimeState === "paused") && (
                          <button
                            type="button"
                            disabled={busyModelId === model.id}
                            onClick={() => void runLifecycle(model.id, "unload")}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                          >
                            <Square className="h-3 w-3" /> Unload
                          </button>
                        )}
                      </>
                    )}

                    {/* Contextual ComfyUI / OpenWebUI Launch Targets (REQ-ECO-003) */}
                    {model.externalLaunchTargets.map((target) => (
                      <a
                        key={target.appId}
                        href={target.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-xs text-indigo-300 hover:bg-indigo-500/20"
                      >
                        {target.label} <ExternalLink className="h-3 w-3" />
                      </a>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {isRunnableChat && (
                      <>
                        <button
                          type="button"
                          onClick={() => onOpenArenaWithModel(model.id)}
                          className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                        >
                          Chat
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleArenaModel(model.id)}
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs ${
                            inArena
                              ? "border-indigo-400 bg-indigo-500/25 text-indigo-200"
                              : "border-slate-700 text-slate-400 hover:bg-slate-800 hover:text-white"
                          }`}
                          title="Select for side-by-side LLM Arena (up to 4 models)"
                        >
                          <MessageSquarePlus className="h-3.5 w-3.5" />
                          {inArena ? "In Arena" : "+Arena"}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelectModelDetail(model)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
                    >
                      <FileText className="h-3.5 w-3.5" /> Notes
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
