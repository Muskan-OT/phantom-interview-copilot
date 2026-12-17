// S1: model output can carry HTML (steered by what is on screen or said in the call), and the main window
// has Node access, so every markdown render goes through DOMPurify before it reaches innerHTML.
// If anything fails, the text is shown escaped rather than as raw HTML.
export function renderSafeMarkdown(content) {
    try {
        window.marked.setOptions({ breaks: true, gfm: true });
        return window.DOMPurify.sanitize(window.marked.parse(content || ''));
    } catch (error) {
        console.warn('Markdown render failed, showing plain text:', error);
        const div = document.createElement('div');
        div.textContent = content || '';
        return div.innerHTML;
    }
}
