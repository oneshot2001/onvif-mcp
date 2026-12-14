import type { ImageContent, TextContent } from "@modelcontextprotocol/sdk/types.js";

// Commissioning applies this check to its reference frame. It establishes the JPEG start and end markers and nothing about the scene.
export function completeJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
}

export function snapshotContent(jpeg: Buffer, file: string, hash: string, aar: string): (ImageContent | TextContent)[] {
  const jpegValid = completeJpeg(jpeg);
  const text: TextContent = { type: "text", text: `${file} sha256:${hash.slice(0, 16)}…${jpegValid ? "" : " invalid JPEG"}${aar}` };
  return jpegValid
    ? [{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }, text]
    : [text];
}
