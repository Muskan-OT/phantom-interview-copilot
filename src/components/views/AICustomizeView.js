import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';
import { unifiedPageStyles } from './sharedPageStyles.js';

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
                width: 100%;
                background: none;
                border: none;
                color: inherit;
                font: inherit;
                text-align: left;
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
                color: var(--success, #22c55e);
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
            this.requestUpdate();
        } catch (error) {
            console.error('Error loading AI customize storage:', error);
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
            this._uploadStatus = result.truncated ? `Loaded ${result.fileName} (trimmed to fit — it was long)` : `Loaded ${result.fileName}`;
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
                                <select class="control" aria-label="Profile" .value=${this.selectedProfile} @change=${this._handleProfileChange}>
                                    ${profiles.map(p => html`<option value=${p.value} ?selected=${this.selectedProfile === p.value}>${p.label}</option>`)}
                                </select>
                            </div>
                        </div>
                    </section>

                    <!-- Context intake form -->
                    <section class="surface">
                        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
                            <div class="surface-title">Your Background</div>
                            <span class="save-badge ${this._saveBadgeVisible ? 'visible' : ''}">
                                <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    width="12"
                                    height="12"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2.5"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                >
                                    <polyline points="20 6 9 17 4 12" />
                                </svg>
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
                                    style="flex:1 1 180px"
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
                                    style="flex:1 1 180px"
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
                                    style="flex:1 1 180px"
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
                                <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-sm);">
                                    <label class="form-label">Resume / Experience Summary</label>
                                    <button
                                        class="control"
                                        style="width:auto;padding:4px 10px;font-size:var(--font-size-xs);"
                                        ?disabled=${this._uploadingResume}
                                        @click=${this._handleUploadResume}
                                    >
                                        ${this._uploadingResume ? 'Reading…' : 'Upload Résumé'}
                                    </button>
                                </div>
                                <textarea
                                    class="control"
                                    style="min-height:100px"
                                    placeholder="Paste your resume, or click Upload Résumé to load a PDF/DOCX/TXT file..."
                                    .value=${intake.resume}
                                    @input=${e => this._saveIntakeField('resume', e.target.value)}
                                ></textarea>
                                ${
                                    this._uploadStatus
                                        ? html`
                                              <div
                                                  style="font-size:var(--font-size-xs);color:${this._uploadStatusIsError ? 'var(--danger, #EF4444)' : 'var(--success, #22C55E)'}"
                                              >
                                                  ${this._uploadStatus}
                                              </div>
                                          `
                                        : ''
                                }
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
                        <button class="accordion-header" aria-expanded=${this._accordionOpen ? 'true' : 'false'} @click=${this._toggleAccordion}>
                            <span class="accordion-header-label">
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
                                    <path d="M12 20h9M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                                </svg>
                                Custom Instructions (Power Users)
                            </span>
                            <svg
                                class="accordion-chevron ${this._accordionOpen ? 'open' : ''}"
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
                                <path d="m6 9 6 6 6-6" />
                            </svg>
                        </button>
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
                </div>
            </div>
        `;
    }
}

customElements.define('ai-customize-view', AICustomizeView);
