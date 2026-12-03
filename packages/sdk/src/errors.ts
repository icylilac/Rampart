/** An error returned by the Rampart API, or a failure to reach it. */
export class RampartError extends Error {
  readonly name = "RampartError";
  constructor(
    message: string,
    /** Stable machine-readable code, e.g. "preflight_failed", "idempotency_conflict". */
    readonly code: string,
    /** HTTP status, or 0 when the request never got a response. */
    readonly status: number,
    /** Extra detail from the API (e.g. the pre-flight issues and fix-up XDR). */
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** A webhook whose signature or timestamp didn't check out. Respond 400. */
export class RampartSignatureError extends Error {
  readonly name = "RampartSignatureError";
}

/** A sponsored onboarding that didn't pass the check; nothing was signed. */
export class RampartSponsorshipError extends Error {
  readonly name = "RampartSponsorshipError";
  constructor(
    message: string,
    /** Every problem found, in words. */
    readonly problems: string[],
  ) {
    super(problems.length ? `${message} ${problems.join("; ")}` : message);
  }
}
