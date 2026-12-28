// Prints every job in a folder twice, with the Bridge's page (rip_worker.html) and with the website's (mirror_brain.html),
// and saves both as PDF to compare. Nothing goes to a printer.
//   npx electron test/parity.js test ../label-maker-pro/public/mirror_brain.html dist/parity
// A job is the "dna" the website sends to /print-v2h; "vendor:" in it stands for the vendor folder.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const [jobsDir, mirrorPage, outDir] = process.argv.slice(-3).map(p => path.resolve(p));
const root = path.join(__dirname, '..');
const vendor = (f) => pathToFileURL(path.join(root, 'vendor', f)).href;

// The website's page with its library links pointed at vendor/, so this runs without internet.
const localMirror = () => {
    const html = fs.readFileSync(mirrorPage, 'utf8').replace(/src="https:[^"]*\/([^"/]+)"/g, (m, f) => `src="${vendor(f === 'qrcode.min.js' ? 'qrcode.js' : f)}"`);
    const file = path.join(outDir, 'mirror_brain.html');
    fs.writeFileSync(file, html);
    return file;
};

const openPage = async (file, webPreferences) => {
    const win = new BrowserWindow({ width: 1200, height: 1200, show: true, webPreferences: { backgroundThrottling: false, ...webPreferences } });
    win.webContents.on('console-message', (e, level, message) => { if (level > 1 && !/Security Warning/.test(message)) console.log(`   [${path.basename(file)}] ${message}`); });
    await win.loadFile(file);
    return win.webContents;
};
const PAGES_MM = { a4: [210, 297], letter: [215.9, 279.4], a5: [148, 210], a3: [297, 420], tabloid: [279.4, 431.8] };
const pageOf = (d) => Array.isArray(d.pageFormat) ? d.pageFormat : PAGES_MM[String(d.pageFormat || '').toLowerCase()] || [d.pageWidth || 210, d.pageHeight || 297];
const save = async (contents, dna, name) => {
    const [w, h] = pageOf(dna.dimensions);
    fs.writeFileSync(path.join(outDir, name), await contents.printToPDF({ printBackground: true, margins: { marginType: 'none' }, pageSize: { width: w / 25.4, height: h / 25.4 } }));
};

app.whenReady().then(async () => {
    fs.mkdirSync(outDir, { recursive: true });
    const bridge = await openPage(path.join(root, 'rip_worker.html'), { nodeIntegration: true, contextIsolation: false });
    const site = await openPage(localMirror(), {});

    for (const file of fs.readdirSync(jobsDir).filter(f => f.endsWith('.json')).sort()) {
        const name = path.basename(file, '.json');
        const dna = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8').replace(/vendor:/g, vendor('') + '/'));
        const payload = { ...dna, offX: 0, offY: 0, jobId: name, labelScale: 100 };

        const result = await new Promise(resolve => {
            ipcMain.once('rip-ready-' + name, () => resolve('ok'));
            ipcMain.once('rip-error-' + name, (e, msg) => resolve('ERROR ' + msg));
            bridge.send('execute-rip', payload);
        });
        await save(bridge, dna, name + '-bridge.pdf');
        const other = await site.executeJavaScript(`new Promise(resolve => {
            window.addEventListener('message', function f(e) { if (/^rip-(ready|error)$/.test(e.data.type)) { window.removeEventListener('message', f); resolve(e.data.error ? 'ERROR ' + e.data.error : 'ok'); } });
            window.postMessage({ type: 'execute-rip', payload: ${JSON.stringify(payload)} }, '*');
        })`);
        await save(site, dna, name + '-site.pdf');
        console.log(`${name}: bridge ${result}, site ${other}`);
    }
    app.quit();
});
