import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { unifiedPageStyles } from './sharedPageStyles.js';

// "Connect Mobile Phone": starts the local mirror server and shows a QR code the phone can scan
// to follow answers live on the same Wi-Fi.
export class MobileView extends LitElement {
    static styles = [
        unifiedPageStyles,
        css`
            .qr-wrap {
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: var(--space-sm);
            }

            .mirror-qr {
                display: block;
                width: 200px;
                max-width: 100%;
                height: auto;
                border-radius: var(--radius-sm);
                image-rendering: pixelated;
            }

            .mirror-url {
                width: 100%;
                box-sizing: border-box;
            }

            .hint {
                color: var(--text-muted);
                font-size: var(--font-size-xs);
                line-height: 1.45;
            }

            .actions {
                display: flex;
                gap: var(--space-sm);
                flex-wrap: wrap;
                margin-top: var(--space-sm);
            }

            .actions .control {
                width: auto;
                padding: 8px 10px;
                cursor: pointer;
            }
        `,
    ];

    static properties = {
        _info: { state: true },
        _busy: { state: true },
        _error: { state: true },
    };

    constructor() {
        super();
        this._info = null;
        this._busy = false;
        this._error = '';
    }

    connectedCallback() {
        super.connectedCallback();
        this._setEnabled(true);
    }

    async _invokeMain(channel, ...args) {
        if (!window.require) return null;
        const { ipcRenderer } = window.require('electron');
        return ipcRenderer.invoke(channel, ...args);
    }

    async _setEnabled(enabled) {
        this._busy = true;
        this._error = '';
        try {
            const result = await this._invokeMain('mobile-mirror:set-enabled', enabled);
            if (result?.success) {
                this._info = result.data;
            } else {
                this._error = result?.error || 'Could not start the mobile connection';
            }
        } finally {
            this._busy = false;
        }
    }

    // Restarting the server issues a new link, so phones holding the old one are cut off.
    async _newLink() {
        await this._setEnabled(false);
        await this._setEnabled(true);
    }

    renderConnected(info) {
        if (!info.links.length) {
            return html`<div class="status error">No network connection found. Connect this computer to Wi-Fi, then press New link.</div>`;
        }
        return html`
            <div class="qr-wrap">
                ${info.links.map(
                    link => html`
                        <img class="mirror-qr" src=${link.qr} alt="QR code for ${link.url}" />
                        <input class="control mirror-url" readonly .value=${link.url} @focus=${e => e.target.select()} />
                    `
                )}
            </div>
            <div class="hint" style="margin-top: var(--space-sm);">
                Scan with your phone's camera. The phone must be on the same Wi-Fi as this computer. If macOS asks to allow incoming
                connections, click Allow.
            </div>
        `;
    }

    render() {
        const info = this._info;
        const running = info?.running;
        return html`
            <div class="unified-page">
                <div class="unified-wrap">
                    <div class="page-title">Connect Mobile Phone</div>
                    <section class="surface">
                        ${running
                            ? this.renderConnected(info)
                            : html`<div class="hint">${this._busy ? 'Starting...' : 'Mobile connection is off.'}</div>`}
                        ${this._error ? html`<div class="status error">${this._error}</div>` : ''}
                        <div class="actions">
                            ${running
                                ? html`
                                      <button class="control" ?disabled=${this._busy} @click=${this._newLink}>New link</button>
                                      <button class="control" ?disabled=${this._busy} @click=${() => this._setEnabled(false)}>Disconnect</button>
                                  `
                                : html`<button class="control" ?disabled=${this._busy} @click=${() => this._setEnabled(true)}>Connect</button>`}
                        </div>
                    </section>
                </div>
            </div>
        `;
    }
}

customElements.define('mobile-view', MobileView);
