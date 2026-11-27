import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { unifiedPageStyles } from './sharedPageStyles.js';

// Profiles that use the meeting-style form (name / context / about you / goal) instead of the
// interview résumé form. Each keeps its own values; "Your Name" is shared between them.
// The team profile adds "Your Role" and "Participants" so the AI can tell teammates from clients.
const PROFILE_FORM_PROFILES = ['meeting', 'sales', 'team'];

export class AICustomizeView extends LitElement {
    static styles = [
        unifiedPageStyles,
        css`
            .unified-page {
                height: 100%;
            }
            .unified-wrap {
                padding-bottom: var(--space-lg);
            }
            textarea.control {
                resize: vertical;
            }
            .full-width {
                width: 100%;
            }
            .accordion-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                cursor: pointer;
                padding: var(--space-sm) 0;
                user-select: none;
                border-top: 1px solid var(--border);
                margin-top: var(--space-sm);
            }
            .accordion-header-label {
                font-size: var(--font-size-sm);
                font-weight: var(--font-weight-medium);
                color: var(--text-secondary);
                display: flex;
                align-items: center;
                gap: var(--space-xs);
            }
            .accordion-chevron {
                transition: transform var(--transition);
                color: var(--text-muted);
            }
            .accordion-chevron.open {
                transform: rotate(180deg);
            }
            .accordion-body {
                display: none;
                flex-direction: column;
                gap: var(--space-sm);
            }
            .accordion-body.open {
                display: flex;
            }
            .save-badge {
                display: inline-flex;
                align-items: center;
                font-size: var(--font-size-xs);
                color: var(--success, #22C55E);
                gap: 3px;
                opacity: 0;
                transition: opacity var(--transition);
            }
            .save-badge.visible {
                opacity: 1;
            }
        `,
    ];

    static properties = {
        selectedProfile: { type: String },
        onProfileChange: { type: Function },
        _intake: { state: true },
        _customInstructions: { state: true },
        _profileIntake: { state: true },
        _teamMicOn: { state: true },
        _accordionOpen: { state: true },
        _saveBadgeVisible: { state: true },
        _uploadingResume: { state: true },
        _uploadStatus: { state: true },
        _uploadStatusIsError: { state: true },
    };

    constructor() {
        super();
        this.selectedProfile = 'interview';
        this.onProfileChange = () => {};
        this._intake = {
            role: '',
            company: '',
            jobDescription: '',
            resume: '',
            techStack: '',
            achievements: '',
        };
        this._customInstructions = '';
        this._profileIntake = { yourName: '' };
        this._teamMicOn = false;
        this._accordionOpen = false;
        this._saveBadgeVisible = false;
        this._saveTimer = null;
        this._uploadingResume = false;
        this._uploadStatus = '';
        this._uploadStatusIsError = false;
        this._loadFromStorage();
    }

    async _loadFromStorage() {
        try {
            const prefs = await phantom.storage.getPreferences();
            const intake = prefs.contextIntake || {};
            this._intake = {
                role: intake.role || '',
                company: intake.company || '',
                jobDescription: intake.jobDescription || '',
                resume: intake.resume || '',
                techStack: intake.techStack || '',
                achievements: intake.achievements || '',
            };
            this._customInstructions = prefs.customPrompt || '';
            const profileIntake = prefs.profileIntake && typeof prefs.profileIntake === 'object' ? prefs.profileIntake : {};
            this._profileIntake = { yourName: '', ...profileIntake };
            this._teamMicOn = prefs.teamMicOn === true;
            this.requestUpdate();
            await this._migrateTeamParticipants();
        } catch (error) {
            console.error('Error loading AI customize storage:', error);
        }
    }

    // ============ Team participants (structured rows) ============

    _ipc() {
        return window.require('electron').ipcRenderer;
    }

    // The Team profile used to keep Participants as free text. Convert it to rows once, keep the
    // lines that couldn't be parsed so the user can fix them, and save the rows.
    async _migrateTeamParticipants() {
        const team = this._profileIntake.team || {};
        if (typeof team.participants !== 'string' || !team.participants.trim()) return;
        const result = await this._ipc().invoke(
            'team:parse-legacy-participants',
            team.participants,
            this._profileIntake.yourName || '',
            team.yourRole || ''
        );
        if (!result || !result.success) return;
        this._profileIntake = {
            ...this._profileIntake,
            team: { ...team, participants: [], participantsUnparsed: result.data.unparsed },
        };
        await this._saveTeamParticipants(result.data.participants, { immediate: true });
    }

    _teamParticipants() {
        const rows = this._profileIntake.team && this._profileIntake.team.participants;
        return Array.isArray(rows) ? rows : [];
    }

    // Updates the rows locally right away; the main process validates and saves them (debounced
    // while typing) and updates the live speaker registry.
    async _saveTeamParticipants(rows, { immediate = false } = {}) {
        this._profileIntake = { ...this._profileIntake, team: { ...(this._profileIntake.team || {}), participants: rows } };
        if (this._participantsTimer) clearTimeout(this._participantsTimer);
        const send = async () => {
            this._participantsTimer = null;
            try {
                const result = await this._ipc().invoke('team:set-participants', this._teamParticipants());
                if (result && result.success) this._showSaveBadge();
                else console.error('Error saving participants:', result && result.error);
            } catch (error) {
                console.error('Error saving participants:', error);
            }
        };
        if (immediate) await send();
        else this._participantsTimer = setTimeout(send, 300);
    }

    _updateParticipant(id, field, value) {
        const rows = this._teamParticipants().map(row => {
            if (field === 'isMe') return { ...row, isMe: value ? row.id === id : row.id === id ? false : row.isMe };
            return row.id === id ? { ...row, [field]: value } : row;
        });
        this._saveTeamParticipants(rows, { immediate: field === 'isMe' || field === 'side' });
    }

    _addParticipant() {
        const rows = this._teamParticipants();
        const random = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
        const id = `p-${random.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`;
        this._saveTeamParticipants([...rows, { id, name: '', side: 'client', role: '', isMe: !rows.some(r => r.isMe) }], { immediate: true });
    }

    _removeParticipant(id) {
        this._saveTeamParticipants(
            this._teamParticipants().filter(row => row.id !== id),
            { immediate: true }
        );
    }

    async _dismissUnparsed() {
        const team = { ...(this._profileIntake.team || {}), participantsUnparsed: [] };
        this._profileIntake = { ...this._profileIntake, team };
        try {
            await phantom.storage.updatePreference('profileIntake', this._profileIntake);
        } catch (error) {
            console.error('Error saving participants:', error);
        }
    }

    _handleProfileChange(e) {
        this.onProfileChange(e.target.value);
    }

    // Build the concatenated customPrompt from the intake fields
    _buildCustomPrompt(intake, customInstructions) {
        const parts = [];
        if (intake.role) parts.push(`Role/Job Title: ${intake.role}`);
        if (intake.company) parts.push(`Target Company: ${intake.company}`);
        if (intake.techStack) parts.push(`Tech Stack & Skills: ${intake.techStack}`);
        if (intake.jobDescription) parts.push(`Job Description:\n${intake.jobDescription}`);
        if (intake.resume) parts.push(`Resume / Experience Summary:\n${intake.resume}`);
        if (intake.achievements) parts.push(`Key Achievements:\n${intake.achievements}`);
        if (customInstructions) parts.push(`Additional Instructions:\n${customInstructions}`);
        return parts.join('\n\n');
    }

    async _handleUploadResume() {
        if (this._uploadingResume) return;
        this._uploadingResume = true;
        this._uploadStatus = '';
        this.requestUpdate();

        try {
            const result = await phantom.storage.uploadResume();
            if (result.canceled) {
                // User closed the picker — nothing to report.
                return;
            }
            if (!result.success) {
                this._uploadStatus = result.error || 'Could not read that file.';
                this._uploadStatusIsError = true;
                return;
            }
            await this._saveIntakeField('resume', result.text);
            this._uploadStatus = result.truncated
                ? `Loaded ${result.fileName} (trimmed to fit — it was long)`
                : `Loaded ${result.fileName}`;
            this._uploadStatusIsError = false;
        } catch (error) {
            console.error('Error uploading résumé:', error);
            this._uploadStatus = 'Something went wrong reading that file.';
            this._uploadStatusIsError = true;
        } finally {
            this._uploadingResume = false;
            this.requestUpdate();
            if (this._uploadStatusTimer) clearTimeout(this._uploadStatusTimer);
            this._uploadStatusTimer = setTimeout(() => {
                this._uploadStatus = '';
                this.requestUpdate();
            }, 6000);
        }
    }

    async _saveIntakeField(field, value) {
        const updated = { ...this._intake, [field]: value };
        this._intake = updated;
        const builtPrompt = this._buildCustomPrompt(updated, this._customInstructions);
        try {
            await phantom.storage.updatePreference('contextIntake', updated);
            await phantom.storage.updatePreference('customPrompt', builtPrompt);
            this._showSaveBadge();
        } catch (error) {
            console.error('Error saving intake field:', error);
        }
    }

    async _saveCustomInstructions(value) {
        this._customInstructions = value;
        const builtPrompt = this._buildCustomPrompt(this._intake, value);
        try {
            await phantom.storage.updatePreference('customPrompt', builtPrompt);
            this._showSaveBadge();
        } catch (error) {
            console.error('Error saving custom instructions:', error);
        }
    }

    _isMeetingStyle() {
        return PROFILE_FORM_PROFILES.includes(this.selectedProfile);
    }

    // Values for one meeting-style profile, with every field defaulted to ''.
    _getProfileData(profile) {
        const data = (this._profileIntake && this._profileIntake[profile]) || {};
        return {
            yourRole: data.yourRole || '',
            meetingContext: data.meetingContext || '',
            aboutYou: data.aboutYou || '',
            goal: data.goal || '',
            customInstructions: data.customInstructions || '',
            // Team only: company names (also used as Deepgram key terms).
            myCompany: data.myCompany || '',
            clientCompany: data.clientCompany || '',
            // Team only: structured rows (see teamParticipants.js) and lines the migration couldn't read.
            participants: Array.isArray(data.participants) ? data.participants : data.participants || '',
            participantsUnparsed: Array.isArray(data.participantsUnparsed) ? data.participantsUnparsed : [],
        };
    }

    // Build the customPrompt used for a meeting-style session. Empty sections are left out
    // (Your Role / Participants are only ever filled in for the team profile).
    _buildProfilePrompt(name, data) {
        const parts = [];
        if (name) parts.push(`My Name: ${name} — I am the person on this call; always respond as me, in the first person.`);
        if (data.yourRole) parts.push(`My Role in This Meeting:\n${data.yourRole}`);
        if (data.myCompany) parts.push(`My Company: ${data.myCompany}`);
        if (data.clientCompany) parts.push(`Client Company: ${data.clientCompany}`);
        // Team participants are not added here: the main process injects them as a structured block.
        if (data.meetingContext) parts.push(`Meeting Context:\n${data.meetingContext}`);
        if (data.aboutYou) parts.push(`About Me & Experience:\n${data.aboutYou}`);
        if (data.goal) parts.push(`My Goal for This Call:\n${data.goal}\n(Steer responses toward this goal.)`);
        if (data.customInstructions) parts.push(`Additional Instructions:\n${data.customInstructions}`);
        return parts.join('\n\n');
    }

    async _saveProfileField(field, value) {
        const profile = this.selectedProfile;
        if (!PROFILE_FORM_PROFILES.includes(profile)) return;

        const updated =
            field === 'yourName'
                ? { ...this._profileIntake, yourName: value }
                : { ...this._profileIntake, [profile]: { ...this._getProfileData(profile), [field]: value } };
        this._profileIntake = updated;

        // The name is shared, so rebuild the prompt for every meeting-style profile.
        const prompts = {};
        for (const p of PROFILE_FORM_PROFILES) {
            prompts[p] = this._buildProfilePrompt(updated.yourName || '', this._getProfileData(p));
        }

        try {
            await phantom.storage.updatePreference('profileIntake', updated);
            await phantom.storage.updatePreference('profilePrompts', prompts);
            this._showSaveBadge();
        } catch (error) {
            console.error('Error saving profile field:', error);
        }
    }

    _renderSaveBadge() {
        return html`
            <span class="save-badge ${this._saveBadgeVisible ? 'visible' : ''}">
                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                Saved
            </span>
        `;
    }

    _renderAccordion(value, onInput, placeholder, helpText) {
        return html`
            <div class="accordion-header" @click=${this._toggleAccordion}>
                <span class="accordion-header-label">
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
                    </svg>
                    Custom Instructions (Power Users)
                </span>
                <svg
                    class="accordion-chevron ${this._accordionOpen ? 'open' : ''}"
                    xmlns="http://www.w3.org/2000/svg" width="14" height="14"
                    viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                >
                    <path d="m6 9 6 6 6-6"/>
                </svg>
            </div>
            <div class="accordion-body ${this._accordionOpen ? 'open' : ''}">
                <textarea class="control" style="min-height:80px" placeholder=${placeholder} .value=${value} @input=${onInput}></textarea>
                <div class="form-help">${helpText}</div>
            </div>
        `;
    }

    // Team profile only: who is on the call and which side they're on.
    _renderTeamFields(data) {
        return html`
            <!-- My mic: On (mic + call) / Off (scripted: call audio only) -->
            <div class="form-group vertical">
                <label class="form-label">My mic</label>
                <select
                    class="control"
                    style="width:auto"
                    aria-label="My mic"
                    .value=${this._teamMicOn ? 'on' : 'off'}
                    @change=${e => this._setTeamMic(e.target.value === 'on')}
                >
                    <option value="off" ?selected=${!this._teamMicOn}>Off (scripted)</option>
                    <option value="on" ?selected=${this._teamMicOn}>On</option>
                </select>
                <div class="form-help">
                    ${this._teamMicOn
                        ? 'Your microphone is captured on its own channel next to the call audio.'
                        : 'Only the call audio is captured; your microphone is never opened. The answers you read out count as what you said: each one goes into the transcript as your line on the next Answer Now, unless you press Discard before speaking.'}
                    Takes effect when the next session starts.
                </div>
            </div>

            <!-- Company names: context for the AI, and key terms so live transcription spells them right -->
            <div class="form-group">
                <label class="form-label">My Company</label>
                <input
                    type="text"
                    class="control full-width"
                    style="width:100%;flex:1"
                    placeholder="e.g. your agency or company name"
                    .value=${data.myCompany}
                    @input=${e => this._saveProfileField('myCompany', e.target.value)}
                />
            </div>
            <div class="form-group">
                <label class="form-label">Client Company</label>
                <input
                    type="text"
                    class="control full-width"
                    style="width:100%;flex:1"
                    placeholder="e.g. the client's business name"
                    .value=${data.clientCompany}
                    @input=${e => this._saveProfileField('clientCompany', e.target.value)}
                />
            </div>

            <!-- Your Role -->
            <div class="form-group">
                <label class="form-label">Your Role</label>
                <input
                    type="text"
                    class="control full-width"
                    style="width:100%;flex:1"
                    placeholder="e.g. Technical lead — architecture, integrations, timelines"
                    .value=${data.yourRole}
                    @input=${e => this._saveProfileField('yourRole', e.target.value)}
                />
            </div>

            ${this._renderParticipantsEditor(data)}
        `;
    }

    // Team participants: one row per person — name, side (team / client), role, and "this is me".
    // Values are bound with Lit property bindings, so typed text is never treated as markup.
    _renderParticipantsEditor(data) {
        const rows = this._teamParticipants();
        const meCount = rows.filter(r => r.isMe).length;
        return html`
            <div class="form-group vertical">
                <label class="form-label">Participants</label>
                ${data.participantsUnparsed.length
                    ? html`<div class="form-help" style="color:var(--warning)">
                          These lines from your old Participants list couldn't be read. Add them as rows below, then dismiss:
                          <ul style="margin:4px 0;padding-left:18px">
                              ${data.participantsUnparsed.map(line => html`<li>${line}</li>`)}
                          </ul>
                          <button class="control" style="width:auto" @click=${() => this._dismissUnparsed()}>Dismiss</button>
                      </div>`
                    : ''}
                <div style="display:flex;flex-direction:column;gap:6px;width:100%">
                    ${rows.map(
                        row => html`
                            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                                <input
                                    type="text"
                                    class="control"
                                    style="flex:2;min-width:110px"
                                    placeholder="Name"
                                    aria-label="Participant name"
                                    .value=${row.name}
                                    @input=${e => this._updateParticipant(row.id, 'name', e.target.value)}
                                />
                                <select
                                    class="control"
                                    style="flex:0 0 auto;width:auto"
                                    aria-label="Side"
                                    ?disabled=${row.isMe}
                                    .value=${row.side}
                                    @change=${e => this._updateParticipant(row.id, 'side', e.target.value)}
                                >
                                    <option value="team" ?selected=${row.side === 'team'}>My team</option>
                                    <option value="client" ?selected=${row.side === 'client'}>Client</option>
                                </select>
                                <input
                                    type="text"
                                    class="control"
                                    style="flex:2;min-width:110px"
                                    placeholder="Role (e.g. CTO)"
                                    aria-label="Participant role"
                                    .value=${row.role}
                                    @input=${e => this._updateParticipant(row.id, 'role', e.target.value)}
                                />
                                <label style="display:flex;align-items:center;gap:4px;font-size:var(--font-size-xs);white-space:nowrap">
                                    <input type="checkbox" .checked=${row.isMe} @change=${e => this._updateParticipant(row.id, 'isMe', e.target.checked)} />
                                    This is me
                                </label>
                                <button class="control" style="width:auto" title="Remove" aria-label="Remove participant" @click=${() => this._removeParticipant(row.id)}>
                                    ✕
                                </button>
                            </div>
                        `
                    )}
                    <button class="control" style="width:auto;align-self:flex-start" @click=${() => this._addParticipant()}>+ Add participant</button>
                </div>
                ${rows.length && meCount !== 1
                    ? html`<div class="form-help" style="color:var(--warning)">Tick "This is me" on exactly one row.</div>`
                    : ''}
                <div class="form-help">
                    ${this._teamMicOn
                        ? "Voices on both the mic and the call are told apart automatically. Wear headphones so the call audio doesn't leak into your mic."
                        : 'Voices on the call are told apart automatically. "This is me" is never assigned to a voice in scripted mode.'}
                    During the call, press ${/Mac/i.test(navigator.platform || '') ? 'Cmd+4' : 'Ctrl+4'} to open the speaker panel and assign each voice to a person here.
                    Until you do, a voice reaches the AI as UNKNOWN.
                </div>
            </div>
        `;
    }

    _renderMeetingForm() {
        const profile = this.selectedProfile;
        const isSales = profile === 'sales';
        const isTeam = profile === 'team';
        const data = this._getProfileData(profile);
        const title = isSales ? 'Sales Call Setup' : isTeam ? 'Team Meeting Setup' : 'Meeting Setup';

        return html`
            <section class="surface">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
                    <div class="surface-title">${title}</div>
                    ${this._renderSaveBadge()}
                </div>
                <div class="surface-subtitle">
                    The AI speaks as you, using this context. Saved separately for ${this._getProfileName(profile)}.
                </div>

                <div class="form-grid">
                    <!-- Your Name (shared between meeting-style profiles) -->
                    <div class="form-group">
                        <label class="form-label">Your Name</label>
                        <input
                            type="text"
                            class="control full-width"
                            style="width:100%;flex:1"
                            placeholder="e.g. Adeel Shahzad"
                            .value=${this._profileIntake.yourName || ''}
                            @input=${e => this._saveProfileField('yourName', e.target.value)}
                        />
                    </div>

                    ${isTeam ? this._renderTeamFields(data) : ''}

                    <!-- Meeting Context -->
                    <div class="form-group vertical">
                        <label class="form-label">${isSales ? 'Call Context' : 'Meeting Context'}</label>
                        <textarea
                            class="control"
                            style="min-height:120px"
                            placeholder=${isSales
                                ? 'Paste the product, prospect, pricing, likely objections...'
                                : 'Paste the project / client background, agenda, people on the call...'}
                            .value=${data.meetingContext}
                            @input=${e => this._saveProfileField('meetingContext', e.target.value)}
                        ></textarea>
                    </div>

                    <!-- About You & Experience -->
                    <div class="form-group vertical">
                        <label class="form-label">About You & Experience</label>
                        <textarea
                            class="control"
                            style="min-height:120px"
                            placeholder="Paste your about / bio and relevant experience..."
                            .value=${data.aboutYou}
                            @input=${e => this._saveProfileField('aboutYou', e.target.value)}
                        ></textarea>
                    </div>

                    <!-- Goal -->
                    <div class="form-group vertical">
                        <label class="form-label">Goal</label>
                        <textarea
                            class="control"
                            style="min-height:70px"
                            placeholder=${isSales
                                ? 'e.g. Book a demo for next week; get budget confirmed.'
                                : 'e.g. Get agreement to start the documentation at $100/hr; confirm NDA.'}
                            .value=${data.goal}
                            @input=${e => this._saveProfileField('goal', e.target.value)}
                        ></textarea>
                    </div>
                </div>

                ${this._renderAccordion(
                    data.customInstructions,
                    e => this._saveProfileField('customInstructions', e.target.value),
                    "Raw instructions appended after the context above. For example: 'Keep replies under 3 sentences', 'Never quote a price'...",
                    `These instructions apply only to ${this._getProfileName(profile)}.`
                )}
            </section>
        `;
    }

    async _setTeamMic(on) {
        this._teamMicOn = on;
        try {
            await phantom.storage.updatePreference('teamMicOn', on);
            this._showSaveBadge();
        } catch (error) {
            console.error('Error saving My mic setting:', error);
        }
    }

    _showSaveBadge() {
        this._saveBadgeVisible = true;
        if (this._saveTimer) clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => {
            this._saveBadgeVisible = false;
            this.requestUpdate();
        }, 1500);
        this.requestUpdate();
    }

    _toggleAccordion() {
        this._accordionOpen = !this._accordionOpen;
    }

    _getProfileName(profile) {
        const names = {
            interview: 'Job Interview',
            sales: 'Sales Call',
            meeting: 'Business Meeting',
            presentation: 'Presentation',
            negotiation: 'Negotiation',
            team: 'Team Client Meeting',
            exam: 'Exam Assistant',
        };
        return names[profile] || profile;
    }

    render() {
        const profiles = [
            { value: 'interview', label: 'Job Interview' },
            { value: 'sales', label: 'Sales Call' },
            { value: 'meeting', label: 'Business Meeting' },
            { value: 'presentation', label: 'Presentation' },
            { value: 'negotiation', label: 'Negotiation' },
            { value: 'team', label: 'Team Client Meeting' },
            { value: 'exam', label: 'Exam Assistant' },
        ];

        const intake = this._intake;

        return html`
            <div class="unified-page">
                <div class="unified-wrap">
                    <div>
                        <div class="page-title">AI Context</div>
                        <div class="page-subtitle">Provide your background so the AI can tailor every answer to you</div>
                    </div>

                    <!-- Profile selector -->
                    <section class="surface">
                        <div class="surface-title">Session Profile</div>
                        <div class="surface-subtitle">Sets the scenario context for the AI assistant</div>
                        <div class="form-grid">
                            <div class="form-group">
                                <label class="form-label">Profile</label>
                                <select class="control" .value=${this.selectedProfile} @change=${this._handleProfileChange}>
                                    ${profiles.map(p => html`<option value=${p.value} ?selected=${this.selectedProfile === p.value}>${p.label}</option>`)}
                                </select>
                            </div>
                        </div>
                    </section>

                    ${this._isMeetingStyle() ? this._renderMeetingForm() : this._renderInterviewForm(intake)}
                </div>
            </div>
        `;
    }

    // Original résumé-style form, used by Job Interview and every non-meeting profile.
    _renderInterviewForm(intake) {
        return html`
                    <!-- Context intake form -->
                    <section class="surface">
                        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
                            <div class="surface-title">Your Background</div>
                            <span class="save-badge ${this._saveBadgeVisible ? 'visible' : ''}">
                                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                                Saved
                            </span>
                        </div>
                        <div class="surface-subtitle">The AI uses this to give personalized, on-point answers</div>

                        <div class="form-grid">
                            <!-- Role / Job Title -->
                            <div class="form-group">
                                <label class="form-label">Role / Job Title</label>
                                <input
                                    type="text"
                                    class="control full-width"
                                    style="width:100%;flex:1"
                                    placeholder="e.g. Senior Software Engineer"
                                    .value=${intake.role}
                                    @input=${e => this._saveIntakeField('role', e.target.value)}
                                />
                            </div>

                            <!-- Target Company -->
                            <div class="form-group">
                                <label class="form-label">Target Company</label>
                                <input
                                    type="text"
                                    class="control full-width"
                                    style="width:100%;flex:1"
                                    placeholder="e.g. Google, Meta, Stripe..."
                                    .value=${intake.company}
                                    @input=${e => this._saveIntakeField('company', e.target.value)}
                                />
                            </div>

                            <!-- Tech Stack & Skills -->
                            <div class="form-group">
                                <label class="form-label" style="white-space:normal;max-width:90px">Tech Stack & Skills</label>
                                <input
                                    type="text"
                                    class="control full-width"
                                    style="width:100%;flex:1"
                                    placeholder="e.g. React, Node.js, Python, AWS, PostgreSQL"
                                    .value=${intake.techStack}
                                    @input=${e => this._saveIntakeField('techStack', e.target.value)}
                                />
                            </div>

                            <!-- Job Description -->
                            <div class="form-group vertical">
                                <label class="form-label">Job Description</label>
                                <textarea
                                    class="control"
                                    style="min-height:80px"
                                    placeholder="Paste the job description or key requirements..."
                                    .value=${intake.jobDescription}
                                    @input=${e => this._saveIntakeField('jobDescription', e.target.value)}
                                ></textarea>
                            </div>

                            <!-- Resume / Experience Summary -->
                            <div class="form-group vertical">
                                <div style="display:flex;align-items:center;justify-content:space-between;gap:var(--space-sm);">
                                    <label class="form-label">Resume / Experience Summary</label>
                                    <button
                                        class="control"
                                        style="width:auto;padding:4px 10px;font-size:var(--font-size-xs);"
                                        ?disabled=${this._uploadingResume}
                                        @click=${this._handleUploadResume}
                                    >${this._uploadingResume ? 'Reading…' : 'Upload Résumé'}</button>
                                </div>
                                <textarea
                                    class="control"
                                    style="min-height:100px"
                                    placeholder="Paste your resume, or click Upload Résumé to load a PDF/DOCX/TXT file..."
                                    .value=${intake.resume}
                                    @input=${e => this._saveIntakeField('resume', e.target.value)}
                                ></textarea>
                                ${this._uploadStatus ? html`
                                    <div style="font-size:var(--font-size-xs);color:${this._uploadStatusIsError ? 'var(--danger, #EF4444)' : 'var(--success, #22C55E)'}">
                                        ${this._uploadStatus}
                                    </div>
                                ` : ''}
                            </div>

                            <!-- Key Achievements -->
                            <div class="form-group vertical">
                                <label class="form-label">Key Achievements</label>
                                <textarea
                                    class="control"
                                    style="min-height:70px"
                                    placeholder="List 3-5 specific achievements with metrics (e.g. reduced load time by 40%, led team of 8...)"
                                    .value=${intake.achievements}
                                    @input=${e => this._saveIntakeField('achievements', e.target.value)}
                                ></textarea>
                            </div>
                        </div>

                        <!-- Custom Instructions accordion -->
                        <div
                            class="accordion-header"
                            @click=${this._toggleAccordion}
                        >
                            <span class="accordion-header-label">
                                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
                                </svg>
                                Custom Instructions (Power Users)
                            </span>
                            <svg
                                class="accordion-chevron ${this._accordionOpen ? 'open' : ''}"
                                xmlns="http://www.w3.org/2000/svg" width="14" height="14"
                                viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                            >
                                <path d="m6 9 6 6 6-6"/>
                            </svg>
                        </div>
                        <div class="accordion-body ${this._accordionOpen ? 'open' : ''}">
                            <textarea
                                class="control"
                                style="min-height:80px"
                                placeholder="Raw instructions appended after the structured context above. For example: 'Always answer in Spanish', 'Prefer Python solutions', 'Use STAR format for all behavioral answers'..."
                                .value=${this._customInstructions}
                                @input=${e => this._saveCustomInstructions(e.target.value)}
                            ></textarea>
                            <div class="form-help">These raw instructions are appended after your structured context above.</div>
                        </div>
                    </section>
        `;
    }
}

customElements.define('ai-customize-view', AICustomizeView);
