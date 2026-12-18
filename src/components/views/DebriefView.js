import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { unifiedPageStyles } from './sharedPageStyles.js';
import { renderSafeMarkdown } from '../../utils/safeMarkdown.js';

export class DebriefView extends LitElement {
    static styles = [
        unifiedPageStyles,
        css`
            .debrief-content {
                user-select: text;
                cursor: text;
            }

            .debrief-content * {
                user-select: text;
                cursor: text;
            }

            .debrief-content h1,
            .debrief-content h2,
            .debrief-content h3,
            .debrief-content h4 {
                margin: 1em 0 0.4em 0;
                color: var(--text-primary);
                font-weight: var(--font-weight-semibold);
            }

            .debrief-content h2 {
                font-size: var(--font-size-lg);
            }
            .debrief-content h3 {
                font-size: var(--font-size-base);
            }

            .debrief-content p {
                margin: 0.5em 0;
                color: var(--text-primary);
                line-height: 1.6;
            }

            .debrief-content ul,
            .debrief-content ol {
                margin: 0.5em 0;
                padding-left: 1.5em;
                color: var(--text-primary);
            }

            .debrief-content li {
                margin: 0.3em 0;
                line-height: 1.5;
            }

            .debrief-content strong {
                font-weight: var(--font-weight-semibold);
            }

            .debrief-content hr {
                border: none;
                border-top: 1px solid var(--border);
                margin: 1.2em 0;
            }

            .loading-wrap {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: var(--space-md);
                padding: var(--space-xl) 0;
                color: var(--text-muted);
                font-size: var(--font-size-sm);
            }

            .loading-dots {
                display: flex;
                gap: 6px;
            }

            .dot {
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: var(--accent);
                animation: dot-bounce 1.2s infinite;
            }

            .dot:nth-child(2) {
                animation-delay: 0.2s;
            }
            .dot:nth-child(3) {
                animation-delay: 0.4s;
            }

            @keyframes dot-bounce {
                0%,
                60%,
                100% {
                    transform: translateY(0);
                    opacity: 0.6;
                }
                30% {
                    transform: translateY(-6px);
                    opacity: 1;
                }
            }

            .action-row {
                display: flex;
                gap: var(--space-sm);
                margin-top: var(--space-md);
                flex-wrap: wrap;
            }

            .btn {
                display: inline-flex;
                align-items: center;
                gap: var(--space-xs);
                padding: var(--space-xs) var(--space-md);
                border-radius: 100px;
                font-size: var(--font-size-sm);
                font-weight: var(--font-weight-medium);
                cursor: pointer;
                border: 1px solid var(--border);
                transition:
                    background var(--transition),
                    border-color var(--transition);
                background: var(--bg-elevated);
                color: var(--text-primary);
            }

            .btn:hover {
                background: var(--bg-hover);
                border-color: var(--border-strong);
            }

            .btn.primary {
                background: var(--accent);
                border-color: var(--accent);
                color: var(--btn-primary-text);
            }

            .btn.primary:hover {
                background: var(--accent-hover);
                border-color: var(--accent-hover);
            }

            .empty-state {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: var(--space-md);
                padding: var(--space-xl) 0;
                color: var(--text-muted);
                font-size: var(--font-size-sm);
                text-align: center;
            }

            .empty-state svg {
                opacity: 0.3;
            }
        `,
    ];

    static properties = {
        onNavigate: { type: Function },
        debriefContent: { type: String },
        debriefSessionId: { type: String },
        isLoading: { type: Boolean },
        error: { type: String },
        onRetry: { type: Function },
    };

    constructor() {
        super();
        this.onNavigate = () => {};
        this.debriefContent = null;
        this.debriefSessionId = null;
        this.isLoading = false;
        this.error = '';
        this.onRetry = () => {};
    }

    connectedCallback() {
        super.connectedCallback();
    }

    disconnectedCallback() {
        super.disconnectedCallback();
    }

    renderMarkdown(content) {
        return renderSafeMarkdown(content);
    }

    updated(changedProperties) {
        super.updated(changedProperties);
        if (changedProperties.has('debriefContent') && this.debriefContent) {
            const el = this.shadowRoot.querySelector('#debriefContent');
            if (el) {
                el.innerHTML = this.renderMarkdown(this.debriefContent);
            }
        }
    }

    _handleNewSession() {
        this.onNavigate('main');
    }

    _handleViewHistory() {
        this.onNavigate('history');
    }

    render() {
        return html`
            <div class="unified-page">
                <div class="unified-wrap">
                    <div>
                        <div class="page-title">Session Debrief</div>
                        <div class="page-subtitle">AI-generated analysis of your session performance</div>
                    </div>

                    ${
                        this.isLoading
                            ? html`
                                  <section class="surface">
                                      <div class="loading-wrap">
                                          <div class="loading-dots">
                                              <div class="dot"></div>
                                              <div class="dot"></div>
                                              <div class="dot"></div>
                                          </div>
                                          <span>Analyzing your session...</span>
                                      </div>
                                  </section>
                              `
                            : this.error
                              ? html`
                                    <section class="surface">
                                        <div class="empty-state">
                                            <span>Could not write the debrief: ${this.error}</span>
                                            <button class="btn primary" @click=${() => this.onRetry()}>Try Again</button>
                                        </div>
                                    </section>
                                `
                              : this.debriefContent
                                ? html`
                                      <section class="surface">
                                          <div class="debrief-content" id="debriefContent"></div>
                                      </section>

                                      <div class="action-row">
                                          <button class="btn primary" @click=${this._handleNewSession}>
                                              <svg
                                                  xmlns="http://www.w3.org/2000/svg"
                                                  width="14"
                                                  height="14"
                                                  viewBox="0 0 24 24"
                                                  fill="none"
                                                  stroke="currentColor"
                                                  stroke-width="2"
                                                  stroke-linecap="round"
                                                  stroke-linejoin="round"
                                              >
                                                  <path d="M12 5v14M5 12l7-7 7 7" />
                                              </svg>
                                              Start New Session
                                          </button>
                                          <button class="btn" @click=${this._handleViewHistory}>
                                              <svg
                                                  xmlns="http://www.w3.org/2000/svg"
                                                  width="14"
                                                  height="14"
                                                  viewBox="0 0 24 24"
                                                  fill="none"
                                                  stroke="currentColor"
                                                  stroke-width="2"
                                                  stroke-linecap="round"
                                                  stroke-linejoin="round"
                                              >
                                                  <path
                                                      d="M10 20.777a9 9 0 0 1-2.48-.969M14 3.223a9.003 9.003 0 0 1 0 17.554m-9.421-3.684a9 9 0 0 1-1.227-2.592M3.124 10.5c.16-.95.468-1.85.9-2.675l.169-.305m2.714-2.941A9 9 0 0 1 10 3.223M12 8v4l3 3"
                                                  />
                                              </svg>
                                              View in History
                                          </button>
                                      </div>
                                  `
                                : html`
                                      <section class="surface">
                                          <div class="empty-state">
                                              <svg
                                                  xmlns="http://www.w3.org/2000/svg"
                                                  width="40"
                                                  height="40"
                                                  viewBox="0 0 24 24"
                                                  fill="none"
                                                  stroke="currentColor"
                                                  stroke-width="1.5"
                                                  stroke-linecap="round"
                                                  stroke-linejoin="round"
                                              >
                                                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                                                  <polyline points="14 2 14 8 20 8" />
                                                  <line x1="16" y1="13" x2="8" y2="13" />
                                                  <line x1="16" y1="17" x2="8" y2="17" />
                                                  <polyline points="10 9 9 9 8 9" />
                                              </svg>
                                              <span>No debrief available yet.<br />Complete a session to generate one.</span>
                                              <button class="btn" @click=${this._handleNewSession}>Go to Home</button>
                                          </div>
                                      </section>
                                  `
                    }
                </div>
            </div>
        `;
    }
}

customElements.define('debrief-view', DebriefView);
