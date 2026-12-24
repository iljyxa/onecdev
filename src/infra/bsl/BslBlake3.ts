/**
 * Минимальная реализация BLAKE3 для служебных задач baseline bsl-analyzer:
 * проверки отпечатков записей и content-addressed имён объектов каталога baseline.
 * Формат baseline не переписывается этим модулем — хеши соответствуют
 * published-версии анализатора (v0.4.7+).
 */

const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const CHUNK_SIZE = 1024;

interface Output {
  readonly inputCv: Uint32Array;
  readonly blockWords: Uint32Array;
  readonly counter: number;
  readonly blockLen: number;
  readonly flags: number;
}

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function mix(state: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void {
  state[a] = (state[a] + state[b] + mx) >>> 0;
  state[d] = rotr(state[d] ^ state[a], 16);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr(state[b] ^ state[c], 12);
  state[a] = (state[a] + state[b] + my) >>> 0;
  state[d] = rotr(state[d] ^ state[a], 8);
  state[c] = (state[c] + state[d]) >>> 0;
  state[b] = rotr(state[b] ^ state[c], 7);
}

function round(state: Uint32Array, message: Uint32Array): void {
  mix(state, 0, 4, 8, 12, message[0], message[1]);
  mix(state, 1, 5, 9, 13, message[2], message[3]);
  mix(state, 2, 6, 10, 14, message[4], message[5]);
  mix(state, 3, 7, 11, 15, message[6], message[7]);
  mix(state, 0, 5, 10, 15, message[8], message[9]);
  mix(state, 1, 6, 11, 12, message[10], message[11]);
  mix(state, 2, 7, 8, 13, message[12], message[13]);
  mix(state, 3, 4, 9, 14, message[14], message[15]);
}

function compress(cv: Uint32Array, blockWords: Uint32Array, counter: number, blockLen: number, flags: number): Uint32Array {
  const state = new Uint32Array(16);
  state.set(cv, 0);
  state.set(IV, 8);
  state[12] = counter >>> 0;
  state[13] = Math.floor(counter / 0x100000000) >>> 0;
  state[14] = blockLen;
  state[15] = flags;
  let message = blockWords;
  for (let index = 0; index < 7; index++) {
    round(state, message);
    if (index < 6) {
      message = Uint32Array.from(MSG_PERMUTATION, (position) => message[position]);
    }
  }
  for (let index = 0; index < 8; index++) {
    state[index] ^= state[index + 8];
    state[index + 8] ^= cv[index];
  }
  return state;
}

function wordsFromBytes(bytes: Uint8Array): Uint32Array {
  const padded = new Uint8Array(64);
  padded.set(bytes.subarray(0, 64));
  const view = new DataView(padded.buffer);
  const words = new Uint32Array(16);
  for (let index = 0; index < 16; index++) {
    words[index] = view.getUint32(index * 4, true);
  }
  return words;
}

function bytesFromWords(words: Uint32Array): Buffer {
  const out = Buffer.alloc(words.length * 4);
  for (let index = 0; index < words.length; index++) {
    out.writeUInt32LE(words[index] >>> 0, index * 4);
  }
  return out;
}

function chunkOutput(chunk: Uint8Array, chunkCounter: number): Output {
  let cv = IV.slice();
  const blocks = Math.max(1, Math.ceil(chunk.length / 64));
  for (let block = 0; block < blocks - 1; block++) {
    const blockBytes = chunk.subarray(block * 64, block * 64 + 64);
    const state = compress(cv, wordsFromBytes(blockBytes), chunkCounter, 64, block === 0 ? CHUNK_START : 0);
    cv = state.slice(0, 8);
  }
  const last = chunk.subarray((blocks - 1) * 64);
  const flags = CHUNK_END | (blocks === 1 ? CHUNK_START : 0);
  return { inputCv: cv, blockWords: wordsFromBytes(last), counter: chunkCounter, blockLen: last.length, flags };
}

function outputCv(output: Output): Uint32Array {
  return compress(output.inputCv, output.blockWords, output.counter, output.blockLen, output.flags).slice(0, 8);
}

function parentOutput(leftCv: Uint32Array, rightCv: Uint32Array): Output {
  const blockWords = new Uint32Array(16);
  blockWords.set(leftCv, 0);
  blockWords.set(rightCv, 8);
  return { inputCv: IV.slice(), blockWords, counter: 0, blockLen: 64, flags: PARENT };
}

function tree(outputs: readonly Output[]): Output {
  if (outputs.length === 1) {
    return outputs[0];
  }
  let leftCount = 1;
  while (leftCount * 2 < outputs.length) {
    leftCount *= 2;
  }
  if (leftCount * 2 === outputs.length) {
    leftCount = outputs.length / 2;
  }
  const left = tree(outputs.slice(0, leftCount));
  const right = tree(outputs.slice(leftCount));
  return parentOutput(outputCv(left), outputCv(right));
}

export function blake3Hex(data: Uint8Array): string {
  const chunks: Output[] = [];
  if (data.length === 0) {
    chunks.push(chunkOutput(data, 0));
  } else {
    for (let offset = 0, chunkCounter = 0; offset < data.length; offset += CHUNK_SIZE, chunkCounter++) {
      chunks.push(chunkOutput(data.subarray(offset, Math.min(offset + CHUNK_SIZE, data.length)), chunkCounter));
    }
  }
  const root = tree(chunks);
  const state = compress(root.inputCv, root.blockWords, root.counter, root.blockLen, root.flags | ROOT);
  return bytesFromWords(state).subarray(0, 32).toString('hex');
}
