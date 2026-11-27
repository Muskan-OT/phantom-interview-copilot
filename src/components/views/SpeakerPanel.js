import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';

// Team Client Meeting speaker panel: every voice Deepgram detected on this connection, its recent
// words, and a participant picker. Voices are only ever labelled by what the user picks here.
//
// Transcript text is speech from other people, so it is only ever rendered as plain text through
// Lit's normal (escaping) bindings — never innerHTML / unsafeHTML.

const SIDE_TEXT = { me: 'ME', team: 'TEAM', client: 'CLIENT', unknown: 'UNKNOWN' };
// The default speaker-panel shortcut, per platform.
const PANEL_SHORTCUT = /Mac/i.test(navigator.platform || '') ? 'Cmd+4' : 'Ctrl+4';

function sideOf(participant) {
    if (!participant) return 'unknown';
    if (participant.isMe) return 'me';
    return participant.side === 'team' ? 'team' : 'client';
}

export class SpeakerPanel extends LitElement {
    static properties = {
        _open: { state: true },
        _connection: { state: true },
        _state: { state: true },
        _swapFrom: { state: true },
        _error: { state: true },
    };

    static styles = css`
        :host {
            display: block;
            font-family: var(--font);
            font-size: var(--font-size-sm);
            color: var(--text-primary);
            border-bottom: 1px solid var(--border);
            background: rgba(12, 12, 12, 0.92);
        }
        button,
        select {
            font: inherit;
        }
        .bar {
            display: flex;
            align-items: center;
            gap: var(--space-sm);
            width: 100%;
            padding: 6px var(--space-md);
            background: none;
            border: none;
            color: var(--text-secondary);
            cursor: pointer;
            text-align: left;
        }
        .bar-row {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
        }
        .bar-row .bar {
            flex: 1;
            width: auto;
        }
        .conn {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 4px var(--space-md);
        }
        .conn-text {
            color: var(--danger);
            font-size: var(--font-size-xs);
            font-weight: var(--font-weight-semibold);
        }
        .btn:disabled {
            opacity: 0.5;
            cursor: default;
        }
        .bar:hover {
            color: var(--text-primary);
        }
        .bar-title {
            font-weight: var(--font-weight-semibold);
            color: var(--text-primary);
        }
        .bar-unknown {
            color: var(--warning);
        }
        .bar-hint {
            margin-left: auto;
            font-size: var(--font-size-xs);
        }
        .body {
            max-height: 42vh;
            overflow-y: auto;
            padding: 0 var(--space-md) var(--space-sm);
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        .banner {
            border: 1px solid var(--warning);
            border-radius: var(--radius-md);
            padding: 6px 8px;
            background: rgba(212, 160, 23, 0.12);
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .banner-row {
            display: flex;
            align-items: center;
            gap: var(--space-sm);
        }
        .banner strong {
            color: var(--warning);
        }
        .prev-names {
            display: flex;
            flex-wrap: wrap;
            gap: 4px;
        }
        .prev-name {
            border: 1px solid var(--border-strong);
            border-radius: var(--radius-sm);
            padding: 1px 6px;
            font-size: var(--font-size-xs);
        }
        .prev-name.done {
            color: var(--text-secondary);
        }
        .voice {
            border: 1px solid var(--border-strong);
            border-left-width: 4px;
            border-radius: var(--radius-md);
            padding: 6px 8px;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .voice.side-me {
            border-left-color: var(--accent);
        }
        .voice.side-team {
            border-left-color: var(--success);
        }
        .voice.side-client {
            border-left-color: #f97316;
        }
        .voice.side-unknown {
            border-left-style: dashed;
            border-left-color: var(--text-secondary);
        }
        .voice.new-voice {
            box-shadow: 0 0 0 1px var(--warning);
        }
        .voice.swap-source {
            box-shadow: 0 0 0 2px var(--accent);
        }
        .voice-head {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }
        .badge {
            font-size: var(--font-size-xs);
            font-weight: var(--font-weight-semibold);
            letter-spacing: 0.04em;
            border-radius: var(--radius-sm);
            padding: 1px 6px;
            border: 1px solid currentColor;
        }
        .badge.side-me {
            color: #60a5fa;
        }
        .badge.side-team {
            color: #4ade80;
        }
        .badge.side-client {
            color: #fb923c;
        }
        .badge.side-unknown {
            color: var(--text-secondary);
            border-style: dashed;
        }
        .badge.new {
            color: var(--warning);
        }
        .source {
            color: var(--text-secondary);
            font-size: var(--font-size-xs);
        }
        .key {
            font-family: var(--font-mono);
            font-size: var(--font-size-xs);
            color: var(--text-muted);
        }
        .words {
            color: var(--text-secondary);
            font-style: italic;
            overflow: hidden;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            user-select: text;
        }
        .controls {
            display: flex;
            gap: 6px;
            align-items: center;
            flex-wrap: wrap;
        }
        select {
            flex: 1;
            min-width: 140px;
            background: var(--bg-elevated);
            color: var(--text-primary);
            border: 1px solid var(--border-strong);
            border-radius: var(--radius-sm);
            padding: 3px 6px;
            cursor: pointer;
        }
        .btn {
            background: var(--bg-elevated);
            color: var(--text-primary);
            border: 1px solid var(--border-strong);
            border-radius: var(--radius-sm);
            padding: 3px 8px;
            cursor: pointer;
            white-space: nowrap;
        }
        .btn:hover {
            background: var(--bg-hover);
        }
        .btn.primary {
            border-color: var(--accent);
            color: #93c5fd;
        }
        .suggestion {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: var(--font-size-xs);
            color: var(--text-secondary);
        }
        .empty,
        .error {
            font-size: var(--font-size-xs);
            color: var(--text-secondary);
            padding: 4px 0;
        }
        .error {
            color: var(--danger);
        }
    `;

    constructor() {
        super();
        this._open = false;
        this._connection = { state: 'connected' };
        this._state = { epoch: 0, scripted: false, participants: [], voices: [], resetNotice: false, previousEpochNames: [] };
        this._swapFrom = null;
        this._error = '';
        this._ipc = null;
    }

    connectedCallback() {
        super.connectedCallback();
        try {
            this._ipc = window.require('electron').ipcRenderer;
        } catch (error) {
            console.error('Speaker panel: IPC unavailable', error);
            return;
        }
        this._onUpdate = (event, state) => this._setState(state);
        this._onOpen = (event, state) => {
            this._setState(state);
            this._setOpen(true);
            this.updateComplete.then(() => this._focusFirstUnassigned());
        };
        this._onConnection = (event, connection) => {
            if (connection && typeof connection === 'object') this._connection = connection;
        };
        this._ipc.on('team:speakers-updated', this._onUpdate);
        this._ipc.on('team:open-panel', this._onOpen);
        this._ipc.on('team:connection', this._onConnection);
        this._ipc
            .invoke('team:get-state')
            .then(result => {
                if (!result || !result.success) return;
                this._setState(result.data);
                if (result.data.connection) this._connection = result.data.connection;
            })
            .catch(() => {});
    }

    disconnectedCallback() {
        super.disconnectedCallback();
        if (this._ipc) {
            this._ipc.removeListener('team:speakers-updated', this._onUpdate);
            this._ipc.removeListener('team:open-panel', this._onOpen);
            this._ipc.removeListener('team:connection', this._onConnection);
            // Leaving the session view closes the panel, so click-through goes back to what it was.
            if (this._open) this._ipc.send('team:panel-closed');
        }
    }

    // Main turns click-through off when Cmd+4 opens the panel; it restores it when told the panel closed.
    _setOpen(open) {
        if (this._open && !open && this._ipc) this._ipc.send('team:panel-closed');
        this._open = open;
    }

    _setState(state) {
        if (!state || typeof state !== 'object') return;
        // A reconnect makes every key from the old epoch invalid, including a pending swap.
        if (state.epoch !== this._state.epoch) this._swapFrom = null;
        this._state = state;
        if (state.resetNotice) this._setOpen(true);
    }

    _focusFirstUnassigned() {
        const select = this.renderRoot.querySelector('.voice.side-unknown select') || this.renderRoot.querySelector('select');
        if (select) select.focus();
    }

    async _invoke(channel, ...args) {
        this._error = '';
        try {
            const result = await this._ipc.invoke(channel, ...args);
            if (result && result.success === false && result.error) this._error = result.error;
            return result;
        } catch (error) {
            this._error = error.message;
            return null;
        }
    }

    _onPick(voiceKey, participantId) {
        if (participantId) this._invoke('team:assign', voiceKey, participantId);
        else this._invoke('team:unassign', voiceKey);
    }

    _onSwap(voiceKey) {
        if (!this._swapFrom) {
            this._swapFrom = voiceKey;
            return;
        }
        if (this._swapFrom === voiceKey) {
            this._swapFrom = null;
            return;
        }
        const from = this._swapFrom;
        this._swapFrom = null;
        this._invoke('team:swap', from, voiceKey);
    }

    _participant(id) {
        return this._state.participants.find(p => p.id === id) || null;
    }

    _participantText(p) {
        const parts = [p.name || '(unnamed)', SIDE_TEXT[sideOf(p)]];
        if (p.role) parts.push(p.role);
        return parts.join(' · ');
    }

    _renderBanner() {
        const { resetNotice, previousEpochNames } = this._state;
        if (!resetNotice) return '';
        return html`
            <div class="banner" role="alert">
                <div class="banner-row">
                    <strong>Speakers reset, reassign</strong>
                    <span>Deepgram reconnected, so every voice is UNKNOWN again.</span>
                    <button class="btn" style="margin-left:auto" @click=${() => this._invoke('team:dismiss-reset')}>Dismiss</button>
                </div>
                ${
                    previousEpochNames.length
                        ? html`<div class="prev-names">
                              <span class="source">Before the reconnect:</span>
                              ${previousEpochNames.map(
                                  n =>
                                      html`<span class="prev-name ${n.reassigned ? 'done' : ''}"
                                          >${n.name} · ${n.side}${n.reassigned ? ' (reassigned)' : ''}</span
                                      >`
                              )}
                          </div>`
                        : ''
                }
            </div>
        `;
    }

    _renderVoice(voice) {
        const participant = this._participant(voice.participantId);
        const side = sideOf(participant);
        const suggested = !participant && voice.suggestedParticipantId ? this._participant(voice.suggestedParticipantId) : null;
        const isNew = voice.newAfterAssignment && !participant;
        const isSwapSource = this._swapFrom === voice.key;
        const swapping = !!this._swapFrom;
        const source = `${voice.channel === 'mic' ? 'Mic' : 'Call'} voice ${voice.speaker + 1}`;

        return html`
            <div class="voice side-${side} ${isNew ? 'new-voice' : ''} ${isSwapSource ? 'swap-source' : ''}">
                <div class="voice-head">
                    <span class="badge side-${side}">${SIDE_TEXT[side]}</span>
                    <span>${participant ? participant.name || '(unnamed)' : 'Unassigned'}</span>
                    <span class="source">${source}</span>
                    <span class="key">${voice.key}</span>
                    ${isNew ? html`<span class="badge new" title="Appeared after you assigned someone — Deepgram may have renumbered a known speaker">NEW VOICE</span>` : ''}
                </div>
                <div class="words">${voice.recentText ? `“${voice.recentText}”` : '(no words yet)'}</div>
                ${
                    suggested
                        ? html`<div class="suggestion">
                              <span>Suggested: ${this._participantText(suggested)}</span>
                              <button class="btn primary" @click=${() => this._invoke('team:assign', voice.key, suggested.id)}>Confirm</button>
                          </div>`
                        : ''
                }
                <div class="controls">
                    <select
                        aria-label=${`Participant for ${source}`}
                        .value=${voice.participantId || ''}
                        @change=${e => this._onPick(voice.key, e.target.value)}
                    >
                        <option value="" ?selected=${!voice.participantId}>Unassigned (UNKNOWN)</option>
                        ${this._state.participants
                            // Scripted mode (My mic: Off): "me" is never a voice — the user's lines come from their answers.
                            .filter(p => p.name && !(this._state.scripted && p.isMe))
                            .map(p => html`<option value=${p.id} ?selected=${p.id === voice.participantId}>${this._participantText(p)}</option>`)}
                    </select>
                    <button class="btn ${swapping && !isSwapSource ? 'primary' : ''}" @click=${() => this._onSwap(voice.key)}>
                        ${isSwapSource ? 'Cancel swap' : swapping ? 'Swap with this' : 'Swap'}
                    </button>
                </div>
            </div>
        `;
    }

    // Shown while the live connection is down: countdown / attempt, and "Reconnect now".
    _renderConnection() {
        const c = this._connection || {};
        if (!c.state || c.state === 'connected' || c.state === 'closed') return '';
        const text =
            c.state === 'waiting'
                ? `Disconnected — retry in ${c.secondsLeft}s`
                : c.state === 'connecting'
                  ? `Reconnecting (attempt ${c.attempt})…`
                  : 'Disconnected — stopped retrying';
        return html`
            <div class="conn" role="status">
                <span class="conn-text">${text}</span>
                <button class="btn primary" ?disabled=${c.state === 'connecting'} @click=${() => this._invoke('team:reconnect-now')}>
                    Reconnect now
                </button>
            </div>
        `;
    }

    render() {
        const { voices, participants } = this._state;
        const unknown = voices.filter(v => !v.participantId).length;
        const named = participants.filter(p => p.name).length;

        return html`
            <div class="bar-row">
                <button class="bar" @click=${() => this._setOpen(!this._open)} aria-expanded=${this._open ? 'true' : 'false'}>
                    <span class="bar-title">Speakers</span>
                    ${this._state.scripted ? html`<span title="My mic is off: your answers count as what you said">Mic off (scripted)</span>` : ''}
                    <span>${voices.length} voice${voices.length === 1 ? '' : 's'}</span>
                    ${unknown ? html`<span class="bar-unknown">${unknown} unknown</span>` : ''}
                    ${this._state.resetNotice ? html`<span class="bar-unknown">reset, reassign</span>` : ''}
                    <span class="bar-hint">${this._open ? 'Hide' : 'Show'} (${PANEL_SHORTCUT})</span>
                </button>
                ${this._renderConnection()}
            </div>
            ${
                this._open
                    ? html`<div class="body">
                          ${this._renderBanner()}
                          ${!named ? html`<div class="empty">No participants yet. Add them in AI Context → Team Client Meeting.</div>` : ''}
                          ${voices.length ? voices.map(v => this._renderVoice(v)) : html`<div class="empty">No voices heard yet on this connection.</div>`}
                          ${this._swapFrom ? html`<div class="empty">Pick the second voice to swap with, or Cancel swap.</div>` : ''}
                          ${this._error ? html`<div class="error">${this._error}</div>` : ''}
                      </div>`
                    : ''
            }
        `;
    }
}

customElements.define('speaker-panel', SpeakerPanel);
