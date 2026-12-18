/**
 * Lazy LiteParse WASM adapter.
 *
 * Loaded only when a PDF/image actually needs parsing, so the WASM binary
 * never lands in the initial bundle. OCR models (Latin script + layout) are
 * downloaded from Hugging Face on first use and kept in the HTTP/Cache API
 * cache afterwards, per the upstream docs.
 */
export async function parsePdfToMarkdown(
  bytes: Uint8Array,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const [{ default: init, LiteParse, OcriaNano }, { default: wasmUrl }] = await Promise.all([
    import('@llamaindex/liteparse-wasm'),
    import('@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm?url'),
  ]);
  onProgress?.('Loading PDF parser…');
  await init(wasmUrl);
  onProgress?.('Downloading OCR models (first use only)…');
  const ocria = await OcriaNano.fromUrl({ scripts: ['latin'], layout: true });
  const parser = LiteParse.withOcriaNano(
    { ocrEnabled: true, outputFormat: 'markdown', keepHeadersFooters: false },
    ocria,
  );
  onProgress?.('Parsing document…');
  const result = await parser.parse(bytes);
  const text = result.text?.trim();
  if (!text) throw new Error('No text could be extracted from this document.');
  return text;
}
