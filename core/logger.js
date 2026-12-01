/**
 * Stderr-only structured logger for core/ and mcp/.
 * Never writes to process.stdout so stdio JSON-RPC streams stay unpolluted.
 */

export function createLogger({
  sink = (line) => process.stderr.write(`${line}\n`),
  prefix = '[kirara-dev]',
} = {}) {
  const emit = (level, msg, ...rest) => {
    const extra = rest.length
      ? ' ' + rest.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
      : '';
    sink(`${prefix} [${level}] ${String(msg)}${extra}`);
  };
  return {
    info: (msg, ...rest) => emit('info', msg, ...rest),
    warn: (msg, ...rest) => emit('warn', msg, ...rest),
    error: (msg, ...rest) => emit('error', msg, ...rest),
    debug: (msg, ...rest) => emit('debug', msg, ...rest),
  };
}

export const defaultLogger = createLogger();
