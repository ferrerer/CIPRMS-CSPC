'use strict';
// AI document extraction with Gemini (2026-11-27, panel recommendation: "Consider using AI in extracting text,
// instead of OCR API").
//
// Gemini reads the uploaded file itself (PDF / JPG / PNG sent as inline data; DOCX as its extracted text) and
// returns BOTH a full transcription and the structured fields the OCR review form already uses. The result is
// merged onto the regular extractFields() output, so every downstream consumer (review form, duplicate check,
// Document Library, search keywords) keeps working unchanged.
//
// Opt-in and fail-safe:
//   - Runs only when AI_EXTRACTION_ENABLED=true AND GEMINI_API_KEY is set (.env). Sending agreements to Google
//     is a separate decision from the analytics approval, so it has its own switch.
//   - Any failure (not configured, network, quota, timeout, bad JSON, file too large) throws; ocrService then
//     falls back to the existing Tesseract + rule-based extraction, so uploads never break because of AI.
const fsp = require('fs/promises');
const mammoth = require('mammoth');
const {
  extractFields, inferCategory, inferRegion, buildSummary, buildSearchKeywords
} = require('./extractionService');

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const INLINE_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
// Gemini's inline-data request limit is ~20MB; base64 adds ~33%, so keep the raw file well under that.
const MAX_INLINE_BYTES = 14 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 90 * 1000;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const AI_FIELD_CONFIDENCE = 95; // shown next to AI-filled fields; Gemini itself returns no per-field score

// Same labels classifyDocumentType() produces, so the form's type dropdown matches either engine.
const DOCUMENT_TYPES = [
  'Memorandum of Agreement (MOA)', 'Memorandum of Understanding (MOU)', 'Letter of Intent',
  'Partnership Proposal', 'Contract', 'Accreditation/Certification', 'Research Agreement',
  'Student Exchange Agreement', 'Faculty Exchange Agreement', 'Training Agreement'
];
const NATURES = ['Student Exchange', 'Faculty Development', 'Technology Transfer', 'Community Outreach', 'Joint Program', 'Research'];
const UNITS = ['CCS', 'CILS', 'CETE', 'CNAS', 'CAMS', 'CIRL'];

function isEnabled() {
  return process.env.AI_EXTRACTION_ENABLED === 'true' && !!process.env.GEMINI_API_KEY;
}

function modelName() {
  return process.env.GEMINI_EXTRACTION_MODEL || process.env.GEMINI_MODEL || DEFAULT_MODEL;
}

const S = (description) => ({ type: 'STRING', nullable: true, description });
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    fullText: { type: 'STRING', description: 'Complete transcription of all readable text in the document, in reading order.' },
    documentType: { type: 'STRING', nullable: true, enum: DOCUMENT_TYPES, description: 'Best matching document type.' },
    title: S('Document title or heading.'),
    institution: S('Our side of the agreement — normally Camarines Sur Polytechnic Colleges (CSPC).'),
    partner: S('The OTHER institution/organization CSPC is entering the agreement with (full official name).'),
    country: S("Country of the partner institution (English name, e.g. 'Japan', 'Philippines')."),
    nature: { type: 'STRING', nullable: true, enum: NATURES, description: 'Nature of the partnership, if one of the listed values fits.' },
    unit: { type: 'STRING', nullable: true, enum: UNITS, description: 'Responsible CSPC unit/college acronym, only if stated.' },
    startDate: S('Effective / signing / start date in YYYY-MM-DD.'),
    endDate: S('Expiry / end date in YYYY-MM-DD. If only a duration is stated, compute it from the start date.'),
    duration: S("Stated validity period, e.g. '5 years'."),
    address: S('Address of the partner institution.'),
    email: S('Contact e-mail address of the partner.'),
    contactNumber: S('Contact phone number of the partner.'),
    signatories: { type: 'ARRAY', items: { type: 'STRING' }, description: "Each signatory as 'Full Name, Position/Title'." },
    purpose: S('The purpose section, summarized in 1-3 sentences.'),
    objectives: S('The objectives, summarized in 1-3 sentences.'),
    scope: S('The scope of work/agreement, summarized in 1-3 sentences.'),
    issuingBody: S('For accreditation/certification documents: the accrediting/issuing body.'),
    accreditationLevel: S('For accreditation documents: the level/status granted.'),
    certificateNumber: S('Certificate or registration number, if any.'),
    accreditedProgram: S('For accreditation documents: the accredited program.')
  },
  required: ['fullText']
};

const PROMPT = [
  'You are extracting data from an institutional partnership document (MOA, MOU, agreement, accreditation',
  'certificate, etc.) uploaded to the partnership registry of Camarines Sur Polytechnic Colleges (CSPC), Philippines.',
  'Read the whole document, including scanned pages, tables, stamps and handwriting.',
  'Return JSON matching the schema. Use null for anything not present in the document — never guess or invent values.',
  'Dates must be YYYY-MM-DD. "partner" is the institution other than CSPC.'
].join(' ');

// Photos are resized for Gemini (longest side ≤ 2000px, JPEG) — plenty to read printed text, and keeps a
// multi-photo set (often 30-50MB of phone photos) well under the request size limit.
async function photoPart(imgPath) {
  const sharp = require('sharp');
  const buf = await sharp(imgPath).rotate()
    .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 }).toBuffer();
  return { buf, part: { inline_data: { mime_type: 'image/jpeg', data: buf.toString('base64') } } };
}

async function buildParts(filePath, mimetype, sourceImages) {
  if (sourceImages && sourceImages.length) {
    const parts = [];
    let total = 0;
    for (const img of sourceImages) {
      const { buf, part } = await photoPart(img);
      total += buf.length;
      parts.push(part);
    }
    if (total > MAX_INLINE_BYTES) throw new Error('Photos too large for AI extraction (' + total + ' bytes)');
    parts.push({ text: PROMPT + ' The images are the pages of ONE document, in order.' });
    return { parts };
  }
  if (mimetype === DOCX_MIME) {
    const buffer = await fsp.readFile(filePath);
    const { value } = await mammoth.extractRawText({ buffer });
    const text = (value || '').trim();
    if (!text) throw new Error('DOCX has no text');
    return { parts: [{ text: PROMPT + '\n\nDOCUMENT TEXT:\n' + text.slice(0, 200000) }] };
  }
  if (!INLINE_MIMES.has(mimetype)) throw new Error('Unsupported type for AI extraction: ' + mimetype);
  const stat = await fsp.stat(filePath);
  // A large single photo is resized instead of skipped.
  if (stat.size > MAX_INLINE_BYTES && mimetype !== 'application/pdf') {
    const { part } = await photoPart(filePath);
    return { parts: [part, { text: PROMPT }] };
  }
  if (stat.size > MAX_INLINE_BYTES) throw new Error('File too large for AI extraction (' + stat.size + ' bytes)');
  const data = (await fsp.readFile(filePath)).toString('base64');
  return { parts: [{ inline_data: { mime_type: mimetype, data } }, { text: PROMPT }] };
}

async function callGemini(parts) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelName()) + ':generateContent';
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA }
      })
    });
    if (!res.ok) {
      let detail = '';
      try { const body = await res.json(); detail = body && body.error && body.error.message ? ' — ' + body.error.message : ''; } catch { /* ignore */ }
      throw new Error('Gemini API error ' + res.status + detail);
    }
    const body = await res.json();
    const cand = body && body.candidates && body.candidates[0];
    const text = cand && cand.content && Array.isArray(cand.content.parts)
      ? cand.content.parts.map((p) => p.text || '').join('')
      : '';
    if (!text) throw new Error('Gemini returned no content' + (cand && cand.finishReason ? ' (' + cand.finishReason + ')' : ''));
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

// "2026-11-21" → "November 21, 2026" (the same human format the rule-based extractor returns, which every
// client parses with new Date() — an ISO date-only string would be read as UTC and can shift a day).
function humanDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return iso ? String(iso).trim() : null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (isNaN(d)) return null;
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

const clean = (v) => (typeof v === 'string' ? (v.trim() || null) : v == null ? null : v);

/**
 * Reads the document with Gemini. Resolves { text, fields, model } or throws (caller falls back to OCR).
 */
async function extractDocument(filePath, mimetype, sourceImages) {
  if (!isEnabled()) throw new Error('AI extraction is not enabled');
  const { parts } = await buildParts(filePath, mimetype, sourceImages);
  const ai = await callGemini(parts);
  const text = clean(ai.fullText);
  if (!text) throw new Error('Gemini returned no document text');
  return { text, ai, model: modelName() };
}

/**
 * Builds the final field set: the rule-based extractFields() result (so every key the form expects exists),
 * overridden by whatever Gemini found, with the derived values (category, region, expiry status, summary,
 * keywords) recomputed from the AI values.
 */
function buildFields(text, ai) {
  const f = extractFields(text);
  const setField = (key, value, confKey) => {
    const v = clean(value);
    if (v == null || (Array.isArray(v) && !v.length)) return;
    f[key] = v;
    if (confKey) f[confKey] = AI_FIELD_CONFIDENCE;
  };

  setField('documentType', ai.documentType, 'documentTypeConfidence');
  setField('title', ai.title);
  setField('institution', ai.institution, 'institutionConfidence');
  setField('partner', ai.partner);
  setField('country', ai.country, 'countryConfidence');
  setField('nature', ai.nature, 'natureConfidence');
  setField('unit', ai.unit, 'unitConfidence');
  setField('duration', ai.duration);
  setField('address', ai.address);
  setField('email', ai.email);
  setField('contactNumber', ai.contactNumber);
  setField('purpose', ai.purpose);
  setField('objectives', ai.objectives);
  setField('scope', ai.scope);
  setField('issuingBody', ai.issuingBody);
  setField('accreditationLevel', ai.accreditationLevel);
  setField('certificateNumber', ai.certificateNumber);
  setField('accreditedProgram', ai.accreditedProgram);
  if (Array.isArray(ai.signatories)) setField('signatories', ai.signatories.map(clean).filter(Boolean));
  if (ai.startDate) setField('startDate', humanDate(ai.startDate), 'startDateConfidence');
  if (ai.endDate) setField('endDate', humanDate(ai.endDate), 'endDateConfidence');

  // Derived values follow the (possibly AI-corrected) country and end date.
  if (clean(ai.country)) {
    const cat = inferCategory(f.country);
    const reg = inferRegion(f.country);
    f.category = cat.value; f.categoryConfidence = cat.confidence;
    f.region = reg.value; f.regionConfidence = reg.confidence;
  }
  if (clean(ai.endDate)) {
    const end = new Date(f.endDate);
    if (!isNaN(end.getTime())) {
      f.remainingDays = Math.ceil((end - new Date()) / 86400000);
      f.expirationLabel = f.remainingDays < 0 ? 'Expired' : f.remainingDays <= 90 ? 'Expiring Soon' : 'Active';
    }
  }
  f.summary = buildSummary(f);
  f.searchKeywords = buildSearchKeywords(text, f);
  return f;
}

module.exports = { isEnabled, modelName, extractDocument, buildFields, AI_FIELD_CONFIDENCE };
