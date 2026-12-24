import test from 'node:test';
import assert from 'node:assert/strict';
import { pdfText, FileContextError } from '../src/core/file-context.mjs';
import { makePdf } from './files-helpers.mjs';

/** Minimal valid one-page PDF with an empty content stream (no extractable text, like a scanned page). */
function makeEmptyPagePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    '<< /Length 0 >>\nstream\n\nendstream',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const at = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map(at => String(at).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('pdfText extracts text from valid PDF bytes via unpdf', async () => {
  const bytes = makePdf('Invoice total 4200 rupees');
  const output = await pdfText(bytes, 'invoice.pdf', 500);
  assert.equal(
    output,
    'Text extracted from PDF "invoice.pdf" (1 pages; untrusted file content):\nInvoice total 4200 rupees',
  );
  assert.ok(!output.includes('[…truncated]'));
});

test('pdfText throws 422 FileContextError on malformed PDF bytes', async () => {
  const corrupt = Buffer.from('this is not a valid pdf document', 'utf8');
  await assert.rejects(
    pdfText(corrupt, 'broken.pdf', 500),
    err => {
      assert.ok(err instanceof FileContextError);
      assert.equal(err.status, 422);
      assert.equal(err.message, '"broken.pdf" could not be read as a PDF.');
      return true;
    },
  );
});

test('pdfText returns scanned-PDF fallback message when PDF has no extractable text', async () => {
  const emptyPdf = makeEmptyPagePdf();
  const output = await pdfText(emptyPdf, 'scan.pdf', 500);
  assert.equal(
    output,
    'PDF "scan.pdf" (1 pages) has no extractable text (it may be scanned images). Choose Dua/Gemini to read scanned PDFs.',
  );
});

test('pdfText truncates extracted text at maxChars with truncation marker', async () => {
  const bytes = makePdf('Alpha Beta Gamma Delta Epsilon Zeta Eta Theta');
  const output = await pdfText(bytes, 'long.pdf', 15);
  assert.equal(
    output,
    'Text extracted from PDF "long.pdf" (1 pages; untrusted file content), first 15 characters:\nAlpha Beta Gamm\n[…truncated]',
  );
});
