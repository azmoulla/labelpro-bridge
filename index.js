// 1. IMPORTS
const { app, Tray, Menu, nativeImage } = require('electron');
const express = require('express');
const cors = require('cors');
const path = require('path');
const ptp = require('pdf-to-printer'); 
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');
const Vault = require('./vault'); // Ensure vault.js is in the same folder
const { exec } = require('child_process');
const net = require('net');

// 2. Initialize Supabase
const supabaseUrl = 'https://zzkzdlxhgpjfebsydygv.supabase.co';
const supabaseAnonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inp6a3pkbHhoZ3BqZmVic3lkeWd2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjQ3MDEwODYsImV4cCI6MjA4MDI3NzA4Nn0.nyfdWkKOJIoTdzekYK5Jxvni6K4vPOONKSqnEB1uMy8';
const { BrowserWindow, ipcMain } = require('electron');
// 3. Initialize the server
const server = express();
// Every website open in the user's browser can reach localhost, so only LabelPro's own pages are let in.
const ALLOWED_ORIGIN = /^(https:\/\/(www\.)?barcodecanvas\.com|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
server.use((req, res, next) => {
    const { origin } = req.headers; // absent when it is not a web page asking
    if (!origin || ALLOWED_ORIGIN.test(origin)) return next();
    res.status(403).json({ error: 'This website may not use the LabelPro Bridge.' });
});
server.use(cors({ origin: ALLOWED_ORIGIN }));
server.use(express.json({ limit: '50mb' })); 

// 1. Force the app to be a "Single Instance"
const isPrimaryInstance = app.requestSingleInstanceLock();

if (!isPrimaryInstance) {
    app.quit(); 
} else {
    // 2. Register the protocol 'labelpro://'
    if (process.defaultApp) {
        if (process.argv.length >= 2) {
            app.setAsDefaultProtocolClient('labelpro', process.execPath, [path.resolve(process.argv[1])]);
        }
    } else {
        app.setAsDefaultProtocolClient('labelpro');
    }
    // --- 🛡️ VIRTUAL PRINTER HELPERS RESTORED ---


/**
 * Sends raw ZPL text to a network printer over TCP — the standard "raw"/
 * JetDirect printing protocol. Port 9100 is the de facto standard used by
 * nearly every network-capable thermal/label printer (Zebra included) for
 * exactly this: no driver, no spooler, just a socket that accepts a stream
 * of printer-language bytes and prints whatever comes in. The ZPL text
 * itself is generated browser-side by src/utils/zplGenerator.js (needs
 * Canvas for image dithering, not readily available in this Electron main
 * process) — this function's only job is transport, not generation.
 *
 * No response is expected from the printer; "success" here just means the
 * bytes were fully written and the socket closed without erroring. 5s
 * connect/idle timeout — a network printer that doesn't accept a
 * connection that fast is almost certainly unreachable or misconfigured,
 * not just "slow."
 */
function sendZPLOverSocket(ip, port, zplText) {
    return new Promise((resolve, reject) => {
        const socket = new net.Socket();
        let settled = false;

        const finish = (err) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            if (err) reject(err); else resolve();
        };

        socket.setTimeout(5000);
        socket.once('timeout', () => finish(new Error(`Connection to ${ip}:${port} timed out after 5s.`)));
        socket.once('error', (err) => finish(new Error(`Socket error connecting to ${ip}:${port}: ${err.message}`)));
        socket.once('close', () => finish());

        socket.connect(port, ip, () => {
            socket.write(zplText, 'utf8', (err) => {
                if (err) return finish(err);
                socket.end(); // half-close and wait for 'close'
            });
        });
    });
}

const validatePrinterName = async (name) => {
    if (!name || typeof name !== 'string') return null;
    try {
        const printers = await ptp.getPrinters();
        const hit = printers.find(p => p.name === name);
        return hit ? hit.name : null;
    } catch (e) {
        return null;
    }
};
    // 3. Handle when the browser calls labelpro://
    app.on('second-instance', (event, commandLine) => {
        console.log("Browser signaled the Bridge via Protocol.");
    });

    // --- 🔌 ENDPOINTS ---

    // 1. STATUS
    server.get('/status', async (req, res) => {
        console.log("🔍 [DEBUG] App is pinging /status");
        try {
            const printers = await ptp.getPrinters();
            const identity = Vault.loadIdentity(); 
            
            res.status(200).json({ 
                status: 'online', 
                version: app.getVersion(),
                // Tells the website that this version draws every row itself (linked QR codes, part-used sheets, blank barcodes,
                // rules), so it stops sending those jobs to the PDF route.
                rendersRows: true,
                printers: printers,
                pairedUser: identity ? identity.userId : 'NONE'
            });
        } catch (error) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });

    // 2. PAIR (SECURED WITH VH2 VAULT)
    server.post('/pair', (req, res) => {
        console.log("🤝 [DEBUG] Receiving Pairing Request...");
        const { userId, sessionToken } = req.body; 

        console.log("   -> Received UserID:", userId);
        console.log("   -> Token Length:", sessionToken ? sessionToken.length : 0);

        if (!userId || !sessionToken) {
            console.error("❌ [DEBUG] Pairing failed: Missing ID or Token");
            return res.status(400).json({ error: "Missing identity data." });
        }

        const success = Vault.saveIdentity(userId, sessionToken); 

        if (success) {
            console.log(`✅ [VAULT] Hardware encrypted and locked to ${userId}.`);
            res.status(200).json({ success: true, message: "Handshake Secured in Vault" });
        } else {
            console.error("❌ [VAULT] Hardware Encryption Failed.");
            res.status(500).json({ error: "Hardware Encryption Failed" });
        }
    });

    // 3. THE CLEANUP (Logout)
    server.post('/logout', (req, res) => {
        Vault.clearIdentity(); 
        console.log("[VAULT] Hardware unlinked (User Logged Out)");
        res.status(200).json({ success: true });
    });

    // 4. HARDWARE PROBE (Phase 2)
    server.post('/probe', async (req, res) => {
        console.log("🔍 [PROBE] Receiving Hardware DNA Request...");
        const { printer } = req.body;
        
        if (!printer) {
            console.error("❌ [PROBE] Failed: Missing printer name.");
            return res.status(400).json({ error: "Missing printer name." });
        }

        console.log(`   -> Probing: "${printer}"`);

        const virtualTerms = ['pdf', 'onenote', 'virtual', 'xps', 'fax'];
        const isVirtual = virtualTerms.some(term => printer.toLowerCase().includes(term));

        if (isVirtual) {
            console.log("⚠️ [PROBE] Virtual Device detected. Applying standard 300DPI/0-Margin DNA.");
            const fallbackDna = { dpiX: 300, dpiY: 300, offsetX: 0, offsetY: 0 };
            return res.status(200).json({ success: true, dna: fallbackDna });
        }

        const safePrinter = await validatePrinterName(printer);
        if (!safePrinter) {
            console.error("❌ [PROBE] Not a printer on this computer. Using fallback.");
            return res.status(200).json({ success: true, dna: { dpiX: 300, dpiY: 300, offsetX: 0, offsetY: 0 }, note: "unknown-printer" });
        }

        // The name goes in as an environment variable, never as part of the command.
        const psScript = `
            try {
                Add-Type -AssemblyName System.Drawing;
                $s = New-Object System.Drawing.Printing.PrinterSettings;
                $s.PrinterName = $env:LABELPRO_PRINTER;
                if ($s.IsValid) {
                    $p = $s.DefaultPageSettings;
                    $res = $s.PrinterResolution;
                    if (!$res) { $res = $p.PrinterResolution }
                    $data = @{
                        dpiX = [int]$res.X;
                        dpiY = [int]$res.Y;
                        offsetX = [float]$p.HardMarginX;
                        offsetY = [float]$p.HardMarginY;
                    };
                    $data | ConvertTo-Json -Compress;
                } else {
                    throw "Printer not valid in .NET context";
                }
            } catch {
                Write-Error $_.Exception.Message;
                exit 1;
            }
        `.replace(/\n/g, ' '); 

        exec(`powershell -NoProfile -Command "${psScript}"`, { env: { ...process.env, LABELPRO_PRINTER: safePrinter } }, (err, stdout, stderr) => {
            if (err || stderr) {
                console.error("❌ [PROBE] Hardware inspection failed. Using fallback.");
                const emergencyDna = { dpiX: 300, dpiY: 300, offsetX: 0, offsetY: 0 };
                return res.status(200).json({ success: true, dna: emergencyDna, note: "power-shell-fallback" });
            }

            try {
                if (!stdout || stdout.trim().length === 0) throw new Error("Empty output");
                const dna = JSON.parse(stdout);
                console.log(`✅ [PROBE] DNA Extracted: DPI(${dna.dpiX}x${dna.dpiY}) Offset(${dna.offsetX},${dna.offsetY})`);
                res.status(200).json({ success: true, dna });
            } catch (parseErr) {
                console.error("❌ [PROBE] Parse error:", parseErr.message);
                res.status(500).json({ error: "Failed to parse hardware DNA." });
            }
        });
    });

    // 5. PHASE 3: V2H ENGINE (Trace Mode - Preserves all Moat/Auth logic)
server.post('/print-v2h', async (req, res) => {
        console.log("\n--- 🚀 V2H ENGINE: NATIVE ELECTRON PRINT START ---");
        const { dna, userId, printer } = req.body;
        
        try {
            const identity = Vault.loadIdentity();
            if (!identity || identity.userId !== userId) {
                return res.status(403).json({ error: "Bridge/Account mismatch." });
            }

            const userSupabase = createClient(supabaseUrl, supabaseAnonKey, {
                global: { headers: { Authorization: `Bearer ${identity.token}` } },
                 realtime: { transport: WebSocket }
            });

            const { data: profile } = await userSupabase.from('profiles').select('subscription_status').eq('id', userId).maybeSingle();
            const { data: memberData } = await userSupabase.from('organization_members').select('organizations(subscription_status)').eq('user_id', userId).maybeSingle();
            
            const authorizedStatuses = ['active', 'trialing', 'past_due', 'gold', 'silver', 'diamond', 'ultimate'];
            const profileStatus = String(profile?.subscription_status || 'inactive').toLowerCase();
            const orgStatus = String(memberData?.organizations?.subscription_status || 'inactive').toLowerCase();
            const isAuthorized = authorizedStatuses.includes(profileStatus) || authorizedStatuses.includes(orgStatus);

            if (!isAuthorized) {
                return res.status(403).json({ error: "Account inactive." });
            }

            const safePrinter = await validatePrinterName(printer);
            if (!safePrinter) return res.status(400).json({ error: 'Printer not found.' });

            const { objects, hardwareDNA, dimensions, batchData, calibration, fontUrls } = dna;
            // Stack the user's saved calibration profile (mm) with the auto-probed hardware
            // margin (0.01mm units -> mm via *0.254), then convert the combined mm offset to px.
            // Mirrors the additive Layer 1 (calibration) + Layer 2 (hardwareDNA) logic already
            // used for the Mirror Brain fallback path in App.jsx — previously this Bridge path
            // only applied hardwareDNA and silently ignored the saved calibration profile.
            const offXmm = ((hardwareDNA?.offsetX || 0) * 0.254) + (calibration?.offsetXmm || 0);
            const offYmm = ((hardwareDNA?.offsetY || 0) * 0.254) + (calibration?.offsetYmm || 0);
            const offX = offXmm * 3.78;
            const offY = offYmm * 3.78;
            const labelScale = calibration?.scale ?? 100;

            // Resolve physical page size in mm → microns for webContents.print()
            const PAGE_SIZES_MM = { a4: [210, 297], letter: [215.9, 279.4], a5: [148, 210], a3: [297, 420], tabloid: [279.4, 431.8] };
            let pgW, pgH;
            if (Array.isArray(dimensions.pageFormat)) {
                [pgW, pgH] = dimensions.pageFormat;
            } else if (typeof dimensions.pageFormat === 'string' && PAGE_SIZES_MM[dimensions.pageFormat.toLowerCase()]) {
                [pgW, pgH] = PAGE_SIZES_MM[dimensions.pageFormat.toLowerCase()];
            } else {
                pgW = dimensions.pageWidth || 210;
                pgH = dimensions.pageHeight || 297;
            }

            const jobId = Date.now().toString() + Math.random().toString(36).substring(7);

            // rip-error listener MUST be registered before execute-rip is sent,
            // otherwise worker errors silently swallow and the request hangs forever.
            ipcMain.once('rip-error-' + jobId, (event, msg) => {
                ipcMain.removeAllListeners('rip-ready-' + jobId);
                ripWorker.webContents.send('clear-rip');
                console.error("❌ RIP WORKER ERROR:", msg);
                if (!res.headersSent) res.status(500).json({ error: "RIP Error: " + msg });
            });

            ipcMain.once('rip-ready-' + jobId, () => {
                ipcMain.removeAllListeners('rip-error-' + jobId);
                console.log(`📍 Milestone 6: Native Spooling to ${safePrinter}...`);
                ripWorker.webContents.print({
                    silent: true,
                    deviceName: safePrinter,
                    margins: { marginType: 'none' },
                    printBackground: true,
                    pageSize: {
                        width:  Math.floor(pgW * 1000),
                        height: Math.floor(pgH * 1000)
                    }
                }, (success, errorReason) => {
                    ripWorker.webContents.send('clear-rip');
                    if (success) {
                        console.log("✅ V2H COMPLETE: Native Spool Success.");
                        if (!res.headersSent) res.status(200).json({ success: true });
                    } else {
                        console.error("❌ PRINT FAIL:", errorReason);
                        if (!res.headersSent) res.status(500).json({ error: "Spooling failed: " + errorReason });
                    }
                });
            });

            ripWorker.webContents.send('execute-rip', { objects, dimensions, offX, offY, jobId, batchData, fontUrls, labelScale });

           
        } catch (err) {
            console.error("💥 V2H ENGINE CRITICAL ERROR:", err.message);
            res.status(500).json({ error: "Internal Engine Error: " + err.message });
        }
    });
    // 5b. DIRECT NETWORK PRINT (ZPL-over-socket, Phase 2 of the direct-network
    // printing plan). Bypasses the OS print driver entirely — sends raw ZPL
    // straight to the printer's IP over TCP. Only used when a printer_profiles
    // row has connection_type='zpl_socket' (see supabase/migrations/
    // 20260821000000_printer_profiles_connection_type.sql and
    // 20260822000000_printer_profiles_dpi.sql). Same auth/subscription check
    // as /print-v2h, duplicated rather than shared since that's the existing
    // pattern in this file (no shared auth middleware exists yet).
    server.post('/print-zpl-socket', async (req, res) => {
        console.log("\n--- 📡 DIRECT NETWORK PRINT: TCP Socket Start ---");
        const { zpl, printerIp, port, userId } = req.body;

        if (!zpl || typeof zpl !== 'string') {
            return res.status(400).json({ error: 'Missing or invalid ZPL text.' });
        }
        if (!printerIp || typeof printerIp !== 'string') {
            return res.status(400).json({ error: 'Missing printer IP address.' });
        }

        try {
            const identity = Vault.loadIdentity();
            if (!identity || identity.userId !== userId) {
                return res.status(403).json({ error: "Bridge/Account mismatch." });
            }

            const userSupabase = createClient(supabaseUrl, supabaseAnonKey, {
                global: { headers: { Authorization: `Bearer ${identity.token}` } },
                realtime: { transport: WebSocket }
            });

            const { data: profile } = await userSupabase.from('profiles').select('subscription_status').eq('id', userId).maybeSingle();
            const { data: memberData } = await userSupabase.from('organization_members').select('organizations(subscription_status)').eq('user_id', userId).maybeSingle();

            const authorizedStatuses = ['active', 'trialing', 'past_due', 'gold', 'silver', 'diamond', 'ultimate'];
            const profileStatus = String(profile?.subscription_status || 'inactive').toLowerCase();
            const orgStatus = String(memberData?.organizations?.subscription_status || 'inactive').toLowerCase();
            const isAuthorized = authorizedStatuses.includes(profileStatus) || authorizedStatuses.includes(orgStatus);

            if (!isAuthorized) {
                return res.status(403).json({ error: "Account inactive." });
            }

            await sendZPLOverSocket(printerIp, port || 9100, zpl);
            console.log(`✅ DIRECT NETWORK PRINT: Sent ${zpl.length} bytes to ${printerIp}:${port || 9100}`);
            res.status(200).json({ success: true });

        } catch (err) {
            console.error("💥 DIRECT NETWORK PRINT ERROR:", err.message);
            res.status(500).json({ error: "Socket print failed: " + err.message });
        }
    });

    // 6. LEGACY PRINT (PDF Fallback)
    server.post('/print', async (req, res) => {
        console.log("--- 🕵️ MOAT INSPECTION START ---");
        const { printer, fileData, userId } = req.body;
        
        const identity = Vault.loadIdentity(); 

        console.log("1. Request UserID:", userId);
        console.log("2. Saved Vault UserID:", identity?.userId);
        
        const tokenParts = identity?.token ? identity.token.split('.').length : 0;
        console.log("3. Token Integrity Check (Parts):", tokenParts);

        try {
            if (!identity || identity.userId !== userId) {
                console.error("❌ MOAT FAIL: ID Mismatch");
                return res.status(403).json({ error: "Bridge/Account mismatch." });
            }

            if (tokenParts !== 3) {
                console.error("❌ MOAT FAIL: Security Token invalid.");
                return res.status(403).json({ error: "Security Token invalid. Please re-log in." });
            }

            const userSupabase = createClient(supabaseUrl, supabaseAnonKey, {
                global: { headers: { Authorization: `Bearer ${identity.token}` } },
                realtime: { transport: WebSocket }
            });

            console.log("4. Fetching Profiles Table via User JWT...");
            const { data: profile, error: pError } = await userSupabase
                .from('profiles')
                .select('subscription_status')
                .eq('id', userId)
                .maybeSingle();

            if (pError) console.error("   DB Error (Profile):", pError.message);
            
            console.log("5. Fetching Org Members Table via User JWT...");
            const { data: memberData, error: mError } = await userSupabase
                .from('organization_members')
                .select('organizations(subscription_status)')
                .eq('user_id', userId)
                .maybeSingle();

            if (mError) console.error("   DB Error (Org):", mError.message);

            const authorizedStatuses = ['active', 'trialing', 'past_due', 'gold', 'silver', 'diamond', 'ultimate'];
            const profileStatus = String(profile?.subscription_status || 'inactive').toLowerCase();
            const orgStatus = String(memberData?.organizations?.subscription_status || 'inactive').toLowerCase();

            const isAuthorized = authorizedStatuses.includes(profileStatus) || authorizedStatuses.includes(orgStatus);
            const currentStatus = authorizedStatuses.includes(orgStatus) ? orgStatus : profileStatus;

            if (!isAuthorized) {
                console.error(`❌ DENIED: Account locked (Status: ${currentStatus})`);
                return res.status(403).json({ error: "Account inactive. Please renew to resume printing." });
            }

            console.log(`✅ MOAT PASSED: Account Active (${currentStatus}). Sending to printer...`);
            
            // Inside server.post('/print'), update the file writing section:
if (fileData && printer) {
    const tempFilePath = path.join(app.getPath('temp'), `labelpro_${Date.now()}.pdf`);
    
    // USE writeFileSync to block until done
    fs.writeFileSync(tempFilePath, fileData, 'base64');
    
    // ADD A 250ms "Safety Buffer" for Windows file locking
    setTimeout(async () => {
        try {
           await ptp.print(tempFilePath, { printer: printer.trim() });
            console.log(`✅ Legacy Spool Success.`);
            if (!res.headersSent) res.status(200).json({ success: true });
        } catch (printErr) {
            console.error("❌ Physical Printer Error:", printErr.message);
            if (!res.headersSent) res.status(500).json({ error: printErr.message });
        } finally {
            if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
        }
    }, 250);
}
            res.status(200).json({ success: true });

        } catch (err) {
            console.error("💥 CRITICAL ERROR:", err.message);
            res.status(500).json({ error: err.message });
        }
    });

    // ---------------------------------------------------------
    // 2. THE GHOST (Electron Tray Wrapper)
    // ---------------------------------------------------------
  
    //app.disableHardwareAcceleration();

    // Global reference for our RIP engine
let ripWorker = null;
let tray = null; // Keep tray globally to prevent garbage collection

app.whenReady().then(() => {
    // --- PART 1: CORE BRIDGE LOGIC (DO NOT REMOVE) ---
    app.setLoginItemSettings({
        openAtLogin: true,
        path: app.getPath('exe')
    });
    
    if (app.dock) app.dock.hide();

    // Start the local bridge listener
    server.listen(4000, () => {
        console.log('✅ Ghost Bridge active on port 4000');
    });

    // Setup the System Tray
    let iconPath = path.join(__dirname, 'icon.png');
    let icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) icon = nativeImage.createEmpty();

    tray = new Tray(icon);
    const contextMenu = Menu.buildFromTemplate([
        { label: 'LabelPro Print Bridge', enabled: false },
        { type: 'separator' },
        { label: '🟢 Status: Online', enabled: false },
        { label: '🔌 Port: 4000', enabled: false }, 
        { type: 'separator' },
        { 
            label: 'Quit Bridge', 
            click: () => { 
                app.quit(); 
                process.exit(0);
            } 
        }
    ]);

    tray.setToolTip('LabelPro Print Bridge');
    tray.setContextMenu(contextMenu);
    tray.setTitle(' LabelPro'); 
console.log("📍 Initializing V2H RIP Engine...");
    
ripWorker = new BrowserWindow({
    width: 1200, // Increased to ensure A4/Letter fits
    height: 1200,
    show: true,  // MUST be true so Chromium paints the vectors
    x: -5000,    // Move it far to the left of the monitor
    y: -5000,    // Move it far above the monitor
    focusable: false,
    webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        backgroundThrottling: false,
        // [PRINT PARITY] Barcode digits are drawn as generic "monospace" text. Electron's default monospace is
        // Courier New (thin, with serifs) while Chrome on Windows uses Consolas, so Direct Print digits came out
        // thinner than on the canvas and in the PDF route. Match Chrome. Windows only: Consolas is not on macOS.
        ...(process.platform === 'win32' ? { defaultFontFamily: { monospace: 'Consolas' } } : {})
    }
});

    // CRITICAL: Pipe hidden worker logs to your terminal
    ripWorker.webContents.on('console-message', (event, level, message) => {
        console.log(`[RIP WORKER] ${message}`);
    });

    // The page that draws the labels, with its libraries in vendor/.
    ripWorker.loadFile(path.join(__dirname, 'rip_worker.html'));
});

app.on('window-all-closed', (e) => e.preventDefault());

process.on('uncaughtException', (err) => {
    console.error('⚠️ PREVENTED CRASH: ', err.message);
});

process.on('unhandledRejection', (reason) => {
    console.error('⚠️ UNHANDLED REJECTION: ', reason);
});
}
