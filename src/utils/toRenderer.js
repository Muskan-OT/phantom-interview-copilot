// Messages from the main process to the main window.
const { BrowserWindow } = require('electron');

// getAllWindows() lists the coding overlay first while it is open, so pick the main window by its page.
function sendToRenderer(channel, data) {
    const main = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.getURL().endsWith('/index.html'));
    if (main) main.webContents.send(channel, data);
}

// U3: the session's running cost estimate goes to the live bar after every billed call.
const showCost = total => sendToRenderer('session-cost', total);

module.exports = { sendToRenderer, showCost };
