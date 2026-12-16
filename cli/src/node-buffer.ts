// Workers declares the global Buffer as any. The CLI runs in Node and uses its Buffer constructor.
declare const Buffer: BufferConstructor;
export const NodeBuffer = Buffer;
