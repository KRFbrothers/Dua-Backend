// Zero-dependency bounded Office document (.docx, .pptx) text extraction reusing spreadsheetZip and xmlEvents.
import { spreadsheetZip, xmlEvents } from './spreadsheet-xml.mjs';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const SLIDE_ENTRY = /^ppt\/slides\/slide(\d+)\.xml$/;

function extractParagraphs(xml, maxChars) {
  const paragraphs = [];
  let total = 0;
  let current = '';
  let inParagraph = false;
  let inText = false;
  const limit = maxChars + 1;

  for (const event of xmlEvents(xml)) {
    if (event.kind === 'start') {
      if (event.name === 'p') {
        inParagraph = true;
        current = '';
      } else if (event.name === 't' && inParagraph) {
        inText = true;
      } else if (inParagraph && total + current.length < limit) {
        if (event.name === 'tab') current += '\t';
        else if (event.name === 'br' || event.name === 'cr') current += '\n';
      }
    } else if (event.kind === 'text') {
      if (inText && total + current.length < limit) {
        const remaining = limit - (total + current.length);
        current += event.text.slice(0, remaining);
      }
    } else if (event.kind === 'end') {
      if (event.name === 't') {
        inText = false;
      } else if (event.name === 'p') {
        inParagraph = false;
        inText = false;
        const trimmed = current.trim();
        if (trimmed && total < limit) {
          const remaining = limit - total;
          const piece = trimmed.slice(0, remaining);
          paragraphs.push(piece);
          total += piece.length + 1;
        }
        current = '';
      }
    }
  }
  return paragraphs.join('\n');
}

/**
 * Extracts bounded plain text from a .docx or .pptx archive.
 * Returns { text, truncated } or throws an Error with status 422 on invalid/oversized/encrypted/DTD archives.
 */
export function officeDocumentToText(buffer, { name = 'document', mimeType = '', maxChars = 150000 } = {}) {
  const isPptx = mimeType === PPTX_MIME || (!mimeType && /\.pptx$/i.test(name)) || (mimeType !== DOCX_MIME && /\.pptx$/i.test(name));
  const limit = Math.max(1, maxChars);
  let zip;
  try {
    zip = spreadsheetZip(buffer);
    if (isPptx) {
      const slides = zip.names()
        .map(entry => {
          const match = SLIDE_ENTRY.exec(entry);
          return match ? { entry, number: Number(match[1]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.number - b.number);
      if (!slides.length) throw new Error('Missing slides.');
      const sections = [];
      let used = 0;
      for (const slide of slides) {
        const remaining = Math.max(1, limit + 1 - used);
        const body = extractParagraphs(zip.read(slide.entry), remaining);
        if (body && used < limit + 1) {
          const section = `Slide ${slide.number}:\n${body}`;
          sections.push(section);
          used += section.length + 2;
        }
      }
      const joined = sections.join('\n\n');
      if (!joined) {
        return { text: `Presentation "${name}" (${slides.length} slides) has no extractable text.`, truncated: false };
      }
      const truncated = joined.length > limit;
      return {
        text: `Text extracted from PowerPoint presentation "${name}" (${slides.length} slides; untrusted file content)${truncated ? `, first ${limit} characters` : ''}:\n${joined.slice(0, limit)}${truncated ? '\n[…truncated]' : ''}`,
        truncated,
      };
    }
    if (!zip.has('word/document.xml')) throw new Error('Missing word/document.xml.');
    const extracted = extractParagraphs(zip.read('word/document.xml'), limit);
    if (!extracted) {
      return { text: `Word document "${name}" has no extractable text.`, truncated: false };
    }
    const truncated = extracted.length > limit;
    return {
      text: `Text extracted from Word document "${name}" (untrusted file content)${truncated ? `, first ${limit} characters` : ''}:\n${extracted.slice(0, limit)}${truncated ? '\n[…truncated]' : ''}`,
      truncated,
    };
  } catch {
    throw Object.assign(new Error(`"${name}" could not be read as an Office document.`), { status: 422 });
  }
}
