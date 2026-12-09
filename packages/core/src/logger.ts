type Level = "error" | "warn" | "info" | "debug";
const ORDER: Record<Level, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const SECRET_KEY = /token|secret|password|passwd|api[-_]?key|authorization|cookie/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1)]));
}

/**
 * JSON-lines logger on stderr. stdout is reserved for the MCP protocol in
 * stdio mode, so nothing here ever writes to it.
 */
export class Logger {
  constructor(private readonly level: Level = "info") {}

  private write(level: Level, message: string, fields?: Record<string, unknown>): void {
    if (ORDER[level] > ORDER[this.level]) return;
    const entry = { t: new Date().toISOString(), level, msg: message, ...(fields ? (redact(fields) as Record<string, unknown>) : {}) };
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields);
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields);
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields);
  }
  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields);
  }
}
