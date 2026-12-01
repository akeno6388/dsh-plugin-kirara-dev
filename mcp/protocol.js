import { defaultLogger } from '../core/logger.js';

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 transport for MCP.
 * Uses newline-delimited JSON per MCP stdio specification.
 * All diagnostic logs go to stderr via logger; stdout is reserved strictly for JSON-RPC frames.
 */
export function createStdioTransport({
  input = process.stdin,
  output = process.stdout,
  logger = defaultLogger,
  onMessage,
  onClose,
} = {}) {
  let buffer = '';
  let closed = false;

  const send = (payload) => {
    if (closed) return;
    const line = JSON.stringify(payload) + '\n';
    output.write(line, 'utf8');
  };

  const handleLine = async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      logger.warn('[mcp] malformed JSON-RPC line:', err?.message || err);
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    if (typeof onMessage === 'function') {
      await onMessage(msg, send);
    }
  };

  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      Promise.resolve(handleLine(line)).catch((err) => {
        logger.error('[mcp] unhandled message error:', err?.stack || err);
      });
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (buffer.trim()) {
      const remaining = buffer;
      buffer = '';
      Promise.resolve(handleLine(remaining)).catch((err) => {
        logger.error('[mcp] unhandled trailing message error:', err?.stack || err);
      });
    }
    closed = true;
    if (typeof onClose === 'function') onClose();
  };

  input.setEncoding('utf8');
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('close', onEnd);

  return {
    send,
    close() {
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
    },
  };
}
