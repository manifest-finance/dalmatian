// One JSON object per line, which CloudWatch Logs indexes. Never log request
// bodies or headers: they carry bearer tokens and channel secrets.
//
// Every line carries `component`: the function it came from, taken from the Lambda's own name
// (lookout-<env>-<component>), so a Logs Insights query across log groups can tell them apart. Local runs
// and tests have no function name and leave it out.
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  /** Something odd that is not a failure. Loggers without it fall back to `info` with `severity: "warn"`. */
  warn?(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** The component a Lambda named lookout-<env>-<component> logs as, or undefined outside Lambda. */
export function componentOf(functionName: string | undefined): string | undefined {
  return functionName ? (/^lookout-[a-z0-9]+-(.+)$/.exec(functionName)?.[1] ?? functionName) : undefined;
}

const component = componentOf(process.env.AWS_LAMBDA_FUNCTION_NAME);
const base = component ? { component } : {};

export const jsonLogger: Logger = {
  info: (msg, fields) => console.log(JSON.stringify({ level: "info", ...base, msg, ...fields })),
  warn: (msg, fields) => console.log(JSON.stringify({ level: "warn", ...base, msg, ...fields })),
  error: (msg, fields) => console.error(JSON.stringify({ level: "error", ...base, msg, ...fields })),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** Logs a warning through `logger.warn`, or through `info` with `severity: "warn"` when it has none. */
export function warn(logger: Logger, msg: string, fields: Record<string, unknown> = {}): void {
  if (logger.warn) logger.warn(msg, fields);
  else logger.info(msg, { ...fields, severity: "warn" });
}
