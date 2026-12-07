import React, { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Boxes, MessageSquare, RefreshCw, Sparkles } from "lucide-react";
import { api, type ModelRecord } from "./api.js";
import { ArenaView } from "./components/ArenaView.js";
import { BlacklistView } from "./components/BlacklistView.js";
import { EcosystemBar } from "./components/EcosystemBar.js";
import { InventoryView } from "./components/InventoryView.js";
import { ModelDetailDrawer } from "./components/ModelDetailDrawer.js";
import { SmartIngestModal } from "./components/SmartIngestModal.js";

export const App: React.FC = () => {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<
    "inventory" | "arena" | "blacklist"
  >("inventory");
  const [ingestOpen, setIngestOpen] = useState(false);
  const [detailModelId, setDetailModelId] = useState<string | null>(null);
  const [selectedArenaIds, setSelectedArenaIds] = useState<string[]>([]);
  const [rescanning, setRescanning] = useState(false);

  const inventoryQuery = useQuery({
    queryKey: ["inventory"],
    queryFn: api.getInventory,
    refetchInterval: 4000,
  });

  const ecosystemQuery = useQuery({
    queryKey: ["ecosystem"],
    queryFn: api.listEcosystemLinks,
    refetchInterval: 10000,
  });

  const jobsQuery = useQuery({
    queryKey: ["ingestionJobs"],
    queryFn: api.listIngestionJobs,
    refetchInterval: 2000,
  });

  const arenaSessionsQuery = useQuery({
    queryKey: ["arenaSessions"],
    queryFn: api.listArenaSessions,
  });

  const blacklistQuery = useQuery({
    queryKey: ["blacklist"],
    queryFn: api.listBlacklist,
  });

  const models = inventoryQuery.data?.models ?? [];
  const blacklistEntries = blacklistQuery.data?.entries ?? [];
  const detailModel: ModelRecord | null =
    models.find((m) => m.id === detailModelId) ?? null;

  const handleRescan = async () => {
    setRescanning(true);
    try {
      await api.refreshInventory();
      await queryClient.invalidateQueries({ queryKey: ["inventory"] });
    } finally {
      setRescanning(false);
    }
  };

  const handleToggleArenaModel = (modelId: string) => {
    setSelectedArenaIds((prev) =>
      prev.includes(modelId)
        ? prev.filter((x) => x !== modelId)
        : prev.length < 4
          ? [...prev, modelId]
          : prev,
    );
  };

  const handleOpenArenaWithModel = (modelId: string) => {
    setSelectedArenaIds((prev) =>
      prev.includes(modelId) ? prev : [modelId, ...prev].slice(0, 4),
    );
    setActiveTab("arena");
  };

  const activeDownloads = (jobsQuery.data?.jobs ?? []).filter(
    (j) => j.status === "downloading" || j.status === "verifying",
  ).length;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Header Navigation */}
      <header className="border-b border-slate-800 bg-slate-950/95 px-6 py-4 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-500/20">
              <Boxes className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">
                Local LLM Control Plane
              </h1>
              <p className="text-xs text-slate-400">
                Inventory • Malware Guard • Smart Deprecation • HF/X Ingest • Simultaneous LLM Arena
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <nav className="flex rounded-xl border border-slate-800 bg-slate-900 p-1">
              <button
                type="button"
                onClick={() => setActiveTab("inventory")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                  activeTab === "inventory"
                    ? "bg-slate-800 text-white shadow-xs"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                <Boxes className="h-3.5 w-3.5" /> Inventory ({models.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("arena")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                  activeTab === "arena"
                    ? "bg-slate-800 text-white shadow-xs"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5" /> Chat & Arena
                {selectedArenaIds.length > 0 && (
                  <span className="rounded-full bg-indigo-500/30 px-1.5 text-[10px] text-indigo-200">
                    {selectedArenaIds.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("blacklist")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                  activeTab === "blacklist"
                    ? "bg-slate-800 text-white shadow-xs"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                <Ban className="h-3.5 w-3.5" /> Blacklist
                {blacklistEntries.length > 0 && (
                  <span className="rounded-full bg-rose-500/30 px-1.5 text-[10px] text-rose-200">
                    {blacklistEntries.length}
                  </span>
                )}
              </button>
            </nav>

            <button
              type="button"
              onClick={() => setIngestOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-500"
            >
              <Sparkles className="h-3.5 w-3.5" /> Smart Ingest (HF / X)
              {activeDownloads > 0 && (
                <span className="ml-1 rounded-full bg-white/20 px-1.5 text-[10px]">
                  {activeDownloads}
                </span>
              )}
            </button>

            <button
              type="button"
              disabled={rescanning}
              onClick={() => void handleRescan()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${rescanning ? "animate-spin" : ""}`}
              />
              Rescan
            </button>
          </div>
        </div>
      </header>

      {/* Unified Memory & Sibling Local UIs Bar */}
      <EcosystemBar
        memoryBudget={inventoryQuery.data?.memoryBudget}
        links={ecosystemQuery.data?.links ?? []}
        onLinksChanged={() =>
          void queryClient.invalidateQueries({ queryKey: ["ecosystem"] })
        }
      />

      {/* Main Content */}
      <main className="mx-auto max-w-7xl px-6 py-6">
        {activeTab === "inventory" ? (
          <InventoryView
            models={models}
            selectedArenaIds={selectedArenaIds}
            onToggleArenaModel={handleToggleArenaModel}
            onOpenArenaWithModel={handleOpenArenaWithModel}
            onSelectModelDetail={(m) => setDetailModelId(m.id)}
            onInventoryChanged={() =>
              void queryClient.invalidateQueries({ queryKey: ["inventory"] })
            }
          />
        ) : activeTab === "arena" ? (
          <ArenaView
            models={models}
            memoryBudget={inventoryQuery.data?.memoryBudget}
            selectedModelIds={selectedArenaIds}
            onChangeSelectedModels={setSelectedArenaIds}
            sessions={arenaSessionsQuery.data?.sessions ?? []}
            onSessionsChanged={() => {
              void queryClient.invalidateQueries({ queryKey: ["arenaSessions"] });
              void queryClient.invalidateQueries({ queryKey: ["inventory"] });
            }}
          />
        ) : (
          <BlacklistView
            entries={blacklistEntries}
            onChanged={() =>
              void queryClient.invalidateQueries({ queryKey: ["blacklist"] })
            }
          />
        )}
      </main>

      <SmartIngestModal
        open={ingestOpen}
        jobs={jobsQuery.data?.jobs ?? []}
        onClose={() => setIngestOpen(false)}
        onTriggered={() => {
          void queryClient.invalidateQueries({ queryKey: ["ingestionJobs"] });
          void queryClient.invalidateQueries({ queryKey: ["inventory"] });
        }}
        onBlacklistChanged={() =>
          void queryClient.invalidateQueries({ queryKey: ["blacklist"] })
        }
      />

      <ModelDetailDrawer
        model={detailModel}
        onClose={() => setDetailModelId(null)}
        onUpdated={() =>
          void queryClient.invalidateQueries({ queryKey: ["inventory"] })
        }
        onBlacklistChanged={() =>
          void queryClient.invalidateQueries({ queryKey: ["blacklist"] })
        }
      />
    </div>
  );
};
