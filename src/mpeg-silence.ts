import { Buffer } from 'node:buffer';

/** A quarter of a second of silence as MP3: complete frames with nothing in
 * them. It stands in for the sound where only a tag is worked on. */
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0xc4]);
export const silence = new Uint8Array(Buffer.concat(Array(12).fill(frame)));
