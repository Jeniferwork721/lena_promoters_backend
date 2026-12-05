const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

let pdfParse = null;
try {
  pdfParse = require('pdf-parse');
} catch (_) {}

function extractDocxXmlText(buffer) {
  // Scan ZIP local file headers (PK\x03\x04) for word/document.xml
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    if (
      buffer[offset] !== 0x50 ||
      buffer[offset + 1] !== 0x4b ||
      buffer[offset + 2] !== 0x03 ||
      buffer[offset + 3] !== 0x04
    ) {
      break;
    }
    const compression = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const fileName = buffer.slice(nameStart, nameStart + nameLen).toString('utf8');

    if (fileName === 'word/document.xml' && compSize > 0 && dataStart + compSize <= buffer.length) {
      const raw = buffer.slice(dataStart, dataStart + compSize);
      const xmlBuf = compression === 8 ? zlib.inflateRawSync(raw) : raw;
      return xmlBuf
        .toString('utf8')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<w:br[^>]*\/>/g, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
    }

    if (compSize === 0) break;
    offset = dataStart + compSize;
  }
  return '';
}

async function extractTextFromFile(filePath, mimeType = '') {
  const ext = path.extname(filePath || '').toLowerCase();
  const buffer = fs.readFileSync(filePath);

  if (ext === '.pdf' || mimeType === 'application/pdf') {
    if (typeof pdfParse === 'function') {
      const parsed = await pdfParse(buffer);
      return parsed?.text || '';
    }
    if (pdfParse && typeof pdfParse.PDFParse === 'function') {
      const parser = new pdfParse.PDFParse({ data: buffer });
      const parsed = await parser.getText();
      return parsed?.text || '';
    }
    return '';
  }

  if (ext === '.docx' || mimeType.includes('officedocument.wordprocessingml')) {
    return extractDocxXmlText(buffer);
  }

  if (ext === '.txt' || ext === '.csv' || mimeType.startsWith('text/')) {
    return buffer.toString('utf8');
  }

  return '';
}

function detectQualification(text) {
  const t = text.toLowerCase();
  if (/\b(b\.?\s*e\b|b\.?\s*tech\b|bachelor of engineering|bachelor of technology)\b/i.test(t)) return 'B.E / B.Tech';
  if (/\b(mba|bba|bbm|master of business|bachelor of business)\b/i.test(t)) return 'MBA / BBA / BBM';
  if (/\b(m\.?\s*com|b\.?\s*com|bachelor of commerce|master of commerce)\b/i.test(t)) return 'B.Com / M.Com';
  if (/\b(mca|bca|b\.?\s*sc|m\.?\s*sc|computer applications)\b/i.test(t)) return 'B.Sc / BCA / MCA';
  if (/\b(diploma|iti|polytechnic)\b/i.test(t)) return 'Diploma / ITI';
  if (/\b(12th|hsc|higher secondary|\+2)\b/i.test(t)) return 'Higher Secondary (12th)';
  if (/\b(10th|sslc|matriculation)\b/i.test(t)) return 'SSLC (10th)';
  if (/\b(m\.?\s*a\b|m\.?\s*e\b|m\.?\s*tech|post\s*graduate)\b/i.test(t)) return 'Post Graduate (Other)';
  if (/\b(b\.?\s*a\b|graduate|degree)\b/i.test(t)) return 'Any Graduate';
  return '';
}

function detectExperience(text) {
  const yrMatch = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\s*(?:of\s*)?(?:experience|exp)?/i);
  if (yrMatch) {
    const yrs = parseFloat(yrMatch[1]);
    let level = 'Fresher';
    if (yrs > 0 && yrs < 1) level = 'Less than 1 Year';
    else if (yrs >= 1 && yrs <= 2) level = '1 - 2 Years';
    else if (yrs > 2 && yrs <= 5) level = '2 - 5 Years';
    else if (yrs > 5) level = '5+ Years';
    return { workExperience: level, experienceNote: `${yrMatch[1]} yrs experience` };
  }
  if (/\bfresher\b/i.test(text)) {
    return { workExperience: 'Fresher', experienceNote: '' };
  }
  return { workExperience: '', experienceNote: '' };
}

function detectLocation(text) {
  const labeled = text.match(/(?:location|address|city|place|native)\s*[:\-]\s*([^\n\r,;]{2,40})/i);
  if (labeled) return labeled[1].trim();
  const knownCities = [
    'Karaikudi', 'Coimbatore', 'Sivagangai', 'Pudukkottai', 'Madurai', 'Trichy',
    'Tiruchirappalli', 'Thanjavur', 'Dindigul', 'Chennai', 'Salem', 'Erode',
    'Tirunelveli', 'Vellore', 'Hosur', 'Nagercoil', 'Karur', 'Namakkal',
  ];
  for (const city of knownCities) {
    if (new RegExp(`\\b${city}\\b`, 'i').test(text)) {
      return city;
    }
  }
  return '';
}

function detectName(lines, email) {
  const joined = lines.slice(0, 12).join('\n');
  const labeled = joined.match(/(?:candidate\s*name|full\s*name|name)\s*[:\-]\s*([A-Za-z.\s]{2,50})/i);
  if (labeled) return labeled[1].trim();

  const emailPrefix = email ? email.split('@')[0].toLowerCase() : '';
  for (const line of lines.slice(0, 8)) {
    const clean = line.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 3 || clean.length > 45) continue;
    if (/^(resume|curriculum vitae|cv|bio[-\s]?data|profile|contact|summary|objective)$/i.test(clean)) continue;
    if (/@|\d{5,}|http|www\.|linkedin/i.test(clean)) continue;
    if (/^[A-Za-z][A-Za-z.\s]{1,42}$/.test(clean)) {
      const words = clean.split(/\s+/);
      if (words.length <= 4) return clean;
    }
  }
  if (emailPrefix && /^[a-z.]+$/.test(emailPrefix)) {
    return emailPrefix
      .split('.')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }
  return '';
}

async function parseResumeFile(filePath, mimeType = '') {
  try {
    const rawText = await extractTextFromFile(filePath, mimeType);
    if (!rawText || !rawText.trim()) return {};

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const emailMatch = rawText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    const email = emailMatch ? emailMatch[0].trim() : '';

    const phoneMatches = rawText.match(/(?:\+?91[\s-]*)?[6-9]\d{4}[\s-]?\d{5}/g) || [];
    const phones = Array.from(
      new Set(
        phoneMatches
          .map((p) => p.replace(/\D/g, '').slice(-10))
          .filter((p) => p.length === 10)
      )
    );

    const name = detectName(lines, email);
    const location = detectLocation(rawText);
    const qualification = detectQualification(rawText);
    const { workExperience, experienceNote } = detectExperience(rawText);

    const extracted = {};
    if (name) extracted.name = name;
    if (phones[0]) extracted.mobileNumber = phones[0];
    if (phones[1]) extracted.altNumber = phones[1];
    if (email) extracted.email = email;
    if (location) extracted.location = location;
    if (qualification) extracted.qualification = qualification;
    if (workExperience) extracted.workExperience = workExperience;
    if (experienceNote) extracted.experienceNote = experienceNote;

    return extracted;
  } catch (err) {
    console.warn('Resume parse skipped:', err?.message || err);
    return {};
  }
}

module.exports = { parseResumeFile };
