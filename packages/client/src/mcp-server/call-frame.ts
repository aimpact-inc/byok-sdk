import { oversizeToolResult } from '../mcp/frame-limit.js';
import type { McpServerRequestId } from './dispatch.js';

export function encodeToolResultFrame(
  id: McpServerRequestId,
  result: Record<string, unknown>,
  maxBytes: number,
): string {
  const frame = `${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`;
  const bytes = Buffer.byteLength(frame, 'utf8');
  if (bytes <= maxBytes) return frame;
  return `${JSON.stringify({ jsonrpc: '2.0', id, result: oversizeToolResult(bytes, maxBytes) })}\n`;
}
