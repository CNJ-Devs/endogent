import {
  LEGACY_VERSION, STATELESS_VERSION,
  type ConfirmRequest, type InputRequiredResult,
} from "../contracts/index.js";
import { isRecord, type ProtocolContext } from "./protocol.js";

export interface ConfirmationOptions {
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

/** Best effort exposes an unavailable channel to the caller. Only affirmative form input grants consent. */
export async function confirmAction(
  context: ProtocolContext,
  options: ConfirmationOptions,
): Promise<Confirmation> {
  const { mode, message, state, elicit } = options;
  if (mode !== "fail-closed" && mode !== "best-effort") throw new TypeError("Explicit confirmation mode required");
  if (!message.trim()) throw new TypeError("A confirmation message is required");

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
      return decision(await elicit(request));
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
        !Object.hasOwn(inputResponses, "confirm") || (await state.verify(requestState)) !== true) {
      return { status: "denied", allowed: false };
    }
    return decision(inputResponses.confirm);
  }

  const requestState = await state.issue();
  if (typeof requestState !== "string" || !requestState) throw new TypeError("Invalid confirmation state");
  return {
    status: "input_required",
    allowed: false,
    result: { resultType: "input_required", inputRequests: { confirm: request }, requestState },
  };
}
