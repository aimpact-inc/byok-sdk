const encoder = new TextEncoder();

/** UTF-8 byte length of `text`, without relying on Node's `Buffer` global. */
export const utf8ByteLength = (text: string): number => encoder.encode(text).byteLength;
