// Résumé file upload + text extraction. Runs once when the user uploads a file — not on the
// answer-generation hot path — so parsing time here has zero effect on per-question latency.
const fs = require('fs');
const path = require('path');
const { dialog, BrowserWindow } = require('electron');

// Keep the extracted text bounded so an unusually long résumé/CV doesn't bloat every future
// system prompt (extra input tokens = extra latency before the first token streams back, on
// every single question for the rest of the session). A couple of pages of résumé is normally
// well under this; this just guards the tail case.
const MAX_RESUME_CHARS = 8000;

function normalizeText(text) {
    return (text || '')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

async function extractText(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const buffer = fs.readFileSync(filePath);

    if (ext === '.txt' || ext === '.md') {
        return buffer.toString('utf8');
    }

    if (ext === '.pdf') {
        const { PDFParse } = require('pdf-parse');
        const parser = new PDFParse({ data: buffer });
        try {
            const result = await parser.getText();
            return result.text;
        } finally {
            await parser.destroy();
        }
    }

    if (ext === '.docx') {
        const mammoth = require('mammoth');
        const result = await mammoth.extractRawText({ buffer });
        return result.value;
    }

    throw new Error(`Unsupported file type: ${ext || '(none)'}. Use PDF, DOCX, or TXT.`);
}

// Opens a native file picker, parses the chosen résumé, and returns its text. Returns
// { success: false, canceled: true } if the user closes the dialog without picking a file.
async function pickAndParseResume(mainWindow) {
    const window = mainWindow || BrowserWindow.getFocusedWindow();
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Select your résumé',
        properties: ['openFile'],
        filters: [
            { name: 'Résumé', extensions: ['pdf', 'docx', 'txt', 'md'] },
            { name: 'All files', extensions: ['*'] },
        ],
    });

    if (canceled || !filePaths || !filePaths.length) {
        return { success: false, canceled: true };
    }

    const filePath = filePaths[0];
    const fileName = path.basename(filePath);

    try {
        const rawText = await extractText(filePath);
        const text = normalizeText(rawText);

        if (!text) {
            return { success: false, error: `Couldn't find any text in ${fileName} — is it a scanned/image-only PDF?` };
        }

        const truncated = text.length > MAX_RESUME_CHARS;
        const finalText = truncated ? text.slice(0, MAX_RESUME_CHARS) + '\n\n[...truncated]' : text;

        return { success: true, fileName, text: finalText, truncated, charCount: text.length };
    } catch (error) {
        console.error('Error parsing résumé:', error);
        return { success: false, error: `Couldn't read ${fileName}: ${error.message}` };
    }
}

module.exports = { pickAndParseResume, extractText, normalizeText, MAX_RESUME_CHARS };
