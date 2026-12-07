import { z } from "zod";

export const ContractErrorCodeSchema = z.enum([
  "UNSAFE_MODEL_BLOCKED",
  "BLACKLISTED_ENTITY_BLOCKED",
  "BLACKLIST_ACK_REQUIRED",
  "BLACKLIST_ENTRY_NOT_FOUND",
  "MEMORY_BUDGET_EXCEEDED",
  "UNCONFIRMED_WEIGHT_DELETION",
  "MODEL_NOT_FOUND",
  "INGESTION_JOB_NOT_FOUND",
  "ARENA_SESSION_NOT_FOUND",
  "ARENA_TURN_NOT_FOUND",
  "EXTERNAL_APP_NOT_FOUND",
  "BACKEND_UNAVAILABLE",
  "CLOUD_BUDGET_EXCEEDED",
  "INSUFFICIENT_DISK_SPACE",
  "CHECKSUM_MISMATCH",
  "LINK_RESOLUTION_FAILED",
  "CONFIRMATION_REQUIRED",
  "INVALID_ARENA_MODEL_COUNT",
  "ARENA_PANE_TIMEOUT",
  "EXTERNAL_LAUNCH_FAILED",
  "VALIDATION_ERROR",
]);
export type ContractErrorCode = z.infer<typeof ContractErrorCodeSchema>;

export interface ContractErrorDetails {
  readonly code: ContractErrorCode;
  readonly message: string;
  readonly requirementId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export class ContractDomainError extends Error {
  public readonly code: ContractErrorCode;
  public readonly requirementId?: string;
  public readonly metadata?: Readonly<Record<string, unknown>>;

  constructor(details: ContractErrorDetails) {
    super(details.message);
    this.name = "ContractDomainError";
    this.code = details.code;
    this.requirementId = details.requirementId;
    this.metadata = details.metadata;
  }
}
