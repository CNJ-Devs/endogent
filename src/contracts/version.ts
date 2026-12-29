export interface CallToolOptions {
  expectedVersion?: string;
}

// Use a single opaque token on both transports. Lists and wildcard matches
// cannot identify the particular revision the caller saw.
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value) &&
    !/[",]/.test(value) && value !== "*" && !value.startsWith("W/");
}

export class VersionConflictError extends Error {
  readonly status = 409;
  readonly code = "version_conflict";
  readonly refreshRequired = true;

  constructor(readonly expectedVersion: string, readonly currentVersion: string) {
    super("Version conflict");
    this.name = "VersionConflictError";
    if (!isVersion(expectedVersion) || !isVersion(currentVersion)) throw new TypeError("Invalid version");
  }

  get data() {
    const { code, currentVersion, refreshRequired } = this;
    return { code, currentVersion, refreshRequired };
  }

  toRpcError() {
    return {
      code: -32009, message: this.message,
      data: { ...this.data, expectedVersion: this.expectedVersion, status: this.status },
    };
  }
}
