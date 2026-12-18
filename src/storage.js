const fs = require('fs');
const path = require('path');
const os = require('os');

const CONFIG_VERSION = 1;

// Default values
const DEFAULT_CONFIG = {
    configVersion: CONFIG_VERSION,
    onboarded: false,
    layout: 'normal',
};

const DEFAULT_CREDENTIALS = {
    apiKey: '',
};

const DEFAULT_PREFERENCES = {
    customPrompt: '',
    providerMode: 'byok',
    selectedProfile: 'interview',
    selectedLanguage: 'en-US',
    selectedScreenshotInterval: '5',
    selectedImageQuality: 'medium',
    advancedMode: false,
    audioMode: 'speaker_only',
    fontSize: 20,
    backgroundTransparency: 0.55,
    ollamaHost: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.1',
    whisperModel: 'Xenova/whisper-small',
    contextIntake: {},
    answerLength: 'full',
    screenProvider: 'openai',
    screenDisplay: 'auto', // 'auto' is the display Phantom is on, otherwise a display id
    historyRetentionDays: 0, // U1: sessions older than this are deleted; 0 keeps them
    theme: 'dark',
};

const DEFAULT_KEYBINDS = null; // null means use system defaults

// Get the config directory path based on OS
function getConfigDir() {
    const platform = os.platform();
    let configDir;

    if (platform === 'win32') {
        configDir = path.join(os.homedir(), 'AppData', 'Roaming', 'phantom-config');
    } else if (platform === 'darwin') {
        configDir = path.join(os.homedir(), 'Library', 'Application Support', 'phantom-config');
    } else {
        configDir = path.join(os.homedir(), '.config', 'phantom-config');
    }

    return configDir;
}

// File paths
function getConfigPath() {
    return path.join(getConfigDir(), 'config.json');
}

function getCredentialsPath() {
    return path.join(getConfigDir(), 'credentials.json');
}

function getEncryptedCredentialsPath() {
    return path.join(getConfigDir(), 'credentials.enc');
}

function getPreferencesPath() {
    return path.join(getConfigDir(), 'preferences.json');
}

function getKeybindsPath() {
    return path.join(getConfigDir(), 'keybinds.json');
}

function getWindowBoundsPath() {
    return path.join(getConfigDir(), 'window-bounds.json');
}

function getHistoryDir() {
    return path.join(getConfigDir(), 'history');
}

// Helper to read JSON file safely
function readJsonFile(filePath, defaultValue) {
    try {
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.warn(`Error reading ${filePath}:`, error.message);
    }
    return defaultValue;
}

// Helper to write JSON file safely
function writeJsonFile(filePath, data) {
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (error) {
        console.error(`Error writing ${filePath}:`, error.message);
        return false;
    }
}

// Check if we need to reset (no configVersion or wrong version)
function needsReset() {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
        return true;
    }

    try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return !config.configVersion || config.configVersion !== CONFIG_VERSION;
    } catch {
        return true;
    }
}

// Wipe and reinitialize the config directory
function resetConfigDir() {
    const configDir = getConfigDir();

    console.log('Resetting config directory...');
    eraseGeneration++; // session writes still in flight must not land after this

    // Empty the directory if it exists, one entry at a time. A session file still open for writing (L13) is deleted,
    // but on Windows its folder stays until the file closes; that must not stop the other files from being erased.
    if (fs.existsSync(configDir)) {
        for (const name of fs.readdirSync(configDir)) {
            try {
                fs.rmSync(path.join(configDir, name), { recursive: true, force: true });
            } catch (error) {
                if (error.code !== 'ENOTEMPTY') throw error;
            }
        }
    }

    // Create fresh directory structure
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(getHistoryDir(), { recursive: true });

    // Initialize with defaults
    writeJsonFile(getConfigPath(), DEFAULT_CONFIG);
    writeJsonFile(getPreferencesPath(), DEFAULT_PREFERENCES);

    console.log('Config directory initialized with defaults');
}

// Initialize storage - call this on app startup
function initializeStorage() {
    if (needsReset()) {
        resetConfigDir();
    } else {
        // Ensure history directory exists
        const historyDir = getHistoryDir();
        if (!fs.existsSync(historyDir)) {
            fs.mkdirSync(historyDir, { recursive: true });
        }
    }
    const encryption = keyEncryption();
    if (encryption) migratePlaintextCredentials(encryption);
    pruneOldSessions();
}

// ============ CONFIG ============

function getConfig() {
    return readJsonFile(getConfigPath(), DEFAULT_CONFIG);
}

// S2: the page may write only known settings, each with the type of its default. configVersion is
// not writable: changing it makes the next start wipe the config folder.
function checkSetting(defaults, key, value) {
    const expected = defaults[key];
    const known = Object.hasOwn(defaults, key) && key !== 'configVersion';
    const isObject = v => Object.prototype.toString.call(v) === '[object Object]';
    const typeOk = isObject(expected) ? isObject(value) : typeof value === typeof expected;
    if (!known || !typeOk) throw new Error(`Invalid setting: ${String(key)}`);
}

function checkSettings(defaults, values) {
    if (Object.prototype.toString.call(values) !== '[object Object]') throw new Error('Settings must be an object');
    for (const [key, value] of Object.entries(values)) checkSetting(defaults, key, value);
}

function setConfig(config) {
    checkSettings(DEFAULT_CONFIG, config);
    const current = getConfig();
    const updated = { ...current, ...config, configVersion: CONFIG_VERSION };
    return writeJsonFile(getConfigPath(), updated);
}

function updateConfig(key, value) {
    checkSetting(DEFAULT_CONFIG, key, value);
    const config = getConfig();
    config[key] = value;
    return writeJsonFile(getConfigPath(), config);
}

// ============ CREDENTIALS ============

// S3: API keys are stored encrypted with safeStorage (DPAPI on Windows, Keychain on macOS, the secret
// service on Linux) in credentials.enc. Where that is unavailable, as in plain Node tests or on Linux
// without a keyring, they stay in plaintext credentials.json.
function keyEncryption() {
    const { safeStorage } = require('electron');
    return safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
}

function readEncryptedCredentials(encryption) {
    const encPath = getEncryptedCredentialsPath();
    if (!fs.existsSync(encPath)) return null;
    return JSON.parse(encryption.decryptString(fs.readFileSync(encPath)));
}

function writeEncryptedCredentials(encryption, credentials) {
    fs.mkdirSync(getConfigDir(), { recursive: true });
    fs.writeFileSync(getEncryptedCredentialsPath(), encryption.encryptString(JSON.stringify(credentials)));
}

// Moves keys from a plaintext credentials.json into credentials.enc. The plaintext file is deleted only
// once the encrypted copy reads back the same; on any failure it is left in place for the next start.
function migratePlaintextCredentials(encryption) {
    const plainPath = getCredentialsPath();
    if (!fs.existsSync(plainPath)) return;
    try {
        const plain = JSON.parse(fs.readFileSync(plainPath, 'utf8'));
        const merged = { ...DEFAULT_CREDENTIALS, ...readEncryptedCredentials(encryption) };
        // Keep keys already encrypted unless the plaintext file has a non-empty value for them.
        for (const [key, value] of Object.entries(plain)) if (value) merged[key] = value;
        writeEncryptedCredentials(encryption, merged);
        if (JSON.stringify(readEncryptedCredentials(encryption)) !== JSON.stringify(merged)) throw new Error('encrypted copy did not read back');
        fs.rmSync(plainPath);
        console.log('API keys moved to encrypted storage');
    } catch (error) {
        console.warn('Could not move API keys to encrypted storage:', error.message);
    }
}

function getCredentials() {
    const encryption = keyEncryption();
    if (!encryption) return readJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
    migratePlaintextCredentials(encryption);
    try {
        return { ...DEFAULT_CREDENTIALS, ...readEncryptedCredentials(encryption) };
    } catch (error) {
        console.warn('Could not read the encrypted API keys:', error.message);
        return { ...DEFAULT_CREDENTIALS };
    }
}

function setCredentials(credentials) {
    const updated = { ...getCredentials(), ...credentials };
    const encryption = keyEncryption();
    if (!encryption) return writeJsonFile(getCredentialsPath(), updated);
    try {
        writeEncryptedCredentials(encryption, updated);
        return true;
    } catch (error) {
        console.error('Error saving API keys:', error.message);
        return false;
    }
}

function getApiKey() {
    return getCredentials().apiKey || '';
}

function setApiKey(apiKey) {
    return setCredentials({ apiKey });
}

function getClaudeApiKey() {
    return getCredentials().claudeApiKey || '';
}

function setClaudeApiKey(claudeApiKey) {
    return setCredentials({ claudeApiKey });
}

// ============ PREFERENCES ============

function getPreferences() {
    const saved = readJsonFile(getPreferencesPath(), {});
    return { ...DEFAULT_PREFERENCES, ...saved };
}

function setPreferences(preferences) {
    checkSettings(DEFAULT_PREFERENCES, preferences);
    const current = getPreferences();
    const updated = { ...current, ...preferences };
    return writeJsonFile(getPreferencesPath(), updated);
}

function updatePreference(key, value) {
    checkSetting(DEFAULT_PREFERENCES, key, value);
    const preferences = getPreferences();
    preferences[key] = value;
    return writeJsonFile(getPreferencesPath(), preferences);
}

// ============ KEYBINDS ============

function getKeybinds() {
    return readJsonFile(getKeybindsPath(), DEFAULT_KEYBINDS);
}

function setKeybinds(keybinds) {
    return writeJsonFile(getKeybindsPath(), keybinds);
}

// ============ HISTORY ============

// S2: ids come from Date.now() in main. Anything else (such as "../../x") must never reach a file path.
function getSessionPath(sessionId) {
    if (typeof sessionId !== 'string' || !/^\d{13}$/.test(sessionId)) throw new Error('Invalid session id');
    return path.join(getHistoryDir(), `${sessionId}.json`);
}

// L13: session writes run off the main thread. Writes to one session run in order, so each merges with the one before.
const pendingWrites = new Map();
let eraseGeneration = 0;

async function readJsonFileAsync(filePath, defaultValue) {
    try {
        return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`Error reading ${filePath}:`, error.message);
        return defaultValue;
    }
}

function saveSession(sessionId, data) {
    const sessionPath = getSessionPath(sessionId);
    const generation = eraseGeneration;
    const write = (pendingWrites.get(sessionPath) || Promise.resolve()).then(() => writeSession(sessionId, sessionPath, data, generation));
    pendingWrites.set(sessionPath, write);
    write.then(() => pendingWrites.get(sessionPath) === write && pendingWrites.delete(sessionPath));
    return write;
}

async function writeSession(sessionId, sessionPath, data, generation) {
    // Load existing session to preserve metadata
    const existingSession = await readJsonFileAsync(sessionPath, null);

    const sessionData = {
        sessionId,
        createdAt: existingSession?.createdAt || parseInt(sessionId),
        lastUpdated: Date.now(),
        // Profile context - set once when session starts
        profile: data.profile || existingSession?.profile || null,
        customPrompt: data.customPrompt || existingSession?.customPrompt || null,
        // Conversation data
        conversationHistory: data.conversationHistory || existingSession?.conversationHistory || [],
        screenAnalysisHistory: data.screenAnalysisHistory || existingSession?.screenAnalysisHistory || [],
        // Post-session debrief; later partial saves must not drop it
        debrief: data.debrief || existingSession?.debrief || null,
    };
    // Written to a temp file, then renamed: a reader never sees half a file, and a crash never leaves one.
    const tempPath = `${sessionPath}.tmp`;
    try {
        await fs.promises.mkdir(path.dirname(sessionPath), { recursive: true });
        await fs.promises.writeFile(tempPath, JSON.stringify(sessionData, null, 2), 'utf8');
        // Synchronous from the check on, so an erase cannot run between the check and the rename.
        if (generation !== eraseGeneration) {
            fs.rmSync(tempPath, { force: true });
            return false;
        }
        fs.renameSync(tempPath, sessionPath);
        return true;
    } catch (error) {
        console.error(`Error writing ${sessionPath}:`, error.message);
        return false;
    }
}

function getSession(sessionId) {
    return readJsonFile(getSessionPath(sessionId), null);
}

// U1: deletes sessions started more than historyRetentionDays ago (the session id is its start time).
function pruneOldSessions(now = Date.now()) {
    const days = getPreferences().historyRetentionDays;
    const historyDir = getHistoryDir();
    if (!(days > 0) || !fs.existsSync(historyDir)) return 0;
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    let deleted = 0;
    for (const file of fs.readdirSync(historyDir)) {
        if (/^\d{13}\.json$/.test(file) && parseInt(file, 10) < cutoff) {
            fs.rmSync(path.join(historyDir, file), { force: true });
            deleted++;
        }
    }
    return deleted;
}

function getAllSessions() {
    pruneOldSessions();
    const historyDir = getHistoryDir();

    try {
        if (!fs.existsSync(historyDir)) {
            return [];
        }

        const files = fs
            .readdirSync(historyDir)
            .filter(f => /^\d{13}\.json$/.test(f)) // only ids getSessionPath accepts, so each listed session can be opened
            .sort((a, b) => {
                // Sort by timestamp descending (newest first)
                const tsA = parseInt(a.replace('.json', ''));
                const tsB = parseInt(b.replace('.json', ''));
                return tsB - tsA;
            });

        return files
            .map(file => {
                const sessionId = file.replace('.json', '');
                const data = readJsonFile(path.join(historyDir, file), null);
                if (data) {
                    return {
                        sessionId,
                        createdAt: data.createdAt,
                        lastUpdated: data.lastUpdated,
                        messageCount: data.conversationHistory?.length || 0,
                        screenAnalysisCount: data.screenAnalysisHistory?.length || 0,
                        profile: data.profile || null,
                        customPrompt: data.customPrompt || null,
                    };
                }
                return null;
            })
            .filter(Boolean);
    } catch (error) {
        console.error('Error reading sessions:', error.message);
        return [];
    }
}

function deleteSession(sessionId) {
    const sessionPath = getSessionPath(sessionId); // throws at once on a bad id (S2)
    // Waits for a write still running, which would bring the file back.
    return Promise.resolve(pendingWrites.get(sessionPath)).then(() => {
        try {
            if (fs.existsSync(sessionPath)) {
                fs.unlinkSync(sessionPath);
                return true;
            }
        } catch (error) {
            console.error('Error deleting session:', error.message);
        }
        return false;
    });
}

async function deleteAllSessions() {
    const historyDir = getHistoryDir();
    await Promise.all(pendingWrites.values());
    try {
        if (fs.existsSync(historyDir)) {
            const files = fs.readdirSync(historyDir).filter(f => f.endsWith('.json'));
            files.forEach(file => {
                fs.unlinkSync(path.join(historyDir, file));
            });
        }
        return true;
    } catch (error) {
        console.error('Error deleting all sessions:', error.message);
        return false;
    }
}

// ============ WINDOW BOUNDS ============

function getWindowBounds() {
    return readJsonFile(getWindowBoundsPath(), null);
}

function saveWindowBounds(bounds) {
    return writeJsonFile(getWindowBoundsPath(), bounds);
}

// ============ CLEAR ALL DATA ============

function clearAllData() {
    resetConfigDir();
    return true;
}

module.exports = {
    // Initialization
    initializeStorage,
    getConfigDir,

    // Config
    getConfig,
    setConfig,
    updateConfig,

    // Credentials
    getCredentials,
    setCredentials,
    getApiKey,
    setApiKey,
    getClaudeApiKey,
    setClaudeApiKey,

    // Preferences
    getPreferences,
    setPreferences,
    updatePreference,

    // Keybinds
    getKeybinds,
    setKeybinds,

    // History
    saveSession,
    getSession,
    getAllSessions,
    deleteSession,
    deleteAllSessions,
    pruneOldSessions,

    // Window bounds
    getWindowBounds,
    saveWindowBounds,

    // Clear all
    clearAllData,
};
