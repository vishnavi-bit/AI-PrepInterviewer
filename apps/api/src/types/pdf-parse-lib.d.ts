// pdf-parse ships its entry point without types for this subpath; the package's own types cover the same function.
declare module 'pdf-parse/lib/pdf-parse.js' {
  import type PdfParse from 'pdf-parse';
  function pdf(dataBuffer: Buffer | Uint8Array, options?: PdfParse.Options): Promise<PdfParse.Result>;
  export default pdf;
}
