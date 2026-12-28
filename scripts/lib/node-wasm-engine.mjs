// The Worker's wasm engine, loadable outside workerd. api/src/engine-wasm.js
// imports the .wasm as a CompiledWasm module binding, which only wrangler
// resolves; this adapter initialises the same @contentauth/c2pa-wasm build
// from disk and exposes the same read(bytes, mime, settings) seam, so tests
// exercise the engine production runs rather than the c2pa-node binding.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initSync, WasmReader } from '@contentauth/c2pa-wasm';

const require = createRequire(import.meta.url);
const blobBytes = new WeakMap();
if (typeof globalThis.FileReaderSync === 'undefined') {
    globalThis.FileReaderSync = class {
        readAsArrayBuffer(blob) {
            const u8 = blobBytes.get(blob);
            return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
        }
    };
}

let ready = false;
function init() {
    if (ready) return;
    initSync({ module: new WebAssembly.Module(readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm'))) });
    ready = true;
}

export const nodeWasmEngine = {
    init: async () => init(),
    async read(bytes, mime, settings) {
        init();
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const blob = new Blob([u8], { type: mime });
        blobBytes.set(blob, u8);
        let reader;
        try {
            reader = await WasmReader.fromBlob(mime, blob, settings ? JSON.stringify(settings) : null);
        } catch (e) {
            if (/jumbfnotfound/i.test(String(e && e.message ? e.message : e))) return null;
            throw e;
        }
        if (!reader) return null;
        const store = reader.manifestStore();
        return {
            store,
            resourceToBytes: (id) => reader.resourceToBytes(id),
            dispose: () => { try { reader.free(); } catch { } },
        };
    },
};
