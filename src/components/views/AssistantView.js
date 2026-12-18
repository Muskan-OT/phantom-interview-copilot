import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { renderSafeMarkdown } from '../../utils/safeMarkdown.js';

export class AssistantView extends LitElement {
    static styles = css`
        :host {
            height: 100%;
            display: flex;
            flex-direction: column;
        }

        * {
            font-family: var(--font);
            cursor: default;
        }

        /* ── Response area ── */

        /* L12: the question as it is heard, above the answer */
        .heard-question {
            font-size: 12px;
            line-height: 1.4;
            color: var(--text-secondary);
            padding: var(--space-xs) var(--space-md) 0;
            overflow-wrap: anywhere;
        }

        .heard-label {
            color: var(--text-muted);
            margin-right: 6px;
        }

        .response-container {
            flex: 1;
            overflow-y: auto;
            font-size: 13px;
            line-height: 1.65;
            background: var(--bg-app);
            padding: var(--space-sm) var(--space-md);
            scroll-behavior: smooth;
            user-select: text;
            cursor: text;
            color: var(--text-primary);
        }

        /* ── Empty state ── */

        .empty-state {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            height: 100%;
            gap: 10px;
            color: var(--text-muted);
            pointer-events: none;
        }

        .empty-state-icon {
            display: flex;
            align-items: flex-end;
            gap: 3px;
            height: 24px;
        }

        .empty-state-icon span {
            display: block;
            width: 3px;
            border-radius: 2px;
            background: var(--text-muted);
            opacity: 0.5;
            animation: wave-bar 1.4s ease-in-out infinite;
        }

        .empty-state-icon span:nth-child(1) {
            height: 8px;
            animation-delay: 0s;
        }
        .empty-state-icon span:nth-child(2) {
            height: 16px;
            animation-delay: 0.1s;
        }
        .empty-state-icon span:nth-child(3) {
            height: 22px;
            animation-delay: 0.2s;
        }
        .empty-state-icon span:nth-child(4) {
            height: 14px;
            animation-delay: 0.3s;
        }
        .empty-state-icon span:nth-child(5) {
            height: 10px;
            animation-delay: 0.4s;
        }

        @keyframes wave-bar {
            0%,
            100% {
                transform: scaleY(0.5);
                opacity: 0.35;
            }
            50% {
                transform: scaleY(1);
                opacity: 0.7;
            }
        }

        .empty-state-text {
            font-size: 12px;
            color: var(--text-muted);
        }

        /* ── Status indicator pill ── */

        .status-row {
            display: flex;
            align-items: center;
            gap: var(--space-sm);
            margin: 6px var(--space-md) 0 var(--space-md);
        }

        .session-cost {
            font-size: 11px;
            color: var(--text-muted);
            white-space: nowrap;
        }

        .status-pill {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-left: auto;
            padding: 3px 9px;
            border-radius: 999px;
            border: 1px solid var(--border);
            background: var(--bg-surface);
            font-size: 11px;
            color: var(--text-muted);
            pointer-events: none;
        }

        .status-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--accent);
            flex-shrink: 0;
        }

        .status-dot.thinking {
            animation: pulse-dot 1s ease-in-out infinite;
        }

        @keyframes pulse-dot {
            0%,
            100% {
                opacity: 1;
                transform: scale(1);
            }
            50% {
                opacity: 0.4;
                transform: scale(0.7);
            }
        }

        /* ── Response card wrapper ── */

        .response-card {
            background: var(--bg-surface);
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 14px 16px;
            margin-bottom: 10px;
            position: relative;
        }

        .response-card-model {
            position: absolute;
            top: 8px;
            right: 12px;
            font-family: var(--font-mono);
            font-size: 10px;
            color: var(--text-muted);
            opacity: 0.6;
            pointer-events: none;
        }

        .response-container * {
            user-select: text;
            cursor: text;
        }

        .response-container a {
            cursor: pointer;
        }

        /* ── Markdown ── */

        .response-container h1,
        .response-container h2,
        .response-container h3,
        .response-container h4,
        .response-container h5,
        .response-container h6 {
            margin: 1em 0 0.5em 0;
            color: var(--text-primary);
            font-weight: var(--font-weight-semibold);
        }

        .response-container h1 {
            font-size: 1.5em;
        }
        .response-container h2 {
            font-size: 1.3em;
        }
        .response-container h3 {
            font-size: 1.15em;
        }
        .response-container h4 {
            font-size: 1.05em;
        }
        .response-container h5,
        .response-container h6 {
            font-size: 1em;
        }

        .response-container p {
            margin: 0.6em 0;
            color: var(--text-primary);
        }

        .response-container ul,
        .response-container ol {
            margin: 0.6em 0;
            padding-left: 1.5em;
            color: var(--text-primary);
        }

        .response-container li {
            margin: 0.3em 0;
        }

        .response-container blockquote {
            margin: 0.8em 0;
            padding: 0.5em 1em;
            border-left: 2px solid var(--border-strong);
            background: var(--bg-surface);
            border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
        }

        .response-container code {
            background: var(--bg-elevated);
            padding: 0.15em 0.4em;
            border-radius: var(--radius-sm);
            font-family: var(--font-mono);
            font-size: 0.85em;
        }

        /* A dark panel in every theme, so it sets its own text colour: light themes' dark text was unreadable on it.
           At 0.75 the text stays above 8:1 even over white showing through a transparent window. */
        .response-container pre {
            background: rgba(0, 0, 0, 0.75);
            color: #e6e6e6;
            border: 1px solid var(--border);
            border-radius: 6px;
            padding: 10px 14px;
            overflow-x: auto;
            margin: 0.8em 0;
            font-size: 12px;
            font-family: var(--font-mono);
        }

        .response-container pre code {
            background: none;
            padding: 0;
        }

        .response-container a {
            color: var(--accent);
            text-decoration: underline;
            text-underline-offset: 2px;
        }

        .response-container strong,
        .response-container b {
            font-weight: var(--font-weight-semibold);
        }

        .response-container hr {
            border: none;
            border-top: 1px solid var(--border);
            margin: 1.5em 0;
        }

        .response-container table {
            border-collapse: collapse;
            width: 100%;
            margin: 0.8em 0;
        }

        .response-container th,
        .response-container td {
            border: 1px solid var(--border);
            padding: var(--space-sm);
            text-align: left;
        }

        .response-container th {
            background: var(--bg-surface);
            font-weight: var(--font-weight-semibold);
        }

        .response-container::-webkit-scrollbar {
            width: 6px;
        }

        .response-container::-webkit-scrollbar-track {
            background: transparent;
        }

        .response-container::-webkit-scrollbar-thumb {
            background: var(--border-strong);
            border-radius: 3px;
        }

        .response-container::-webkit-scrollbar-thumb:hover {
            background: #444444;
        }

        /* ── Response navigation strip ── */

        .response-nav {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: var(--space-sm);
            padding: var(--space-xs) var(--space-md);
            border-top: 1px solid var(--border);
            background: var(--bg-app);
        }

        .nav-btn {
            background: none;
            border: none;
            color: var(--text-muted);
            cursor: pointer;
            padding: var(--space-xs);
            border-radius: var(--radius-sm);
            display: flex;
            align-items: center;
            justify-content: center;
            transition: color var(--transition);
        }

        .nav-btn:hover:not(:disabled) {
            color: var(--text-primary);
        }

        .nav-btn:disabled {
            opacity: 0.25;
            cursor: default;
        }

        .nav-btn svg {
            width: 14px;
            height: 14px;
        }

        .response-counter {
            font-size: var(--font-size-xs);
            color: var(--text-muted);
            font-family: var(--font-mono);
            min-width: 40px;
            text-align: center;
        }

        /* ── Bottom input bar ── */

        .input-bar {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 10px 12px;
            background: var(--bg-surface);
            border-top: 1px solid var(--border);
        }

        .input-bar-inner {
            display: flex;
            align-items: center;
            flex: 1;
            min-width: 0;
            background: var(--bg-elevated);
            border: 1px solid var(--border);
            border-radius: 100px;
            padding: 0 var(--space-md);
            height: 32px;
            transition: border-color var(--transition);
        }

        .input-bar-inner:focus-within {
            border-color: var(--accent);
        }

        .input-bar-inner input {
            flex: 1;
            min-width: 0;
            background: none;
            color: var(--text-primary);
            border: none;
            padding: 0;
            font-size: var(--font-size-sm);
            font-family: var(--font);
            height: 100%;
            outline: none;
        }

        .input-bar-inner input::placeholder {
            color: var(--text-muted);
        }

        .analyze-btn {
            position: relative;
            background: var(--bg-elevated);
            border: 1px solid var(--border);
            color: var(--text-primary);
            cursor: pointer;
            font-size: var(--font-size-xs);
            font-family: var(--font-mono);
            white-space: nowrap;
            padding: var(--space-xs) var(--space-md);
            border-radius: 100px;
            height: 32px;
            display: flex;
            align-items: center;
            gap: 4px;
            transition:
                border-color 0.4s ease,
                background var(--transition);
            flex-shrink: 0;
            overflow: hidden;
        }

        /* A narrow window keeps the icon only, so the button stays on screen. */
        @media (max-width: 420px) {
            .analyze-label {
                display: none;
            }

            .analyze-btn {
                padding: var(--space-xs) 10px;
            }
        }

        .analyze-btn:hover:not(.analyzing) {
            border-color: var(--accent);
            background: var(--bg-surface);
        }

        .analyze-btn.analyzing {
            cursor: default;
            border-color: transparent;
        }

        .analyze-btn-content {
            display: flex;
            align-items: center;
            gap: 4px;
            transition: opacity 0.4s ease;
            z-index: 1;
            position: relative;
        }

        .analyze-btn.analyzing .analyze-btn-content {
            opacity: 0;
        }

        .analyze-canvas {
            position: absolute;
            inset: -1px;
            width: calc(100% + 2px);
            height: calc(100% + 2px);
            pointer-events: none;
        }

        /* ── Answer length toggle ── */

        .length-toggle {
            display: flex;
            align-items: center;
            background: var(--bg-elevated);
            border: 1px solid var(--border);
            border-radius: 100px;
            height: 28px;
            padding: 0 2px;
            flex-shrink: 0;
            gap: 1px;
        }

        .length-btn {
            background: transparent;
            border: 1px solid transparent;
            color: var(--text-muted);
            cursor: pointer;
            font-size: var(--font-size-xs);
            font-family: var(--font-mono);
            font-weight: var(--font-weight-semibold);
            padding: 0 8px;
            height: 22px;
            border-radius: 100px;
            transition:
                color var(--transition),
                background var(--transition),
                border-color var(--transition);
            flex-shrink: 0;
        }

        .length-btn:hover:not(.active) {
            color: var(--text-primary);
        }

        .length-btn.active {
            background: var(--accent);
            color: var(--btn-primary-text);
            border-color: transparent;
        }

        /* ── Coding overlay button ── */

        .overlay-btn {
            background: var(--bg-elevated);
            border: 1px solid var(--border);
            color: var(--text-muted);
            cursor: pointer;
            padding: 0 var(--space-sm);
            border-radius: 100px;
            height: 32px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition:
                color var(--transition),
                border-color var(--transition);
            flex-shrink: 0;
        }

        .overlay-btn:hover {
            color: var(--text-primary);
            border-color: var(--border-strong);
        }

        .overlay-btn.active {
            color: var(--accent);
            border-color: var(--accent);
        }

        .overlay-btn svg {
            width: 14px;
            height: 14px;
        }

        /* ── Mic / listen toggle ── */

        .mic-btn {
            background: var(--bg-elevated);
            border: 1px solid var(--border);
            color: var(--text-muted);
            cursor: pointer;
            padding: 0 var(--space-sm);
            border-radius: 100px;
            height: 32px;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            transition:
                color var(--transition),
                border-color var(--transition),
                background var(--transition);
            flex-shrink: 0;
            font-size: 11px;
            font-weight: 600;
            font-family: var(--font);
        }

        .mic-btn svg {
            width: 14px;
            height: 14px;
            flex-shrink: 0;
        }

        .mic-btn:hover:not(.active) {
            color: var(--text-primary);
            border-color: var(--border-strong);
        }

        .mic-btn.active {
            background: #16a34a22;
            border-color: #16a34a;
            color: #22c55e;
        }

        .mic-btn.active .mic-dot {
            display: inline-block;
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: #22c55e;
            animation: mic-pulse 1.2s ease-in-out infinite;
            flex-shrink: 0;
        }

        .mic-btn:not(.active) .mic-dot {
            display: none;
        }

        @keyframes mic-pulse {
            0%,
            100% {
                opacity: 1;
                transform: scale(1);
            }
            50% {
                opacity: 0.4;
                transform: scale(0.7);
            }
        }
    `;

    static properties = {
        responses: { type: Array },
        currentResponseIndex: { type: Number },
        heardQuestion: { type: String },
        sessionCost: { type: Object },
        selectedProfile: { type: String },
        onSendText: { type: Function },
        shouldAnimateResponse: { type: Boolean },
        isAnalyzing: { type: Boolean, state: true },
        _answerLength: { state: true },
        _overlayOpen: { state: true },
        _listening: { state: true },
    };

    constructor() {
        super();
        this.responses = [];
        this.currentResponseIndex = -1;
        this.heardQuestion = '';
        this.selectedProfile = 'interview';
        this.onSendText = () => {};
        this.isAnalyzing = false;
        this._animFrame = null;
        this._answerLength = 'full';
        this._overlayOpen = false;
        this._listening = false;
        this._loadAnswerLength();
    }

    async _loadAnswerLength() {
        try {
            const prefs = await phantom.storage.getPreferences();
            this._answerLength = prefs.answerLength || 'full';
        } catch (e) {
            // keep default
        }
    }

    async _toggleListening() {
        try {
            const { ipcRenderer } = window.electron;
            const result = await ipcRenderer.invoke('toggle-listening');
            this._listening = result.listening;
        } catch (e) {
            console.error('toggle-listening failed:', e);
        }
    }

    getProfileNames() {
        return {
            interview: 'Job Interview',
            sales: 'Sales Call',
            meeting: 'Business Meeting',
            presentation: 'Presentation',
            negotiation: 'Negotiation',
            exam: 'Exam Assistant',
        };
    }

    getCurrentResponse() {
        const profileNames = this.getProfileNames();
        return this.responses.length > 0 && this.currentResponseIndex >= 0
            ? this.responses[this.currentResponseIndex]
            : `Listening to your ${profileNames[this.selectedProfile] || 'session'}...`;
    }

    // L5: the per-word <span> wrapping is gone. Its only effect was `display: inline-block`, and
    // re-parsing every answer to add it cost most of each render.
    renderMarkdown(content) {
        return renderSafeMarkdown(content);
    }

    navigateToPreviousResponse() {
        if (this.currentResponseIndex > 0) {
            this.currentResponseIndex--;
            this.dispatchEvent(
                new CustomEvent('response-index-changed', {
                    detail: { index: this.currentResponseIndex },
                })
            );
            this.requestUpdate();
        }
    }

    navigateToNextResponse() {
        if (this.currentResponseIndex < this.responses.length - 1) {
            this.currentResponseIndex++;
            this.dispatchEvent(
                new CustomEvent('response-index-changed', {
                    detail: { index: this.currentResponseIndex },
                })
            );
            this.requestUpdate();
        }
    }

    scrollResponseUp() {
        const container = this.shadowRoot.querySelector('.response-container');
        if (container) {
            const scrollAmount = container.clientHeight * 0.3;
            container.scrollTop = Math.max(0, container.scrollTop - scrollAmount);
        }
    }

    scrollResponseDown() {
        const container = this.shadowRoot.querySelector('.response-container');
        if (container) {
            const scrollAmount = container.clientHeight * 0.3;
            container.scrollTop = Math.min(container.scrollHeight - container.clientHeight, container.scrollTop + scrollAmount);
        }
    }

    connectedCallback() {
        super.connectedCallback();

        if (window.electron) {
            const { ipcRenderer } = window.electron;

            // The bridge's on() returns the function that removes the listener.
            this._ipcUnsubscribers = [
                ipcRenderer.on('navigate-previous-response', () => this.navigateToPreviousResponse()),
                ipcRenderer.on('navigate-next-response', () => this.navigateToNextResponse()),
                ipcRenderer.on('scroll-response-up', () => this.scrollResponseUp()),
                ipcRenderer.on('scroll-response-down', () => this.scrollResponseDown()),
            ];
        }

        // Feature 5: Ctrl+Shift+L cycles answer length
        this._handleKeydown = e => {
            if (e.ctrlKey && e.shiftKey && e.key === 'L') {
                e.preventDefault();
                this._cycleAnswerLength();
            }
        };
        document.addEventListener('keydown', this._handleKeydown);
    }

    disconnectedCallback() {
        super.disconnectedCallback();
        this._stopWaveformAnimation();

        (this._ipcUnsubscribers || []).forEach(unsubscribe => unsubscribe());
        this._ipcUnsubscribers = null;

        if (this._handleKeydown) {
            document.removeEventListener('keydown', this._handleKeydown);
        }
    }

    async _setAnswerLength(mode) {
        this._answerLength = mode;
        if (window.electron) {
            const { ipcRenderer } = window.electron;
            await ipcRenderer.invoke('set-answer-length', mode);
        }
    }

    _cycleAnswerLength() {
        const order = ['quick', 'full', 'verbose'];
        const idx = order.indexOf(this._answerLength);
        const next = order[(idx + 1) % order.length];
        this._setAnswerLength(next);
    }

    async _toggleCodingOverlay() {
        if (window.electron) {
            const { ipcRenderer } = window.electron;
            if (this._overlayOpen) {
                await ipcRenderer.invoke('close-coding-overlay');
                this._overlayOpen = false;
            } else {
                await ipcRenderer.invoke('open-coding-overlay', '', '');
                this._overlayOpen = true;
            }
        }
    }

    async handleSendText() {
        const textInput = this.shadowRoot.querySelector('#textInput');
        if (textInput && textInput.value.trim()) {
            const message = textInput.value.trim();
            textInput.value = '';
            await this.onSendText(message);
        }
    }

    handleTextKeydown(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            this.handleSendText();
        }
    }

    async handleScreenAnswer() {
        if (this.isAnalyzing) return;
        if (window.captureManualScreenshot) {
            this.isAnalyzing = true;
            this._responseCountWhenStarted = this.responses.length;
            // Normally cleared when the answer shows up. A capture that produces no answer (the screen stream not
            // ready yet, a frame that fails to encode) must clear it too, or + stays ignored for the whole session.
            try {
                await window.captureManualScreenshot();
            } finally {
                this.isAnalyzing = false;
            }
        }
    }

    _startWaveformAnimation() {
        const canvas = this.shadowRoot.querySelector('.analyze-canvas');
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        const dpr = window.devicePixelRatio || 1;

        const rect = canvas.getBoundingClientRect();
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        ctx.scale(dpr, dpr);

        const dangerColor = getComputedStyle(this).getPropertyValue('--danger').trim() || '#EF4444';
        const startTime = performance.now();
        const FADE_IN = 0.5; // seconds
        const PARTICLE_SPREAD = 4; // px inward from border
        const PARTICLE_COUNT = 250;

        // Pill perimeter helpers
        const w = rect.width;
        const h = rect.height;
        const r = h / 2; // pill radius = half height
        const straightLen = w - 2 * r;
        const arcLen = Math.PI * r;
        const perimeter = 2 * straightLen + 2 * arcLen;

        // Given a distance along the perimeter, return {x, y, nx, ny} (position + inward normal)
        const pointOnPerimeter = d => {
            d = ((d % perimeter) + perimeter) % perimeter;
            // Top straight: left to right
            if (d < straightLen) {
                return { x: r + d, y: 0, nx: 0, ny: 1 };
            }
            d -= straightLen;
            // Right arc
            if (d < arcLen) {
                const angle = -Math.PI / 2 + (d / arcLen) * Math.PI;
                return {
                    x: w - r + Math.cos(angle) * r,
                    y: r + Math.sin(angle) * r,
                    nx: -Math.cos(angle),
                    ny: -Math.sin(angle),
                };
            }
            d -= arcLen;
            // Bottom straight: right to left
            if (d < straightLen) {
                return { x: w - r - d, y: h, nx: 0, ny: -1 };
            }
            d -= straightLen;
            // Left arc
            const angle = Math.PI / 2 + (d / arcLen) * Math.PI;
            return {
                x: r + Math.cos(angle) * r,
                y: r + Math.sin(angle) * r,
                nx: -Math.cos(angle),
                ny: -Math.sin(angle),
            };
        };

        // Pre-seed random offsets for stable particles
        const seeds = [];
        for (let i = 0; i < PARTICLE_COUNT; i++) {
            seeds.push({ pos: Math.random(), drift: Math.random(), depthSeed: Math.random() });
        }

        const draw = now => {
            const elapsed = (now - startTime) / 1000;
            const fade = Math.min(1, elapsed / FADE_IN);

            ctx.clearRect(0, 0, w, h);

            // ── Particle border ──
            ctx.fillStyle = dangerColor;
            for (let i = 0; i < PARTICLE_COUNT; i++) {
                const s = seeds[i];
                const along = (s.pos + s.drift * elapsed * 0.03) * perimeter;
                const depth = s.depthSeed * PARTICLE_SPREAD;
                const density = 1 - depth / PARTICLE_SPREAD;

                if (Math.random() > density) continue;

                const p = pointOnPerimeter(along);
                const px = p.x + p.nx * depth;
                const py = p.y + p.ny * depth;
                const size = 0.8 + density * 0.6;

                ctx.globalAlpha = fade * density * 0.85;
                ctx.beginPath();
                ctx.arc(px, py, size, 0, Math.PI * 2);
                ctx.fill();
            }

            // ── Waveform ──
            const midY = h / 2;
            const waves = [
                { freq: 3, amp: 0.35, speed: 2.5, opacity: 0.9, width: 1.8 },
                { freq: 5, amp: 0.2, speed: 3.5, opacity: 0.5, width: 1.2 },
                { freq: 7, amp: 0.12, speed: 5, opacity: 0.3, width: 0.8 },
            ];

            for (const wave of waves) {
                ctx.beginPath();
                ctx.strokeStyle = dangerColor;
                ctx.globalAlpha = wave.opacity * fade;
                ctx.lineWidth = wave.width;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';

                for (let x = 0; x <= w; x++) {
                    const norm = x / w;
                    const envelope = Math.sin(norm * Math.PI);
                    const y = midY + Math.sin(norm * Math.PI * 2 * wave.freq + elapsed * wave.speed) * (midY * wave.amp) * envelope;
                    if (x === 0) ctx.moveTo(x, y);
                    else ctx.lineTo(x, y);
                }
                ctx.stroke();
            }

            ctx.globalAlpha = 1;
            this._animFrame = requestAnimationFrame(draw);
        };

        this._animFrame = requestAnimationFrame(draw);
    }

    _stopWaveformAnimation() {
        if (this._animFrame) {
            cancelAnimationFrame(this._animFrame);
            this._animFrame = null;
        }
        const canvas = this.shadowRoot.querySelector('.analyze-canvas');
        if (canvas) {
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
    }

    scrollToBottom() {
        setTimeout(() => {
            const container = this.shadowRoot.querySelector('.response-container');
            if (container) {
                container.scrollTop = container.scrollHeight;
            }
        }, 0);
    }

    firstUpdated() {
        super.firstUpdated();
        // L1: answers already here when the view opens are not new; the first answer of a session is.
        this._renderedCount = this.responses.length;
        this.updateResponseContent();
    }

    updated(changedProperties) {
        super.updated(changedProperties);
        if (changedProperties.has('responses') || changedProperties.has('currentResponseIndex')) {
            // L5: tokens can arrive faster than the screen refreshes; render the latest text once per frame.
            if (!this._renderFrame) {
                this._renderFrame = requestAnimationFrame(() => {
                    this._renderFrame = null;
                    this.updateResponseContent();
                });
            }
        }

        if (changedProperties.has('isAnalyzing')) {
            if (this.isAnalyzing) {
                this._startWaveformAnimation();
            } else {
                this._stopWaveformAnimation();
            }
        }

        if (changedProperties.has('responses') && this.isAnalyzing) {
            if (this.responses.length > this._responseCountWhenStarted) {
                this.isAnalyzing = false;
            }
        }
    }

    updateResponseContent() {
        const container = this.shadowRoot.querySelector('#responseContainer');
        if (container) {
            const currentResponse = this.getCurrentResponse();
            const renderedResponse = this.renderMarkdown(currentResponse);
            container.innerHTML = renderedResponse;
            if (this.shouldAnimateResponse) {
                this.dispatchEvent(new CustomEvent('response-animation-complete', { bubbles: true, composed: true }));
            }
            // L1: a new answer is showing; report once the browser has painted it.
            const isNewAnswerShown = this.responses.length > this._renderedCount && this.currentResponseIndex === this.responses.length - 1;
            if (isNewAnswerShown && window.electron) {
                const { ipcRenderer } = window.electron;
                requestAnimationFrame(() => setTimeout(() => ipcRenderer.send('latency-mark', 'firstRender', Date.now())));
            }
            this._renderedCount = this.responses.length;
        }
    }

    // U3: shown once the session has made a billed call.
    _renderSessionCost() {
        const total = this.sessionCost;
        if (!total || !(total.cost > 0)) return '';
        const cost = total.cost < 0.01 ? total.cost.toFixed(3) : total.cost.toFixed(2);
        const tokens = total.tokens < 1000 ? total.tokens : `${(total.tokens / 1000).toFixed(1)}k`;
        return html`<span
            class="session-cost"
            title="Estimated cost of this session, from the token counts OpenAI and Anthropic report. Answers cut off by a newer question are not counted."
            >~$${cost} · ${tokens} tokens</span
        >`;
    }

    render() {
        const hasMultipleResponses = this.responses.length > 1;
        const hasResponses = this.responses.length > 0;
        const isThinking = this.isAnalyzing;
        const cost = this._renderSessionCost();

        return html`
            ${
                hasResponses || cost
                    ? html`
                          <div class="status-row">
                              ${cost}
                              ${
                                  hasResponses
                                      ? html`<div class="status-pill">
                                            <span class="status-dot ${isThinking ? 'thinking' : ''}"></span>
                                            ${isThinking ? 'Thinking...' : 'Listening'}
                                        </div>`
                                      : ''
                              }
                          </div>
                      `
                    : ''
            }
            ${
                this.heardQuestion
                    ? html`
                          <div class="heard-question" title=${this.heardQuestion}>
                              <span class="heard-label">Heard</span
                              >${this.heardQuestion.length > 160 ? '…' + this.heardQuestion.slice(-160) : this.heardQuestion}
                          </div>
                      `
                    : ''
            }

            <div class="response-container">
                ${
                    !hasResponses
                        ? html`
                              <div class="empty-state">
                                  <div class="empty-state-icon"><span></span><span></span><span></span><span></span><span></span></div>
                                  <div class="empty-state-text">Listening for questions...</div>
                              </div>
                          `
                        : html`
                              <div class="response-card">
                                  <div id="responseContainer"></div>
                              </div>
                          `
                }
            </div>

            ${
                hasMultipleResponses
                    ? html`
                          <div class="response-nav">
                              <button
                                  class="nav-btn"
                                  @click=${this.navigateToPreviousResponse}
                                  ?disabled=${this.currentResponseIndex <= 0}
                                  title="Previous response"
                              >
                                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                                      <path
                                          fill-rule="evenodd"
                                          d="M11.78 5.22a.75.75 0 0 1 0 1.06L8.06 10l3.72 3.72a.75.75 0 1 1-1.06 1.06l-4.25-4.25a.75.75 0 0 1 0-1.06l4.25-4.25a.75.75 0 0 1 1.06 0Z"
                                          clip-rule="evenodd"
                                      />
                                  </svg>
                              </button>
                              <span class="response-counter">${this.currentResponseIndex + 1} of ${this.responses.length}</span>
                              <button
                                  class="nav-btn"
                                  @click=${this.navigateToNextResponse}
                                  ?disabled=${this.currentResponseIndex >= this.responses.length - 1}
                                  title="Next response"
                              >
                                  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                                      <path
                                          fill-rule="evenodd"
                                          d="M8.22 5.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.75.75 0 0 1-1.06-1.06L11.94 10 8.22 6.28a.75.75 0 0 1 0-1.06Z"
                                          clip-rule="evenodd"
                                      />
                                  </svg>
                              </button>
                          </div>
                      `
                    : ''
            }

            <div class="input-bar">
                <div class="input-bar-inner">
                    <input type="text" id="textInput" placeholder="Type a message..." @keydown=${this.handleTextKeydown} />
                </div>

                <!-- Feature 5: Answer length toggle -->
                <div class="length-toggle" title="Answer length (Ctrl+Shift+L to cycle)">
                    <button
                        class="length-btn ${this._answerLength === 'quick' ? 'active' : ''}"
                        @click=${() => this._setAnswerLength('quick')}
                        title="Quick: 2-4 bullet points"
                    >
                        Q
                    </button>
                    <button
                        class="length-btn ${this._answerLength === 'full' ? 'active' : ''}"
                        @click=${() => this._setAnswerLength('full')}
                        title="Full: concise, complete answer"
                    >
                        F
                    </button>
                    <button
                        class="length-btn ${this._answerLength === 'verbose' ? 'active' : ''}"
                        @click=${() => this._setAnswerLength('verbose')}
                        title="Verbose: deep-dive with examples"
                    >
                        V
                    </button>
                </div>

                <!-- Feature 3: Coding overlay toggle -->
                <button
                    class="overlay-btn ${this._overlayOpen ? 'active' : ''}"
                    @click=${this._toggleCodingOverlay}
                    title="${this._overlayOpen ? 'Close Code Assistant' : 'Open Code Assistant'}"
                >
                    <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    >
                        <polyline points="16 18 22 12 16 6" />
                        <polyline points="8 6 2 12 8 18" />
                    </svg>
                </button>

                <button
                    class="analyze-btn ${this.isAnalyzing ? 'analyzing' : ''}"
                    aria-label="Analyze Screen"
                    title="Analyze Screen"
                    @click=${this.handleScreenAnswer}
                >
                    <canvas class="analyze-canvas"></canvas>
                    <span class="analyze-btn-content">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24">
                            <path
                                fill="none"
                                stroke="currentColor"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                stroke-width="2"
                                d="M13 3v7h6l-8 11v-7H5z"
                            />
                        </svg>
                        <span class="analyze-label">Analyze Screen</span>
                    </span>
                </button>
            </div>
        `;
    }
}

customElements.define('assistant-view', AssistantView);
