const FRIENDLY_MESSAGES: Record<string, string> = {
  ERR_NETWORK: "Unable to connect. Check your connection and try again.",
  ECONNABORTED: "The request timed out. Please try again.",
  ETIMEDOUT: "The request timed out. Please try again.",
  ECONNREFUSED: "The service is temporarily unavailable. Please try again.",
  ERR_BAD_REQUEST: "The request could not be completed.",
  ERR_UNAUTHORIZED: "Please sign in and try again.",
  ERR_FORBIDDEN: "You don't have permission to do that.",
  ERR_NOT_FOUND: "The requested item could not be found.",
  ERR_TOO_MANY_REQUESTS: "Too many requests. Please wait and try again.",
  ERR_INTERNAL_SERVER: "Something went wrong. Please try again.",
};

const FALLBACK_MESSAGE = "Something went wrong. Please try again.";

function getErrorDetails(error: unknown): { message: string; code?: string } {
  if (typeof error === "string") return { message: error };

  if (error instanceof Error) {
    const candidate = error as Error & { code?: unknown };
    return {
      message: candidate.message,
      code: typeof candidate.code === "string" ? candidate.code : undefined,
    };
  }

  if (error && typeof error === "object") {
    const candidate = error as { message?: unknown; code?: unknown };
    return {
      message: typeof candidate.message === "string" ? candidate.message : "",
      code: typeof candidate.code === "string" ? candidate.code : undefined,
    };
  }

  return { message: "" };
}

function redactInternalIps(message: string): string {
  return message
    .replace(/\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "[internal IP]")
    .replace(/\b192\.168\.\d{1,3}\.\d{1,3}\b/g, "[internal IP]")
    .replace(/\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g, "[internal IP]")
    .replace(/\b169\.254\.\d{1,3}\.\d{1,3}\b/g, "[internal IP]")
    .replace(/\b0\.0\.0\.0\b/g, "[internal IP]")
    .replace(/\b(?:localhost|::1)\b/gi, "[internal host]")
    .replace(/\b(?:fc|fd)[\da-f]{2}:(?:[\da-f:]+)\b/gi, "[internal IP]")
    .replace(/\bfe80:(?:[\da-f:]+)\b/gi, "[internal IP]");
}

function redactPaths(message: string): string {
  return message
    .replace(/(?:[A-Za-z]:\\|\/)(?:[^\\/\s:]+[\\/])+[^\\/\s:]*/g, "[path]")
    .replace(/\b[\w.-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|java|go|rs):\d+(?::\d+)?\b/gi, "[path]");
}

export function getSafeErrorMessage(error: unknown): string {
  const { message, code } = getErrorDetails(error);
  const friendly = code ? FRIENDLY_MESSAGES[code] : undefined;
  if (friendly) return friendly;

  const firstLine = message.split(/\r?\n/)[0]?.replace(/^Error:\s*/i, "").trim() ?? "";
  if (!firstLine) return FALLBACK_MESSAGE;

  const sanitized = redactPaths(redactInternalIps(firstLine))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

  if (
    !sanitized ||
    /\b(?:exception|stack trace|traceback| at |undefined|null pointer)\b/i.test(sanitized)
  ) {
    return FALLBACK_MESSAGE;
  }

  return sanitized;
}
