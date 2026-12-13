/** @jest-environment node */
// Regression tests for resume file detection and text extraction, including Buffers sliced from a shared ArrayBuffer pool.
import fs from 'fs';
import path from 'path';
import { detectKind, extractText } from '../../src/services/resumeFile';

const fixture = (name: string): Buffer => fs.readFileSync(path.join(__dirname, '../fixtures', name));

function sliceWithDirtyPrefix(source: Buffer): Buffer {
  const prefix = Buffer.from('{"sessionVersion":0,"sub":"dirty-pool-prefix"}'.repeat(4));
  const combined = Buffer.alloc(prefix.length + source.length);
  prefix.copy(combined, 0);
  source.copy(combined, prefix.length);
  return combined.subarray(prefix.length);
}

describe('resumeFile extraction', () => {
  it('extracts text from a PDF Buffer even when it shares an ArrayBuffer with prior bytes', async () => {
    const sliced = sliceWithDirtyPrefix(fixture('resume-sample.pdf'));
    expect(sliced.byteOffset).toBeGreaterThan(0);
    expect(detectKind(sliced)).toBe('pdf');
    const text = await extractText(sliced, 'pdf');
    expect(text).toMatch(/Asha Rao/);
    expect(text).toMatch(/Python/);
  });

  it('extracts text from a DOCX Buffer even when it shares an ArrayBuffer with prior bytes', async () => {
    const sliced = sliceWithDirtyPrefix(fixture('resume-sample.docx'));
    expect(sliced.byteOffset).toBeGreaterThan(0);
    expect(detectKind(sliced)).toBe('docx');
    const text = await extractText(sliced, 'docx');
    expect(text).toMatch(/Brightlabs/);
    expect(text).toMatch(/Python/);
  });
});
