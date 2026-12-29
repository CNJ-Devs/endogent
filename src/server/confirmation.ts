import {
  LEGACY_VERSION, STATELESS_VERSION,
  type ConfirmRequest, type InputRequiredResult,
} from "../contracts/index.js";
import { canonicalizeJson, createMemoryApprovalStore, equalStrings, type ApprovalStore } from "./approval.js";
import { isRecord, type ProtocolContext } from "./protocol.js";

const memoryApprovals = createMemoryApprovalStore();

export interface ConfirmationOptions {
  /** Recompute from the authoritative snapshot on every round. */
  approvalDigest?: string;
  idempotencyKey?: string;
  input?: unknown;
  /** Unix milliseconds. A retry cannot extend the original deadline. */
  expiresAt?: number;
  approvalStore?: ApprovalStore;
  mode: "fail-closed" | "best-effort";
  message: string;
  elicit?: (request: ConfirmRequest) => Promise<unknown>;
  /** The application must issue and verify opaque state for this caller and operation.
   * An echoed string alone does not establish that a confirmation was requested. */
  state?: {
    issue(): string | Promise<string>;
    verify(value: string): boolean | Promise<boolean>;
  };
}

export type Confirmation =
  | { status: "confirmed"; allowed: true }
  | { status: "denied" | "unavailable"; allowed: false }
  | { status: "input_required"; allowed: false; result: InputRequiredResult };

export class ConfirmationUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("No usable MCP form confirmation channel", options);
  }
}

function hasForm({ capabilities }: ProtocolContext): boolean {
  const elicitation = capabilities.elicitation;
  return Object.hasOwn(capabilities, "elicitation") && isRecord(elicitation) &&
    (Object.keys(elicitation).length === 0 ||
      (Object.hasOwn(elicitation, "form") && isRecord(elicitation.form)));
}

function decision(value: unknown): Confirmation {
  if (isRecord(value) && value.action === "accept" && isRecord(value.content) &&
      Object.hasOwn(value.content, "confirm") && value.content.confirm === true) {
    return { status: "confirmed", allowed: true };
  }
  return { status: "denied", allowed: false };
}

const denied = Object.freeze({ status: "denied", allowed: false } as const);

export function validateConfirmation({ mode, message }: ConfirmationOptions): void {
  if (mode !== "fail-closed" && mode !== "best-effort") throw new TypeError("Explicit confirmation mode required");
  if (!message.trim()) throw new TypeError("A confirmation message is required");
}

/** Best effort exposes an unavailable channel to the caller. Only affirmative form input grants consent. */
export async function confirmAction(
  context: ProtocolContext,
  options: ConfirmationOptions,
): Promise<Confirmation> {
  const result = await checkConfirmation(context, options);
  return result.allowed ? { status: "confirmed", allowed: true } : result;
}

export async function checkConfirmation(
  context: ProtocolContext,
  options: ConfirmationOptions,
  serializedInput?: string,
): Promise<Confirmation & { expiresAt?: number }> {
  validateConfirmation(options);
  const { mode, message, state, elicit, approvalDigest, idempotencyKey, expiresAt,
    approvalStore = memoryApprovals } = options;
  const bound = "approvalDigest" in options || "idempotencyKey" in options || "input" in options ||
    "expiresAt" in options || "approvalStore" in options;
  if (bound && (typeof approvalDigest !== "string" || !approvalDigest.trim() ||
      (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) ||
      (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())))) return denied;
  const canonicalInput = serializedInput ?? ("input" in options ? canonicalizeJson(options.input) : undefined);

  const unavailable = (cause?: unknown): Confirmation => {
    if (mode === "fail-closed") throw new ConfirmationUnavailableError({ cause });
    return { status: "unavailable", allowed: false };
  };
  if (!hasForm(context)) return unavailable();
  const request: ConfirmRequest = {
    method: "elicitation/create",
    params: {
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", default: false } },
        required: ["confirm"],
      },
    },
  };

  if (context.protocolVersion === LEGACY_VERSION) {
    if (!elicit) return unavailable();
    try {
      const answer = await elicit(request);
      return expiresAt !== undefined && expiresAt <= Date.now() ? denied : decision(answer);
    } catch (error) {
      return unavailable(error);
    }
  }

  if (context.protocolVersion !== STATELESS_VERSION || !state ||
      !["tools/call", "prompts/get", "resources/read"].includes(context.method)) {
    return unavailable();
  }
  if ("requestState" in context || "inputResponses" in context) {
    const { requestState, inputResponses } = context;
    if (typeof requestState !== "string" || !requestState || !isRecord(inputResponses) ||
        !Object.hasOwn(inputResponses, "confirm")) return denied;
    if (approvalDigest !== undefined) {
      const binding = await approvalStore.get(requestState);
      if (!binding || typeof binding.state !== "string" || !binding.state ||
          typeof binding.approvalDigest !== "string" ||
          !equalStrings(binding.approvalDigest, approvalDigest) ||
          binding.idempotencyKey !== idempotencyKey || binding.canonicalInput !== canonicalInput ||
          !Number.isFinite(binding.expiresAt) || binding.expiresAt <= Date.now()) return denied;
      const deadline = Math.min(binding.expiresAt, expiresAt ?? Infinity);
      if ((await state.verify(binding.state)) !== true || deadline <= Date.now()) return denied;
      const answer = decision(inputResponses.confirm);
      return answer.allowed ? { ...answer, expiresAt: deadline } : answer;
    }
    if ((await state.verify(requestState)) !== true) return denied;
    return decision(inputResponses.confirm);
  }

  const issued = await state.issue();
  if (typeof issued !== "string" || !issued) throw new TypeError("Invalid confirmation state");
  const requestState = approvalDigest === undefined ? issued : await approvalStore.issue({
    state: issued, approvalDigest, expiresAt: expiresAt ?? Date.now() + 300_000,
    ...(idempotencyKey !== undefined && { idempotencyKey }),
    ...(canonicalInput !== undefined && { canonicalInput }),
  });
  if (typeof requestState !== "string" || !requestState) throw new TypeError("Invalid confirmation state");
  return {
    status: "input_required",
    allowed: false,
    result: { resultType: "input_required", inputRequests: { confirm: request }, requestState },
  };
}
