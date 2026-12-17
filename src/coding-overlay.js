// Coding overlay page script. It lives outside the HTML so the CSP can forbid inline script (S1).
require.config({ paths: { vs: 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.45.0/min/vs' } });

let editor = null;
let currentSolution = '';
let solutionExpanded = false;

// Initialize Monaco
require(['vs/editor/editor.main'], function () {
    monaco.editor.defineTheme('overlay-dark', {
        base: 'vs-dark',
        inherit: true,
        rules: [],
        colors: {
            'editor.background': '#0A0A0A',
            'editor.lineHighlightBackground': '#111111',
            'editorLineNumber.foreground': '#333333',
            'editor.selectionBackground': '#3B82F620',
        },
    });

    editor = monaco.editor.create(document.getElementById('monaco-container'), {
        value: '// Your code here...',
        language: 'javascript',
        theme: 'overlay-dark',
        fontSize: 13,
        fontFamily: "'SF Mono', 'Menlo', 'Monaco', 'Consolas', monospace",
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        lineNumbers: 'on',
        wordWrap: 'on',
        automaticLayout: true,
        padding: { top: 12, bottom: 12 },
        suggest: { showWords: false },
    });
});

// Detect language from code snippet
function detectLanguage(code) {
    if (!code) return 'javascript';
    const lower = code.toLowerCase();
    if (lower.includes('def ') || (lower.includes('import ') && lower.includes(':'))) return 'python';
    if (lower.includes('public class') || lower.includes('public static void')) return 'java';
    if (lower.includes('#include') || lower.includes('int main')) return 'cpp';
    if (lower.includes('func ') && (lower.includes('{') || lower.includes('go '))) return 'go';
    if (lower.includes('fn ') && lower.includes('->')) return 'rust';
    if (lower.includes('```python')) return 'python';
    if (lower.includes('```java')) return 'java';
    if (lower.includes('```cpp') || lower.includes('```c++')) return 'cpp';
    if (lower.includes('```go')) return 'go';
    if (lower.includes('```rust')) return 'rust';
    if (lower.includes('```typescript') || lower.includes('```ts')) return 'typescript';
    return 'javascript';
}

// Extract code block from markdown
function extractCodeBlock(text) {
    const match = text.match(/```[\w]*\n?([\s\S]*?)```/);
    return match ? match[1].trim() : null;
}

// Render simple markdown-like content into HTML
function renderSolutionText(text) {
    // S1: escape everything first so model output cannot inject markup; the replacements only add known tags.
    let html = escapeHtml(text)
        .replace(/```[\w]*\n?([\s\S]*?)```/g, (_, code) => `<pre>${code.trim()}</pre>`)
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code style="background:#191919;padding:1px 5px;border-radius:3px;font-family:monospace;font-size:12px">$1</code>')
        .replace(/\n/g, '<br>');
    return html;
}

function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// IPC bridge from preload
if (window.codingBridge) {
    window.codingBridge.onQuestionUpdate(function (data) {
        const qEl = document.getElementById('questionText');
        if (data.question) {
            qEl.textContent = data.question;
            qEl.classList.remove('empty');
        }

        // Show loading state in solution panel
        const statusEl = document.getElementById('solutionStatus');
        statusEl.textContent = 'Generating...';
        statusEl.className = 'solution-header-status';

        const bodyEl = document.getElementById('solutionBody');
        bodyEl.classList.add('expanded');
        solutionExpanded = true;
        document.getElementById('loadingIndicator').style.display = 'flex';

        // Pre-seed editor language if we can detect it
        if (editor && data.starterCode) {
            const lang = detectLanguage(data.starterCode);
            monaco.editor.setModelLanguage(editor.getModel(), lang);
            editor.setValue(data.starterCode);
        } else if (editor) {
            editor.setValue('// Generating solution...');
        }
    });

    window.codingBridge.onSolutionUpdate(function (data) {
        currentSolution = data.solution || '';

        // Hide loading
        document.getElementById('loadingIndicator').style.display = 'none';

        // Update status
        const statusEl = document.getElementById('solutionStatus');
        statusEl.textContent = 'Ready';
        statusEl.className = 'solution-header-status ready';

        // Render solution text
        const bodyEl = document.getElementById('solutionBody');
        const rendered = renderSolutionText(currentSolution);
        bodyEl.innerHTML = `<div style="padding-bottom:8px">${rendered}</div>`;
        bodyEl.classList.add('expanded');
        solutionExpanded = true;

        // Also try to put extracted code into the editor
        if (editor) {
            const code = extractCodeBlock(currentSolution);
            if (code) {
                const lang = detectLanguage(currentSolution);
                monaco.editor.setModelLanguage(editor.getModel(), lang);
                editor.setValue(code);
            }
        }
    });
}

// Toggle solution panel
document.getElementById('solutionToggle').addEventListener('click', function () {
    const bodyEl = document.getElementById('solutionBody');
    solutionExpanded = !solutionExpanded;
    if (solutionExpanded) {
        bodyEl.classList.add('expanded');
    } else {
        bodyEl.classList.remove('expanded');
    }
});

// Copy solution button
document.getElementById('copyBtn').addEventListener('click', function () {
    const textToCopy = editor ? editor.getValue() : currentSolution;
    if (textToCopy) {
        navigator.clipboard.writeText(textToCopy).then(() => {
            const btn = document.getElementById('copyBtn');
            const orig = btn.textContent;
            btn.textContent = 'Copied!';
            setTimeout(() => {
                btn.textContent = orig;
            }, 1500);
        });
    }
});

// Close button
document.getElementById('closeBtn').addEventListener('click', function () {
    if (window.codingBridge) {
        window.codingBridge.close();
    }
    window.close();
});
