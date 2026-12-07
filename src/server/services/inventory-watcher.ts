import * as fs from "node:fs";
import * as path from "node:path";

export const MODEL_EXTENSIONS = new Set([
  ".gguf",
  ".safetensors",
  ".pt",
  ".pth",
  ".bin",
  ".ckpt",
  ".pkl",
  ".pickle",
]);

export const PARTIAL_DOWNLOAD_SUFFIXES = [
  ".part",
  ".partial",
  ".incomplete",
  ".crdownload",
  ".download",
  ".tmp",
  ".temp",
] as const;

export const IGNORED_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "logs",
  ".asep",
  "__pycache__",
  ".venv",
  "venv",
]);

export interface InspectedModelPath {
  readonly filePath: string;
  readonly canonicalTargetPath: string;
  readonly canonicalName: string;
  readonly isPartialSuffix: boolean;
}

/**
 * Inspects a filesystem path and determines whether it is a completed model weight artifact
 * or an in-progress partial download (`.part`, `.incomplete`, `.crdownload`, `.download`, `.tmp`,
 * hidden `rsync`/temp dotfile, Safari `.download` package, or `.aria2` active download).
 * Quarantined files (`*.quarantine`) are always excluded.
 */
export function inspectCandidateModelFilePath(
  rawFilePath: string,
): InspectedModelPath | null {
  const fullPath = path.resolve(rawFilePath);
  const base = path.basename(fullPath);
  const lowerBase = base.toLowerCase();

  if (lowerBase.endsWith(".quarantine") || lowerBase.endsWith(".aria2")) {
    return null;
  }

  const dir = path.dirname(fullPath);
  const parentName = path.basename(dir);

  // macOS Safari `.download` package directory: `Model.gguf.download/Model.gguf`
  if (parentName.toLowerCase().endsWith(".download")) {
    const bundleTargetName = parentName.slice(0, -".download".length);
    const bundleExt = path.extname(bundleTargetName).toLowerCase();
    const innerExt = path.extname(base).toLowerCase();
    if (MODEL_EXTENSIONS.has(bundleExt) && MODEL_EXTENSIONS.has(innerExt)) {
      return {
        filePath: fullPath,
        canonicalTargetPath: path.resolve(path.dirname(dir), bundleTargetName),
        canonicalName: bundleTargetName,
        isPartialSuffix: true,
      };
    }
  }

  // Standard model extension (non-dotfile)
  const directExt = path.extname(base).toLowerCase();
  if (!base.startsWith(".") && MODEL_EXTENSIONS.has(directExt)) {
    const hasAria2Sidecar = fs.existsSync(`${fullPath}.aria2`);
    return {
      filePath: fullPath,
      canonicalTargetPath: fullPath,
      canonicalName: base,
      isPartialSuffix: hasAria2Sidecar,
    };
  }

  // Partial download suffixes (with or without leading dot)
  const unhidden = base.startsWith(".") ? base.slice(1) : base;
  const lowerUnhidden = unhidden.toLowerCase();
  for (const suffix of PARTIAL_DOWNLOAD_SUFFIXES) {
    if (lowerUnhidden.endsWith(suffix)) {
      const stripped = unhidden.slice(0, unhidden.length - suffix.length);
      const modelExt = path.extname(stripped).toLowerCase();
      if (stripped && MODEL_EXTENSIONS.has(modelExt)) {
        return {
          filePath: fullPath,
          canonicalTargetPath: path.resolve(dir, stripped),
          canonicalName: stripped,
          isPartialSuffix: true,
        };
      }
    }
  }

  // Hidden atomic temp files from rsync/scp/curl (e.g. `.Qwen3-8B.gguf.a1B2c3`)
  if (base.startsWith(".")) {
    const rsyncMatch = unhidden.match(
      /^(.+\.(?:gguf|safetensors|pt|pth|bin|ckpt|pkl|pickle))\.[A-Za-z0-9_-]{4,12}$/i,
    );
    if (rsyncMatch?.[1]) {
      const stripped = rsyncMatch[1];
      return {
        filePath: fullPath,
        canonicalTargetPath: path.resolve(dir, stripped),
        canonicalName: stripped,
        isPartialSuffix: true,
      };
    }
  }

  return null;
}

interface DirectWriteTracker {
  lastSize: number;
  lastMtimeMs: number;
  confirmedGrowing: boolean;
  zeroByteChecks: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export class InventoryDirectoryWatcher {
  private readonly dirWatchers = new Map<string, fs.FSWatcher>();
  private readonly pendingAncestorWatchers = new Map<string, fs.FSWatcher>();
  private readonly directWriteTrackers = new Map<string, DirectWriteTracker>();
  private readonly activelyWritingPaths = new Set<string>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private progressThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProgressRefreshMs = 0;
  private closed = false;

  private readonly settleMs: number;
  private readonly probeMs: number;
  private readonly progressIntervalMs: number;

  constructor(
    private readonly scanDirectories: readonly string[],
    private readonly triggerRefresh: () => Promise<unknown>,
    settleMs = 1200,
  ) {
    this.settleMs = Math.max(100, settleMs);
    this.probeMs = Math.min(120, Math.max(30, Math.floor(this.settleMs / 4)));
    this.progressIntervalMs = Math.max(150, Math.min(1000, this.settleMs));
  }

  public isPathActivelyWriting(filePath: string): boolean {
    const resolved = path.resolve(filePath);
    return this.activelyWritingPaths.has(resolved);
  }

  public start(): void {
    if (this.closed) return;
    for (const rawDir of this.scanDirectories) {
      this.ensureDirectoryWatched(path.resolve(rawDir));
    }
  }

  public close(): void {
    this.closed = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.progressThrottleTimer) {
      clearTimeout(this.progressThrottleTimer);
      this.progressThrottleTimer = null;
    }
    for (const tracker of this.directWriteTrackers.values()) {
      if (tracker.timer) clearTimeout(tracker.timer);
    }
    this.directWriteTrackers.clear();
    this.activelyWritingPaths.clear();

    for (const watcher of this.dirWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this.dirWatchers.clear();

    for (const watcher of this.pendingAncestorWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // ignore close error
      }
    }
    this.pendingAncestorWatchers.clear();
  }

  private ensureDirectoryWatched(targetDir: string): void {
    if (this.closed || this.dirWatchers.has(targetDir)) return;

    if (fs.existsSync(targetDir)) {
      this.clearAncestorWatcher(targetDir);
      try {
        const watcher = fs.watch(
          targetDir,
          { recursive: true },
          (eventType, relFilename) => {
            this.handleFsEvent(targetDir, eventType, relFilename);
          },
        );
        watcher.on("error", () => {
          this.teardownDirWatcher(targetDir);
        });
        watcher.unref();
        this.dirWatchers.set(targetDir, watcher);
      } catch {
        // Fallback if platform or permissions disallow recursive watch on targetDir
      }
      return;
    }

    // Target directory does not exist yet (e.g. ~/models before first external download).
    // Watch nearest existing ancestor non-recursively to attach as soon as targetDir is created.
    this.watchNearestExistingAncestor(targetDir);
  }

  private watchNearestExistingAncestor(targetDir: string): void {
    if (this.closed || this.pendingAncestorWatchers.has(targetDir)) return;

    let ancestor = path.dirname(targetDir);
    while (ancestor !== path.dirname(ancestor) && !fs.existsSync(ancestor)) {
      ancestor = path.dirname(ancestor);
    }
    if (!fs.existsSync(ancestor)) return;

    try {
      const ancestorWatcher = fs.watch(
        ancestor,
        { recursive: false },
        () => {
          if (this.closed) return;
          if (fs.existsSync(targetDir)) {
            this.ensureDirectoryWatched(targetDir);
            this.scheduleFastRefresh(50);
          } else {
            // Intermediate directory may have been created; re-seat on deeper ancestor
            this.clearAncestorWatcher(targetDir);
            this.watchNearestExistingAncestor(targetDir);
          }
        },
      );
      ancestorWatcher.on("error", () => {
        this.clearAncestorWatcher(targetDir);
      });
      ancestorWatcher.unref();
      this.pendingAncestorWatchers.set(targetDir, ancestorWatcher);
    } catch {
      // Ignore if ancestor is not watchable
    }
  }

  private clearAncestorWatcher(targetDir: string): void {
    const existing = this.pendingAncestorWatchers.get(targetDir);
    if (existing) {
      this.pendingAncestorWatchers.delete(targetDir);
      try {
        existing.close();
      } catch {
        // ignore
      }
    }
  }

  private teardownDirWatcher(targetDir: string): void {
    const existing = this.dirWatchers.get(targetDir);
    if (existing) {
      this.dirWatchers.delete(targetDir);
      try {
        existing.close();
      } catch {
        // ignore
      }
    }
  }

  private handleFsEvent(
    rootDir: string,
    _eventType: string,
    relFilename: string | Buffer | null,
  ): void {
    if (this.closed) return;
    if (!relFilename) {
      this.scheduleFastRefresh(100);
      return;
    }

    const relStr =
      typeof relFilename === "string" ? relFilename : relFilename.toString("utf8");
    const segments = relStr.split(/[/\\]/).filter(Boolean);
    if (segments.some((seg) => IGNORED_WALK_DIRS.has(seg))) {
      return;
    }

    const lowerRel = relStr.toLowerCase();
    if (
      lowerRel.endsWith(".sqlite") ||
      lowerRel.endsWith(".sqlite-wal") ||
      lowerRel.endsWith(".sqlite-shm") ||
      lowerRel.endsWith(".quarantine")
    ) {
      return;
    }

    const fullPath = path.resolve(rootDir, relStr);

    // If rootDir itself was removed
    if (fullPath === rootDir && !fs.existsSync(rootDir)) {
      this.teardownDirWatcher(rootDir);
      this.watchNearestExistingAncestor(rootDir);
      this.scheduleFastRefresh(60);
      return;
    }

    // aria2c sidecar creation/deletion flips partial status on its companion weight file
    if (lowerRel.endsWith(".aria2")) {
      this.scheduleFastRefresh(50);
      return;
    }

    const inspected = inspectCandidateModelFilePath(fullPath);
    if (!inspected) {
      // Could be a newly moved-in directory containing models
      try {
        const st = fs.statSync(fullPath);
        if (st.isDirectory()) {
          this.scheduleFastRefresh(100);
        }
      } catch {
        // Vanished non-model file or directory
      }
      return;
    }

    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      stat = null;
    }

    // File deleted or renamed away (e.g. `model.gguf.part` renamed to `model.gguf`)
    if (!stat || !stat.isFile()) {
      this.clearDirectTracker(fullPath);
      this.scheduleFastRefresh(50);
      return;
    }

    // Explicit partial download file (`.part`, `.incomplete`, `.crdownload`, `.download`, `.tmp`, etc.)
    if (inspected.isPartialSuffix) {
      this.scheduleProgressRefresh();
      return;
    }

    // Direct model path (`.gguf`, `.safetensors`, etc.) — detect streaming writes vs settled files
    this.trackDirectModelWrite(fullPath, stat);
  }

  private trackDirectModelWrite(fullPath: string, stat: fs.Stats): void {
    const existing = this.directWriteTrackers.get(fullPath);

    if (!existing) {
      const initiallyEmpty = stat.size === 0;
      const tracker: DirectWriteTracker = {
        lastSize: stat.size,
        lastMtimeMs: stat.mtimeMs,
        confirmedGrowing: initiallyEmpty,
        zeroByteChecks: 0,
        timer: null,
      };
      this.directWriteTrackers.set(fullPath, tracker);

      if (initiallyEmpty) {
        this.activelyWritingPaths.add(fullPath);
        this.scheduleFastRefresh(35);
        this.armSettleCheck(fullPath, tracker, this.settleMs);
      } else {
        // Probe shortly after creation to distinguish an atomic rename/completed small drop from streaming growth
        this.armProbeCheck(fullPath, tracker);
      }
      return;
    }

    const grewOrChanged =
      stat.size !== existing.lastSize ||
      stat.mtimeMs !== existing.lastMtimeMs ||
      stat.size === 0;

    if (grewOrChanged) {
      existing.lastSize = stat.size;
      existing.lastMtimeMs = stat.mtimeMs;
      existing.confirmedGrowing = true;
      this.activelyWritingPaths.add(fullPath);
      this.scheduleProgressRefresh();
      this.armSettleCheck(fullPath, existing, this.settleMs);
    }
  }

  private armProbeCheck(fullPath: string, tracker: DirectWriteTracker): void {
    if (tracker.timer) clearTimeout(tracker.timer);
    tracker.timer = setTimeout(() => {
      if (this.closed) return;
      let currentStat: fs.Stats | null = null;
      try {
        currentStat = fs.statSync(fullPath);
      } catch {
        currentStat = null;
      }

      if (!currentStat || !currentStat.isFile()) {
        this.clearDirectTracker(fullPath);
        this.scheduleFastRefresh(40);
        return;
      }

      if (
        currentStat.size !== tracker.lastSize ||
        currentStat.mtimeMs !== tracker.lastMtimeMs ||
        tracker.confirmedGrowing
      ) {
        tracker.lastSize = currentStat.size;
        tracker.lastMtimeMs = currentStat.mtimeMs;
        tracker.confirmedGrowing = true;
        this.activelyWritingPaths.add(fullPath);
        this.scheduleFastRefresh(35);
        this.armSettleCheck(fullPath, tracker, this.settleMs);
      } else {
        // File arrived atomically at stable size — settle immediately as downloaded
        this.clearDirectTracker(fullPath);
        this.scheduleFastRefresh(25);
      }
    }, this.probeMs);
    tracker.timer.unref();
  }

  private armSettleCheck(
    fullPath: string,
    tracker: DirectWriteTracker,
    delayMs: number,
  ): void {
    if (tracker.timer) clearTimeout(tracker.timer);
    tracker.timer = setTimeout(() => {
      if (this.closed) return;
      let currentStat: fs.Stats | null = null;
      try {
        currentStat = fs.statSync(fullPath);
      } catch {
        currentStat = null;
      }

      if (!currentStat || !currentStat.isFile()) {
        this.clearDirectTracker(fullPath);
        this.scheduleFastRefresh(40);
        return;
      }

      const sizeOrMtimeChanged =
        currentStat.size !== tracker.lastSize ||
        currentStat.mtimeMs !== tracker.lastMtimeMs;

      if (
        sizeOrMtimeChanged ||
        (currentStat.size === 0 && tracker.zeroByteChecks < 3)
      ) {
        if (currentStat.size === 0 && !sizeOrMtimeChanged) {
          tracker.zeroByteChecks += 1;
        } else {
          tracker.zeroByteChecks = 0;
        }
        tracker.lastSize = currentStat.size;
        tracker.lastMtimeMs = currentStat.mtimeMs;
        this.scheduleProgressRefresh();
        this.armSettleCheck(fullPath, tracker, delayMs);
        return;
      }

      // Quiescent for full settle window: download/stream complete!
      this.clearDirectTracker(fullPath);
      this.scheduleFastRefresh(25);
    }, delayMs);
    tracker.timer.unref();
  }

  private clearDirectTracker(fullPath: string): void {
    const tracker = this.directWriteTrackers.get(fullPath);
    if (tracker?.timer) {
      clearTimeout(tracker.timer);
    }
    this.directWriteTrackers.delete(fullPath);
    this.activelyWritingPaths.delete(fullPath);
  }

  private scheduleFastRefresh(delayMs: number): void {
    if (this.closed) return;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.closed) return;
      this.lastProgressRefreshMs = Date.now();
      void this.triggerRefresh().catch(() => undefined);
    }, delayMs);
    this.refreshTimer.unref();
  }

  private scheduleProgressRefresh(): void {
    if (this.closed) return;
    const elapsed = Date.now() - this.lastProgressRefreshMs;
    if (elapsed >= this.progressIntervalMs) {
      this.scheduleFastRefresh(35);
      return;
    }
    if (this.progressThrottleTimer) return;
    const remaining = Math.max(40, this.progressIntervalMs - elapsed);
    this.progressThrottleTimer = setTimeout(() => {
      this.progressThrottleTimer = null;
      if (this.closed) return;
      this.lastProgressRefreshMs = Date.now();
      void this.triggerRefresh().catch(() => undefined);
    }, remaining);
    this.progressThrottleTimer.unref();
  }
}
