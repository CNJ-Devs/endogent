import host from "./host.json" with { type: "json" };
import mcp from "./mcp.json" with { type: "json" };
import surface from "./surface.json" with { type: "json" };
import type {
  CspCase, DiscoverResult, HostProfile, InitializeRequest, InitializeResult,
  InputRequiredResult, ROUTING_PRECEDENCE, StatelessRequest,
} from "../contracts/index.js";

// The observed discovery probe preceded a legacy handshake. Payloads are
// reconstructed protocol examples, with no device identifiers or traffic logs.
export const mcpFixtures = mcp as unknown as {
  discover: StatelessRequest & { method: "server/discover" };
  initialize: InitializeRequest;
  initializeResult: InitializeResult;
  discoverResult: DiscoverResult;
  call: StatelessRequest;
  inputRequired: InputRequiredResult;
  retry: StatelessRequest;
};
export const hostFixtures = host as unknown as { profiles: HostProfile[]; precedence: typeof ROUTING_PRECEDENCE };
export const surfaceFixtures = surface as {
  mimeType: string;
  maxResourceBytes: number;
  maxToolResultBytes: number;
  cspCases: CspCase[];
};
