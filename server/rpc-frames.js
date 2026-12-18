export const RPC_MAX_BYTES = 8 * 1024 * 1024;

export function readRpcFrames(stream, onLine, onOverflow) {
  let chunks = [];
  let size = 0;
  let closed = false;
  stream.on('data', (data) => {
    if (closed) return;
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const frame = chunk.subarray(offset, end);
      size += frame.length;
      if (size > RPC_MAX_BYTES) {
        closed = true;
        chunks = [];
        onOverflow(new Error('JSON-RPC frame exceeds byte limit'));
        return;
      }
      if (frame.length) chunks.push(frame);
      if (newline < 0) return;
      const line = Buffer.concat(chunks, size).toString('utf8').trim();
      size = 0;
      chunks = [];
      if (line) onLine(line);
      offset = newline + 1;
    }
  });
  // A truncated final line or an overflow can hide a later call from the transcript.
  return () => closed || size !== 0;
}

export function rpcWrite(stream, message, done = () => {}) {
  const frame = JSON.stringify(message) + '\n';
  if (!stream.writable || stream.writableLength + Buffer.byteLength(frame) > RPC_MAX_BYTES) {
    done(new Error('JSON-RPC output unavailable or above queue limit'));
    return;
  }
  stream.write(frame, done);
}

export function validRpcMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || Array.isArray(msg)) return false;
  const hasId = msg.id == null || typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id));
  if (!hasId) return false;
  if (typeof msg.method === 'string') return msg.params == null || typeof msg.params === 'object';
  return msg.id != null && (Object.hasOwn(msg, 'result') !== Object.hasOwn(msg, 'error'));
}
