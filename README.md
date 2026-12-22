# ⚽ FC SBC Solver (Club-Only)

[![Version](https://img.shields.io/badge/Version-0.7.0-38bdf8?style=for-the-badge)](https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js)
[![Tampermonkey](https://img.shields.io/badge/Tampermonkey-Userscript-00485b?style=for-the-badge&logo=tampermonkey)](https://www.tampermonkey.net/)
[![Price](https://img.shields.io/badge/Cost-Free-10b981?style=for-the-badge)](https://github.com/nazrisyahmi97/fc-27-sbc-solver)

A **free, club-only SBC solver** userscript for the **EA FC Ultimate Team Web App**.  
It fills open SBC slots using players already in your club and SBC storage, judged directly by EA's own in-app requirement checker — **no external servers, no raw HTTP requests, and no auto-submit** (you always review before pressing Submit).

---

## ⚡ 1-Click Install

> **Prerequisite:** Make sure you have **Tampermonkey** installed first (see [Installation Steps](#-how-to-install-with-tampermonkey) below).

👉 **[Click here to Install / Update FC SBC Solver (v0.7.0)](https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js)**

*(Because `@updateURL` and `@downloadURL` are configured, Tampermonkey will automatically check this repository for future updates.)*

---

## 🛠️ How to Install with Tampermonkey

### Step 1: Install Tampermonkey
Add the **Tampermonkey** extension to your browser:
- [Google Chrome / Brave](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo)
- [Microsoft Edge](https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd)
- [Mozilla Firefox](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/)

### Step 2: Enable User Scripts (Chrome / Edge Users)
Modern Chrome and Edge require permission for extensions to run userscripts:
1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn **ON** **Developer mode** (top-right toggle) — or open Tampermonkey's **Details** and enable **Allow User Scripts**.

### Step 3: Install the Script
1. Click the **1-Click Install** link above:  
   `https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js`
2. Tampermonkey will open an installation tab automatically.
3. Click **Install** (or **Update** if upgrading from an older version).

### Step 4: Use it on the EA FC Web App
1. Open the **[EA FC Ultimate Team Web App](https://www.ea.com/ea-sports-fc/ultimate-team/web-app)**.
2. Navigate to **SBC** and open any standard challenge **or Points-Based (One-Click) SBC**.
3. The **FC SBC Solver** panel appears directly in the SBC sidebar above EA's buttons.
4. Choose your filters and click **`Auto Solve (Free)`**.
5. Review the placed squad (or click **Review Selection** on Points-Based SBCs), then click **Submit** yourself when ready.

---

## ✨ Features & Options

| Option / Control | What it does |
| :--- | :--- |
| **Storage first** | Prioritizes players from your **SBC Storage** before touching your main club |
| **Untradeables only** | Uses only untradeable cards (and SBC storage) |
| **Allow specials** | Lets the solver pick special cards (by default, only gold/silver/bronze base cards are used unless needed) |
| **Protect Icons/Heroes** | Keeps Icons and Heroes out of SBC solutions *(on by default)* |
| **Protect TOTW** | Protects Team of the Week cards unless the SBC explicitly requires a TOTW *(on by default)* |
| **Exclude 1st team** | Protects players currently in your active squad *(on by default)* |
| **Unassigned dupes** | Includes players sitting in your unassigned pile |
| **Transfer list dupes** | Includes players sitting on your transfer list |
| **Keep squad players, fill rest** | Keeps players you already placed manually and fills only the remaining empty slots |
| **Rating (`min` to `max`)** | Limits eligible player OVR ratings (default `45` to `99`) |
| **Lock Players** | Opens a searchable modal to permanently lock specific players so they are never used in any SBC |
| **Pace Guard** | Tracks solves (`hourly` / `24h`), warns at `25/hr` or `80/24h`, and alerts on EA rate-limit codes (`426`, `429`, `512`) |
| **Refresh** | Reloads your club, SBC storage, and active squad |
| **Diagnose** | Downloads `fc-sbc-diagnose.json` to help debug issues without opening browser DevTools |

---

## 🔄 Manual Update (If Needed)
If Tampermonkey hasn't checked for updates yet:
1. Click the **Tampermonkey** extension icon → **Dashboard**.
2. Click **FC SBC Solver (Club-Only)** → **Utilities** or click the **Last updated** column / **Check for userscript updates**.
3. Or simply click the **[1-Click Install link](https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js)** again and choose **Overwrite / Update**.

---

## 👤 Author & Disclaimer
- **Author:** `nazri.syahmi`
- **Disclaimer:** This is an independent community userscript and is not affiliated with or endorsed by EA Sports. Use responsibly and watch the built-in Pace Guard to avoid Web App softbans.
