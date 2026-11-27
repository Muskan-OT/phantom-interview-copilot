// Click-through while the Team speaker panel is open: Cmd+4 turns click-through off so the panel
// can be used, and closing the panel puts back whatever the user had before. If the user toggles
// click-through themselves while the panel is open, their choice wins and nothing is restored.
// Plain Node, unit-tested.

class PanelClickThrough {
    constructor() {
        this.saved = null; // click-through state from before Cmd+4 opened the panel, or null
    }

    // Cmd+4 opened the panel. Returns the click-through state to apply (always off).
    onPanelOpen(currentlyIgnored) {
        if (this.saved === null) this.saved = !!currentlyIgnored;
        return false;
    }

    // The panel closed. Returns the click-through state to apply.
    onPanelClose(currentlyIgnored) {
        const restore = this.saved;
        this.saved = null;
        return restore === null ? !!currentlyIgnored : restore;
    }

    // The user pressed the click-through shortcut: respect that from now on.
    onUserToggle() {
        this.saved = null;
    }
}

module.exports = { PanelClickThrough };
