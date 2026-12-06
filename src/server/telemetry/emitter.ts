import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  TelemetryEmitterContract,
  TelemetryEnvelope,
} from "../../../contracts/index.js";

const MAX_LOG_FILE_BYTES = 50 * 1024 * 1024; // 50 MB rotation threshold
const RING_BUFFER_LIMIT = 500;
const SCRUBBED_ATTRIBUTE_KEYS = new Set([
  "prompt",
  "messages",
  "note_content",
  "markdown",
  "raw_text",
  "chat_transcript",
  "imageAttachmentBase64",
]);

function scrubAttributes(
  attrs: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (SCRUBBED_ATTRIBUTE_KEYS.has(key)) {
      cleaned[key] = "[REDACTED]";
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      cleaned[key] = scrubAttributes(value as Record<string, unknown>);
    } else {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export class JsonlTelemetryEmitter implements TelemetryEmitterContract {
  private readonly logPath: string | null;
  private readonly buffer: TelemetryEnvelope[] = [];

  constructor(logPath?: string | null) {
    this.logPath = logPath ? path.resolve(logPath) : null;
    if (this.logPath) {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    }
  }

  public emit(
    event: Omit<TelemetryEnvelope, "timestamp" | "trace_id" | "span_id">,
  ): void {
    const envelope: TelemetryEnvelope = {
      timestamp: new Date().toISOString(),
      trace_id: randomBytes(16).toString("hex"),
      span_id: randomBytes(8).toString("hex"),
      event_name: event.event_name,
      capability: event.capability,
      severity: event.severity,
      duration_ms: Math.max(0, event.duration_ms),
      attributes: scrubAttributes(event.attributes),
    };

    this.buffer.push(envelope);
    if (this.buffer.length > RING_BUFFER_LIMIT) {
      this.buffer.shift();
    }

    if (this.logPath) {
      try {
        if (fs.existsSync(this.logPath)) {
          const stat = fs.statSync(this.logPath);
          if (stat.size >= MAX_LOG_FILE_BYTES) {
            fs.renameSync(this.logPath, `${this.logPath}.1`);
          }
        }
        fs.appendFileSync(this.logPath, `${JSON.stringify(envelope)}\n`, "utf8");
      } catch {
        // Non-fatal telemetry I/O guard so API paths never crash on disk logging
      }
    }
  }

  public getRecentEvents(limit = 100): readonly TelemetryEnvelope[] {
    const clamped = Math.max(1, Math.min(limit, RING_BUFFER_LIMIT));
    return this.buffer.slice(-clamped);
  }
}
