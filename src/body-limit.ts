/**
 * Request body cap for /mcp. The MCP transport parses the whole JSON body before any schema runs,
 * so an oversized payload would cost memory and CPU even though every field is bounded. The body is
 * read as a stream and refused as soon as it passes the cap, with or without a Content-Length.
 */

/** Above commit_files' 5 MiB total content plus JSON overhead; nothing legitimate is larger. */
export const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;

function tooLarge(maxBytes: number): Response {
  return new Response(JSON.stringify({ success: false, data: null, error: `payload_too_large: limit is ${maxBytes} bytes` }), {
    status: 413,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Returns the request with its body buffered, or a 413 response when it exceeds `maxBytes`. */
export async function boundRequestBody(request: Request, maxBytes: number): Promise<Request | Response> {
  if (request.body === null) return request;
  const declared = Number(request.headers.get("Content-Length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge(maxBytes);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: concat(chunks, total) });
}
