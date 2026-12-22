// ==UserScript==
// @name         FC SBC Solver (Club-Only)
// @namespace    fc-companion
// @version      0.7.0
// @author       nazri.syahmi
// @description  One-click, club-only SBC solver for the EA FC Web App. Uses EA's own SBC services (no raw HTTP).
// @match        https://www.ea.com/ea-sports-fc/ultimate-team/web-app*
// @match        https://www.ea.com/*/ea-sports-fc/ultimate-team/web-app*
// @updateURL    https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js
// @downloadURL  https://raw.githubusercontent.com/nazrisyahmi97/fc-27-sbc-solver/main/fc-sbc-solver.user.js
// @grant        none
// @run-at       document-end
// ==/UserScript==

/*
 * How it works
 * ------------
 * 1. Finds the SBC challenge that is open right now (EA view controller -> _challenge).
 * 2. Loads your club players (services.Club.search) + SBC storage.
 * 3. Searches for the cheapest squad, using EA's OWN requirement checker
 *    (challenge.meetsRequirements / getNumberOfRequirementsMet) to judge every candidate.
 * 4. Places the players with squad._addItemToSlot and saves via services.SBC.saveChallenge,
 *    exactly the way the Web App does it itself. You review and press Submit.
 */
(function () {
    'use strict';

    const W = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window);
    const VERSION = '0.7.0';
    const TAG = `[FC SBC Solver v${VERSION}]`;
    const LS_SETTINGS = 'fcSbcSolver.settings';
    const LS_LOCKED = 'fcSbcSolver.locked';
    const LS_LOCKED_META = 'fcSbcSolver.lockedMeta';
    const LS_HISTORY = 'fcSbcSolver.history';
    const LS_SNOOZE_UNTIL = 'fcSbcSolver.snoozeUntil';
    const SOFTBAN_CODES = new Set([426, 429, 512]);
    const WARN_HOURLY = 25;
    const WARN_DAILY = 80;

    const DEFAULTS = {
        storageFirst: true,
        untradeableOnly: false,
        allowSpecials: false,
        protectIconsHeroes: true,
        protectTotw: true,
        excludeActiveSquad: true,
        useUnassigned: false,
        useTransfer: false,
        keepSquad: false,
        minRating: 45,
        maxRating: 99,
    };

    // ---------------------------------------------------------------------
    // Small helpers
    // ---------------------------------------------------------------------
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function getSettings() {
        try {
            return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}') };
        } catch (e) {
            return { ...DEFAULTS };
        }
    }

    function saveSettings(s) {
        localStorage.setItem(LS_SETTINGS, JSON.stringify(s));
    }

    function getLocked() {
        try {
            return new Set(JSON.parse(localStorage.getItem(LS_LOCKED) || '[]').map(String));
        } catch (e) {
            return new Set();
        }
    }

    function getLockedMeta() {
        try {
            return JSON.parse(localStorage.getItem(LS_LOCKED_META) || '{}');
        } catch (e) {
            return {};
        }
    }

    function saveLocked(set, meta) {
        localStorage.setItem(LS_LOCKED, JSON.stringify([...set]));
        if (meta) localStorage.setItem(LS_LOCKED_META, JSON.stringify(meta));
        const btn = document.getElementById('fcs-lock-btn');
        if (btn) btn.textContent = `Lock Players (${set.size})`;
    }

    function callSafe(obj, fn, ...args) {
        try {
            return obj && typeof obj[fn] === 'function' ? obj[fn](...args) : undefined;
        } catch (e) {
            return undefined;
        }
    }

    function setStatus(msg, isError) {
        const el = document.getElementById('fcs-status');
        if (el) {
            el.textContent = msg;
            el.style.color = isError ? '#f87171' : '#94a3b8';
        }
        console.log(TAG, msg);
    }

    // Wrap EA's observable (obs.observe(ctx, cb)) into a Promise.
    function fromObservable(obs, timeoutMs = 15000) {
        return new Promise(resolve => {
            if (!obs || typeof obs.observe !== 'function') return resolve(null);
            const ctx = {};
            let done = false;
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                try { obs.unobserve(ctx); } catch (e) { /* ignore */ }
                resolve(null);
            }, timeoutMs);
            obs.observe(ctx, function (o, res) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                try { o.unobserve(ctx); } catch (e) { /* ignore */ }
                resolve(res || null);
            });
        });
    }

    // ---------------------------------------------------------------------
    // EA Web App access
    // ---------------------------------------------------------------------
    function looksLikeAppMain(o) {
        return !!o && typeof o === 'object' &&
            typeof o.getRootViewController === 'function' &&
            typeof o.getConfigRepository === 'function';
    }

    let appMainCache = null;
    function getAppMain() {
        if (appMainCache) return appMainCache;
        try {
            if (typeof W.getAppMain === 'function') {
                const m = W.getAppMain();
                if (looksLikeAppMain(m)) return (appMainCache = m);
            }
        } catch (e) { /* ignore */ }
        for (const key of Object.getOwnPropertyNames(W)) {
            let d;
            try { d = Object.getOwnPropertyDescriptor(W, key); } catch (e) { continue; }
            if (d && 'value' in d && looksLikeAppMain(d.value)) return (appMainCache = d.value);
        }
        return null;
    }

    function eaServices() {
        if (W && W.services) return W.services;
        if (window && window.services) return window.services;
        try { if (typeof services !== 'undefined' && services) return services; } catch (e) { /* ignore */ }
        return null;
    }

    function eaRepositories() {
        if (W && W.repositories) return W.repositories;
        if (window && window.repositories) return window.repositories;
        try { if (typeof repositories !== 'undefined' && repositories) return repositories; } catch (e) { /* ignore */ }
        return null;
    }

    // Walk the view-controller tree from the root (breadth first).
    function controllerTree() {
        const out = [];
        const app = getAppMain();
        if (!app) return out;
        let root;
        try { root = app.getRootViewController(); } catch (e) { return out; }
        const seen = new Set();
        const queue = [root];
        while (queue.length && out.length < 80) {
            const c = queue.shift();
            if (!c || typeof c !== 'object' || seen.has(c)) continue;
            seen.add(c);
            out.push(c);
            const kids = [];
            try { if (c.currentController) kids.push(c.currentController); } catch (e) { /* ignore */ }
            try { if (Array.isArray(c.childViewControllers)) kids.push(...c.childViewControllers); } catch (e) { /* ignore */ }
            for (const k of ['leftController', 'rightController', 'primaryController', '_overviewController']) {
                try { if (c[k]) kids.push(c[k]); } catch (e) { /* ignore */ }
            }
            const cur = callSafe(c, 'getCurrentController');
            if (cur) kids.push(cur);
            const pres = callSafe(c, 'getPresentedViewController');
            if (pres) kids.push(pres);
            queue.push(...kids);
        }
        return out;
    }

    function isChallenge(o) {
        return !!o && typeof o === 'object' && 'squad' in o && Array.isArray(o.eligibilityRequirements);
    }

    function findActiveChallenge() {
        const tree = controllerTree();
        for (let i = tree.length - 1; i >= 0; i--) {
            const c = tree[i];
            try { if (isChallenge(c._challenge)) return { challenge: c._challenge, controller: c }; } catch (e) { /* ignore */ }
        }
        for (let i = tree.length - 1; i >= 0; i--) {
            const c = tree[i];
            for (const k of Object.keys(c)) {
                let v;
                try { v = c[k]; } catch (e) { continue; }
                if (isChallenge(v)) return { challenge: v, controller: c };
            }
        }
        return null;
    }

    function findActiveOneClick() {
        const tree = controllerTree();
        for (let i = tree.length - 1; i >= 0; i--) {
            const c = tree[i];
            if (c && c.constructor?.name === 'UTOneClickSBCWorkAreaViewController' && c.viewModel) {
                return { controller: c, viewModel: c.viewModel };
            }
        }
        return null;
    }

    async function ensureChallengeLoaded(challenge) {
        if (challenge.squad) return true;
        const S = eaServices();
        if (!S || !S.SBC || typeof S.SBC.loadChallenge !== 'function') return false;
        const res = await fromObservable(S.SBC.loadChallenge(challenge));
        try { if (res && res.success && res.data) Object.assign(challenge, res.data); } catch (e) { /* ignore */ }
        return !!challenge.squad;
    }

    // ---------------------------------------------------------------------
    // Club + storage loading & live submit sync
    // ---------------------------------------------------------------------
    const clubCache = { at: 0, players: [] };
    const recentlySubmitted = new Map(); // id -> timestamp (prevents stale reuse right after Submit)

    function markSubmittedIds(ids) {
        const now = Date.now();
        for (const id of ids) recentlySubmitted.set(String(id), now);
        if (clubCache.players.length) {
            const drop = new Set(ids.map(String));
            clubCache.players = clubCache.players.filter(p => !drop.has(p.id));
        }
        clubCache.at = 0;
    }

    function isRecentlySubmitted(id) {
        const ts = recentlySubmitted.get(String(id));
        if (!ts) return false;
        // Submitted card instance IDs are permanently consumed; retain for 2h (cleared on manual Refresh)
        if (Date.now() - ts > 2 * 60 * 60 * 1000) {
            recentlySubmitted.delete(String(id));
            return false;
        }
        return true;
    }

    function installSubmitHook() {
        const S = eaServices();
        if (!S || !S.SBC) return;
        if (typeof S.SBC.submitChallenge === 'function' && !S.SBC.__fcsSubmitHooked) {
            S.SBC.__fcsSubmitHooked = true;
            const origSubmit = S.SBC.submitChallenge;
            S.SBC.submitChallenge = function (challenge, ...rest) {
                const ids = [];
                try {
                    const slots = callSafe(challenge?.squad, 'getSlots') || [];
                    for (const sl of slots) {
                        const it = sl?.item || callSafe(sl, 'getItem');
                        if (it && it.id != null) ids.push(String(it.id));
                    }
                } catch (e) { /* ignore */ }
                const obs = origSubmit.apply(this, [challenge, ...rest]);
                if (obs && typeof obs.observe === 'function' && ids.length) {
                    const ctx = {};
                    obs.observe(ctx, function (o, res) {
                        try { o.unobserve(ctx); } catch (e) { /* ignore */ }
                        if (res && res.success) markSubmittedIds(ids);
                    });
                }
                return obs;
            };
        }
        if (typeof S.SBC.submitOneClickChallenge === 'function' && !S.SBC.__fcsOneClickHooked) {
            S.SBC.__fcsOneClickHooked = true;
            const origOneClick = S.SBC.submitOneClickChallenge;
            S.SBC.submitOneClickChallenge = function (...args) {
                const oc = findActiveOneClick();
                const fallbackIds = oc?.viewModel?._selectedItemIds ? Array.from(oc.viewModel._selectedItemIds).map(String) : [];
                const obs = origOneClick.apply(this, args);
                if (obs && typeof obs.observe === 'function') {
                    const ctx = {};
                    obs.observe(ctx, function (o, res) {
                        try { o.unobserve(ctx); } catch (e) { /* ignore */ }
                        if (res && res.success) {
                            const ids = Array.isArray(res.data?.itemIds) ? res.data.itemIds.map(String) : fallbackIds;
                            if (ids.length) markSubmittedIds(ids);
                            if (oc?.viewModel) {
                                const vm = oc.viewModel;
                                for (const id of ids) {
                                    const numId = Number(id);
                                    vm._itemEntityMap?.delete(id); vm._itemEntityMap?.delete(numId);
                                    vm._itemScoreMap?.delete(id); vm._itemScoreMap?.delete(numId);
                                    vm._itemTabMap?.delete(id); vm._itemTabMap?.delete(numId);
                                }
                            }
                            recordSolve();
                        }
                    });
                }
                return obs;
            };
        }
    }

    function newPlayerCriteria(count, offset) {
        const DTO = W.UTSearchCriteriaDTO || window.UTSearchCriteriaDTO;
        const ST = W.SearchType || window.SearchType;
        const c = new DTO();
        c.type = (ST && ST.PLAYER != null) ? ST.PLAYER : 'player';
        c.count = count;
        c.offset = offset;
        return c;
    }

    function getPlayerAssetKey(it) {
        const base = callSafe(it, 'getAssetId') ?? it.assetId ?? it._staticData?.id;
        if (base != null && Number(base) > 0) return `a:${Number(base)}`;
        const def = it.definitionId ?? it.resourceId;
        if (def != null && Number(def) > 0) return `a:${Number(def) & 0x00FFFFFF}`;
        return `i:${it.id}`;
    }

    function normalizeItem(it, inStorage, source) {
        if (!it || it.id == null) return null;
        const isPlayer = callSafe(it, 'isPlayer');
        if (isPlayer === false) return null;
        const rating = Number(it.rating) || 0;
        if (!rating) return null;

        const rare = Number(it.rareflag != null ? it.rareflag : (it.rarityId || 0));
        const special = callSafe(it, 'isSpecial');
        const loanFn = callSafe(it, 'isLimitedUse');
        const evo = callSafe(it, 'isEnrolledInAcademy') === true ||
            callSafe(it, 'isActiveInAcademy') === true ||
            callSafe(it, 'isActiveInTimedEvolution') === true ||
            callSafe(it, 'isAcademyGraduate') === true;

        const positions = [];
        if (it.preferredPosition != null) positions.push(it.preferredPosition);
        if (Array.isArray(it.possiblePositions)) positions.push(...it.possiblePositions);

        const sd = it._staticData || {};
        const name = sd.name || [sd.firstName, sd.lastName].filter(Boolean).join(' ') || it.name || `Player ${it.id}`;

        return {
            id: String(it.id),
            assetKey: getPlayerAssetKey(it),
            name: String(name),
            item: it,
            rating,
            rare,
            isSpecial: special != null ? !!special : rare > 1,
            isIcon: callSafe(it, 'isLegend') === true || Number(it.leagueId) === 2118,
            isHero: callSafe(it, 'isLeagueHeroItem') === true,
            isTotw: rare === 3,
            untradeable: it.untradeable === true || inStorage,
            inStorage,
            source: source || (inStorage ? 'storage' : 'club'),
            isLoan: loanFn === true || (Number(it.loans) > 0),
            isEvo: evo,
            isConcept: it.concept === true || it.dream === true,
            leagueId: it.leagueId,
            teamId: it.teamId,
            nationId: it.nationId,
            positions: positions.map(String),
        };
    }

    function collectPileItems(pileObj) {
        if (!pileObj) return [];
        const col = (pileObj.items && pileObj.items._collection) || pileObj._collection;
        if (col) {
            if (Array.isArray(col)) return col;
            if (col instanceof Map) return Array.from(col.values());
            if (typeof col === 'object') return Object.values(col);
        }
        if (typeof pileObj.values === 'function') {
            try { return Array.from(pileObj.values()); } catch (e) { /* ignore */ }
        }
        return [];
    }

    async function loadPlayers(force) {
        const S = eaServices();
        const DTO = W.UTSearchCriteriaDTO || window.UTSearchCriteriaDTO;
        if (!S || !S.Club || typeof S.Club.search !== 'function' || !DTO) {
            throw new Error('EA club service not found (services.Club.search).');
        }

        const byId = new Map();
        const itemRepo = S.Item && S.Item.itemDao && S.Item.itemDao.itemRepo;

        // Read EA's live in-memory itemRepo first (updates automatically after SBC submits & pack opens)
        const liveClub = itemRepo ? collectPileItems(itemRepo.club) : [];
        const liveStorage = itemRepo ? collectPileItems(itemRepo.storage) : [];
        if (!force && liveClub.length >= 20) {
            for (const it of liveStorage) {
                const p = normalizeItem(it, true, 'storage');
                if (p) byId.set(p.id, p);
            }
            for (const it of liveClub) {
                const p = normalizeItem(it, false, 'club');
                if (p) byId.set(p.id, p);
            }
        } else if (!force && clubCache.players.length && Date.now() - clubCache.at < 10 * 60 * 1000) {
            return clubCache.players;
        }

        // Club (paged) only if forced or cache/itemRepo is empty
        if (force || byId.size < 20) {
            byId.clear();
            const PAGE = 90;
            let offset = 0;
            for (let page = 0; page < 120; page++) {
                const res = await fromObservable(S.Club.search(newPlayerCriteria(PAGE, offset)));
                const list = res && res.response && Array.isArray(res.response.items) ? res.response.items : [];
                if (!list.length) break;
                for (const it of list) {
                    const p = normalizeItem(it, false, 'club');
                    if (p) byId.set(p.id, p);
                }
                offset += list.length;
                setStatus(`Loading club... ${byId.size} players`);
                await sleep(150);
            }
        }

        // SBC storage (paginate server search when forced/needed; only fall back to itemRepo.storage if search fails)
        let storageLoadedFromApi = false;
        try {
            if (S.Item && typeof S.Item.searchStorageItems === 'function') {
                let stOffset = 0;
                for (let page = 0; page < 10; page++) {
                    const res = await fromObservable(S.Item.searchStorageItems(newPlayerCriteria(100, stOffset)));
                    if (res && res.success !== false && res.response) storageLoadedFromApi = true;
                    const list = res && res.response && (res.response.items || res.response.itemData) || [];
                    if (!list.length) break;
                    for (const it of list) {
                        const p = normalizeItem(it, true, 'storage');
                        if (p) byId.set(p.id, p);
                    }
                    if (list.length < 100) break;
                    stOffset += list.length;
                    await sleep(100);
                }
            }
        } catch (e) { console.warn(TAG, 'storage search failed', e); }
        if (!force || !storageLoadedFromApi) {
            try {
                const repo = eaRepositories()?.Item || itemRepo;
                const st = repo && typeof repo.getStorageItems === 'function' ? repo.getStorageItems() : null;
                if (st && typeof st[Symbol.iterator] === 'function') {
                    for (const it of Array.from(st)) {
                        const p = normalizeItem(it, true, 'storage');
                        if (p && !byId.has(p.id)) byId.set(p.id, p);
                    }
                }
                if (itemRepo && itemRepo.storage) {
                    for (const it of collectPileItems(itemRepo.storage)) {
                        const p = normalizeItem(it, true, 'storage');
                        if (p && !byId.has(p.id)) byId.set(p.id, p);
                    }
                }
            } catch (e) { /* ignore */ }
        }

        // Unassigned + transfer list (only used when the matching option is on)
        const repo = eaRepositories()?.Item;
        for (const [fn, pileKey, src] of [
            ['getUnassignedItems', 'unassigned', 'unassigned'],
            ['getTransferItems', 'transfer', 'transfer'],
        ]) {
            try {
                const list = (repo && typeof repo[fn] === 'function' ? repo[fn]() : null) ||
                    (itemRepo && itemRepo[pileKey] ? collectPileItems(itemRepo[pileKey]) : null);
                if (list && typeof list[Symbol.iterator] === 'function') {
                    for (const it of Array.from(list)) {
                        const p = normalizeItem(it, false, src);
                        if (p && !byId.has(p.id)) byId.set(p.id, p);
                    }
                }
            } catch (e) { /* ignore */ }
        }

        clubCache.players = Array.from(byId.values());
        clubCache.at = Date.now();
        return clubCache.players;
    }

    // ---------------------------------------------------------------------
    // 1st Team (Active Squad) protection
    // ---------------------------------------------------------------------
    const activeSquadCache = { at: 0, ids: new Set() };

    async function getActiveSquadIds(force) {
        if (!force && activeSquadCache.at && Date.now() - activeSquadCache.at < 10 * 60 * 1000) {
            return activeSquadCache.ids;
        }
        const S = eaServices();
        const ids = new Set();
        try {
            if (S?.Squad && typeof S.Squad.requestSquadByType === 'function') {
                const res = await fromObservable(S.Squad.requestSquadByType('active'), 6000);
                const squad = res?.data?.squad || res?.squad;
                if (squad) {
                    const slots = [];
                    if (typeof squad.getSlot === 'function') {
                        for (let i = 0; i < 30; i++) {
                            const sl = callSafe(squad, 'getSlot', i);
                            if (sl) slots.push(sl);
                        }
                    } else if (Array.isArray(squad.slots || squad._slots)) {
                        slots.push(...(squad.slots || squad._slots));
                    }
                    for (const sl of slots) {
                        const it = sl?.item || sl?._item || callSafe(sl, 'getItem');
                        if (it && it.id != null) ids.add(String(it.id));
                    }
                }
            }
        } catch (e) { console.warn(TAG, 'active squad fetch failed', e); }
        activeSquadCache.ids = ids;
        activeSquadCache.at = Date.now();
        return ids;
    }

    async function openLockManager() {
        document.getElementById('fcs-lock-modal')?.remove();
        setStatus('Loading club for lock list...');
        let players = [];
        try {
            players = await loadPlayers(false);
        } catch (e) {
            setStatus(String(e?.message || e), true);
        }
        let activeIds = new Set();
        try { activeIds = await getActiveSquadIds(false); } catch (e) { /* ignore */ }

        const locked = getLocked();
        const meta = getLockedMeta();

        // Include previously locked cards even if not currently in loaded club
        const byId = new Map(players.map(p => [p.id, p]));
        for (const id of locked) {
            if (!byId.has(id)) {
                const m = meta[id] || {};
                byId.set(id, { id, name: m.name || `ID ${id}`, rating: m.rating || 0, untradeable: false, inStorage: false });
            }
        }
        const listAll = Array.from(byId.values()).sort((a, b) => b.rating - a.rating || a.name.localeCompare(b.name));

        const overlay = document.createElement('div');
        overlay.id = 'fcs-lock-modal';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(2,6,23,.78);display:flex;align-items:center;justify-content:center;font-family:inherit;';
        overlay.innerHTML = `
            <div style="background:#0f172a;border:1px solid #38bdf8;border-radius:10px;padding:14px 16px;width:420px;max-width:92vw;max-height:80vh;display:flex;flex-direction:column;color:#f8fafc;box-shadow:0 16px 40px rgba(0,0,0,.6);">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
                    <strong style="font-size:14px;color:#38bdf8;">Lock Players (Never Used in SBC)</strong>
                    <button id="fcs-lk-close" style="background:none;border:none;color:#94a3b8;font-size:18px;cursor:pointer;">×</button>
                </div>
                <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">
                    <input id="fcs-lk-search" type="text" placeholder="Search name or rating (e.g. 88)..." style="flex:1;padding:6px 8px;border-radius:5px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-size:12px;">
                    <label style="font-size:11px;white-space:nowrap;"><input id="fcs-lk-only" type="checkbox"> Locked only</label>
                </div>
                <div id="fcs-lk-list" style="flex:1;overflow-y:auto;border:1px solid #1e293b;border-radius:6px;padding:4px;"></div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px;font-size:11px;color:#94a3b8;">
                    <span id="fcs-lk-count">${locked.size} locked</span>
                    <button id="fcs-lk-clear" style="padding:5px 10px;background:#334155;color:#e2e8f0;border:none;border-radius:4px;cursor:pointer;">Clear all</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        setStatus('Ready.');

        const listEl = overlay.querySelector('#fcs-lk-list');
        const searchEl = overlay.querySelector('#fcs-lk-search');
        const onlyEl = overlay.querySelector('#fcs-lk-only');
        const countEl = overlay.querySelector('#fcs-lk-count');

        const render = () => {
            const q = searchEl.value.trim().toLowerCase();
            const onlyLocked = onlyEl.checked;
            const filtered = listAll.filter(p => {
                if (onlyLocked && !locked.has(p.id)) return false;
                if (!q) return true;
                return p.name.toLowerCase().includes(q) || String(p.rating) === q;
            }).slice(0, 150);

            listEl.innerHTML = filtered.length ? '' : '<div style="padding:12px;color:#64748b;text-align:center;">No matching players.</div>';
            for (const p of filtered) {
                const isLocked = locked.has(p.id);
                const row = document.createElement('div');
                row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:5px 8px;border-bottom:1px solid #1e293b;font-size:12px;';
                const tags = [
                    p.inStorage ? 'Storage' : (p.untradeable ? 'Untradeable' : 'Tradeable'),
                    activeIds.has(p.id) ? '1st Team' : '',
                ].filter(Boolean).join(' · ');
                const info = document.createElement('div');
                const ovrEl = document.createElement('span');
                ovrEl.style.cssText = 'display:inline-block;width:24px;font-weight:700;color:#fbbf24;';
                ovrEl.textContent = p.rating || '?';
                const nameEl = document.createElement('span');
                nameEl.textContent = p.name;
                const tagEl = document.createElement('span');
                tagEl.style.cssText = 'color:#64748b;font-size:10px;margin-left:6px;';
                tagEl.textContent = tags;
                info.append(ovrEl, nameEl, tagEl);

                const lockBtn = document.createElement('button');
                lockBtn.style.cssText = `padding:3px 9px;border:none;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600;background:${isLocked ? '#dc2626' : '#0284c7'};color:#fff;`;
                lockBtn.textContent = isLocked ? 'Locked' : 'Lock';
                row.append(info, lockBtn);
                lockBtn.addEventListener('click', () => {
                    if (locked.has(p.id)) {
                        locked.delete(p.id);
                        delete meta[p.id];
                    } else {
                        locked.add(p.id);
                        meta[p.id] = { name: p.name, rating: p.rating };
                    }
                    saveLocked(locked, meta);
                    countEl.textContent = `${locked.size} locked`;
                    render();
                });
                listEl.appendChild(row);
            }
        };

        searchEl.addEventListener('input', render);
        onlyEl.addEventListener('change', render);
        overlay.querySelector('#fcs-lk-clear').addEventListener('click', () => {
            locked.clear();
            saveLocked(locked, {});
            countEl.textContent = '0 locked';
            render();
        });
        overlay.querySelector('#fcs-lk-close').addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
        render();
    }

    // ---------------------------------------------------------------------
    // Requirements (EA is the judge; DOM text only guides the search)
    // ---------------------------------------------------------------------
    function exactSquadRating(assign, totalSlots = 11) {
        const ratings = assign.map(p => (p ? p.rating : 0));
        if (!ratings.length) return 0;
        const sum = ratings.reduce((a, b) => a + b, 0);
        const avg = sum / totalSlots;
        const excess = ratings.reduce((acc, r) => acc + Math.max(0, r - avg), 0);
        return (sum + excess) / totalSlots;
    }

    function challengeRequiresTotw(challenge) {
        const text = document.body.innerText || '';
        if (/\b(?:TOTW|Team of the Week)\b/i.test(text)) return true;
        try {
            for (const req of (challenge?.eligibilityRequirements || [])) {
                const kv = req?.kvPairs?._collection || req?.kvPairs || {};
                const attr = Number(Array.isArray(kv[41]) ? kv[41][0] : kv[41]);
                const vals = (Array.isArray(kv[40]) ? kv[40] : kv[40] != null ? [kv[40]] : []).map(Number);
                if (attr === 45 && vals.includes(3)) return true;
                if ((req.eligibilityKey === 18 || req.type === 'PLAYER_RARITY') && Number(req.eligibilityValue) === 3) return true;
            }
        } catch (e) { /* ignore */ }
        return false;
    }

    function readRequirementHints(challenge) {
        const text = document.body.innerText || '';
        const hints = {
            targetRating: 0,
            targetChem: 0,
            quality: null,
            minBronze: 0,
            minSilver: 0,
            minGold: 0,
            minRare: 0,
        };

        const r = text.match(/(?:Team|Squad)\s+Rating:\s*Min\.?\s*(\d+)/i);
        if (r) hints.targetRating = Number(r[1]);

        const c = text.match(/(?:Total\s+)?Chemistry(?:\s+Points)?:\s*Min\.?\s*(\d+)/i);
        if (c) hints.targetChem = Number(c[1]);

        const q = text.match(/Player Quality:\s*(Min\.?|Max\.?|Exactly)\s*(Bronze|Silver|Gold)/i);
        if (q) hints.quality = { mode: q[1].toLowerCase().replace('.', ''), tier: q[2].toLowerCase() };

        const mb = text.match(/Bronze:\s*Min\.?\s*(\d+)/i);
        if (mb) hints.minBronze = Number(mb[1]);
        const ms = text.match(/Silver:\s*Min\.?\s*(\d+)/i);
        if (ms) hints.minSilver = Number(ms[1]);
        const mg = text.match(/Gold:\s*Min\.?\s*(\d+)/i);
        if (mg) hints.minGold = Number(mg[1]);
        const mr = text.match(/Rare:\s*Min\.?\s*(\d+)/i);
        if (mr) hints.minRare = Number(mr[1]);

        // Also inspect EA's raw eligibilityRequirements if available
        try {
            for (const req of (challenge?.eligibilityRequirements || [])) {
                const kv = req?.kvPairs?._collection || req?.kvPairs || {};
                const attr = Number(Array.isArray(kv[41]) ? kv[41][0] : kv[41]);
                const val = Number(Array.isArray(kv[40]) ? kv[40][0] : kv[40]);
                if (attr === 1 && Number.isFinite(val) && val > hints.targetRating && req.scope === 0) {
                    hints.targetRating = val;
                }
            }
        } catch (e) { /* ignore */ }

        return hints;
    }

    function tierOf(rating) {
        return rating >= 75 ? 2 : rating >= 65 ? 1 : 0; // 0 bronze, 1 silver, 2 gold
    }

    function passesQuality(p, quality) {
        if (!quality) return true;
        const want = { bronze: 0, silver: 1, gold: 2 }[quality.tier];
        const t = tierOf(p.rating);
        if (quality.mode === 'min') return t >= want;
        if (quality.mode === 'max') return t <= want;
        return t === want;
    }

    function evaluate(challenge, squad) {
        try { callSafe(squad, 'calculateChemistry'); } catch (e) { /* ignore */ }
        try { callSafe(squad, 'updateChemistry'); } catch (e) { /* ignore */ }
        try { callSafe(challenge, 'update'); } catch (e) { /* ignore */ }

        const reqs = challenge.eligibilityRequirements || [];
        let met = 0;
        let progress = 0;
        for (const r of reqs) {
            const isMet = callSafe(challenge, 'isRequirementMet', r) === true;
            if (isMet) {
                met++;
                progress += 1;
            } else {
                const cnt = callSafe(challenge, 'getRequirementCounter', r);
                const curVal = Number(typeof cnt === 'object' && cnt ? (cnt.count ?? cnt.current ?? 0) : cnt);
                const targetVal = Number((typeof cnt === 'object' && cnt ? (cnt.target ?? cnt.required) : null) ?? r?.count ?? 0);
                if (Number.isFinite(curVal) && targetVal > 0) {
                    progress += Math.min(1, Math.max(0, curVal / targetVal));
                }
            }
        }
        let ok = callSafe(challenge, 'meetsRequirements');
        if (typeof ok !== 'boolean') ok = met >= reqs.length;
        const canSub = callSafe(challenge, 'canSubmit');
        if (typeof canSub === 'boolean' && !canSub) ok = false;

        return {
            met,
            total: reqs.length,
            progress,
            ok,
            rating: Number(callSafe(squad, 'getRating')) || 0,
            chem: Number(callSafe(squad, 'getChemistry')) || 0,
        };
    }

    function tierQuotaProgress(assign, hints) {
        let b = 0, s = 0, g = 0, rare = 0;
        for (const p of assign) {
            if (!p) continue;
            const t = tierOf(p.rating);
            if (t === 0) b++;
            else if (t === 1) s++;
            else g++;
            if (p.rare >= 1) rare++;
        }
        return Math.min(b, hints.minBronze)
            + Math.min(s, hints.minSilver)
            + Math.min(g, hints.minGold)
            + Math.min(rare, hints.minRare);
    }

    // ---------------------------------------------------------------------
    // Solver
    // ---------------------------------------------------------------------
    function playerCost(p, settings) {
        // Primary priority: strictly lowest rating first (non-linear so 84+ fodder is heavily protected)
        const over = Math.max(0, p.rating - 74);
        let cost = p.rating * 100 + over * over * 25;
        // Tie-breakers within the same rating tier (never outweighing a higher rating gap)
        if (p.source === 'unassigned' || p.source === 'transfer') cost -= 45;
        if (p.inStorage && settings.storageFirst) cost -= 30;
        if (p.untradeable) cost -= 15;
        if (p.isSpecial) cost += 5000;
        return cost;
    }

    function slotIndex(slot) {
        const i = callSafe(slot, 'getIndex');
        return i != null ? i : slot.index;
    }

    function slotPositionKeys(slot) {
        const keys = [];
        for (const k of ['uniquePositionName', 'generalPositionName', 'uniquePosition', 'generalPosition']) {
            try { if (slot[k] != null) keys.push(String(slot[k])); } catch (e) { /* ignore */ }
        }
        return keys;
    }

    function fitsSlot(p, slot) {
        const keys = slotPositionKeys(slot);
        if (!keys.length || !p.positions.length) return true;
        return p.positions.some(pos => keys.includes(pos));
    }

    function getOpenSlots(squad) {
        const slots = callSafe(squad, 'getSlots') || [];
        return slots.filter(s => {
            const idx = slotIndex(s);
            if (idx == null || idx > 10) return false; // starting XI only
            const brick = callSafe(s, 'isBrick');
            return brick !== true;
        });
    }

    function placeSilently(squad, slot, item) {
        if (item) {
            if (typeof squad._addItemToSlot === 'function') return squad._addItemToSlot(slot, item);
            return squad.addItemToSlot(slotIndex(slot), item);
        }
        if (typeof squad._removeItemFromSlot === 'function') return squad._removeItemFromSlot(slot);
        return callSafe(squad, 'removeItemFromSlot', slotIndex(slot));
    }

    function applyAssignment(squad, slots, assign) {
        slots.forEach((slot, i) => placeSilently(squad, slot, assign[i] ? assign[i].item : null));
    }

    async function solve(challenge, settings, onTick) {
        const squad = challenge.squad;
        let slots = getOpenSlots(squad);
        const keptIds = new Set();
        const keptDefs = new Set();
        if (settings.keepSquad) {
            slots = slots.filter(s => {
                const it = s.item || callSafe(s, 'getItem');
                if (it && it.id) {
                    keptIds.add(String(it.id));
                    keptDefs.add(getPlayerAssetKey(it));
                    return false;
                }
                return true;
            });
            if (!slots.length) throw new Error('All slots are already filled (Keep squad players is on).');
        }
        if (!slots.length) throw new Error('No open squad slots found on this SBC.');

        const hints = readRequirementHints(challenge);
        const locked = getLocked();
        const all = await loadPlayers(false);
        const S = eaServices();
        const activeIds = settings.excludeActiveSquad ? await getActiveSquadIds(false) : new Set();
        const needsTotw = challengeRequiresTotw(challenge);

        // Remember the original squad so we can restore it if we fail
        const original = slots.map(s => (s.item || callSafe(s, 'getItem') || null));

        const pool = all.filter(p =>
            !locked.has(p.id) && !keptIds.has(p.id) && !keptDefs.has(p.assetKey) && !isRecentlySubmitted(p.id) &&
            !(settings.excludeActiveSquad && (activeIds.has(p.id) || callSafe(S?.SBC, 'isItemInSquad', Number(p.id)) === true)) &&
            (p.source !== 'unassigned' || settings.useUnassigned) &&
            (p.source !== 'transfer' || settings.useTransfer) &&
            !p.isLoan && !p.isEvo && !p.isConcept &&
            !(settings.protectIconsHeroes && (p.isIcon || p.isHero)) &&
            !(settings.protectTotw && !needsTotw && p.isTotw) &&
            p.rating >= settings.minRating && p.rating <= settings.maxRating &&
            (settings.allowSpecials || !p.isSpecial || (needsTotw && p.isTotw)) &&
            (!settings.untradeableOnly || p.untradeable) &&
            passesQuality(p, hints.quality)
        ).sort((a, b) => playerCost(a, settings) - playerCost(b, settings));

        const uniqueAssets = new Set(pool.map(p => p.assetKey)).size;
        if (uniqueAssets < slots.length) {
            throw new Error(`Only ${uniqueAssets} unique players eligible for ${slots.length} slots (duplicates of the same player cannot be used together). Loosen the filters.`);
        }

        const totalPitchSlots = Math.max(slots.length, (callSafe(squad, 'getSlots') || []).filter(s => slotIndex(s) <= 10).length || slots.length);
        const score = (e, assign) => {
            const cost = assign.reduce((sum, p) => sum + (p ? playerCost(p, settings) : 0), 0);
            const exactR = exactSquadRating(assign, totalPitchSlots);
            const tierPts = tierQuotaProgress(assign, hints);
            return (e.ok ? 1e9 : 0) + e.met * 1e6 + (e.progress || 0) * 1e5 + tierPts * 1e5
                - Math.max(0, hints.targetRating - exactR) * 5e4
                - Math.max(0, hints.targetChem - e.chem) * 2e4
                - cost;
        };

        // 1) Greedy start: satisfy explicit Bronze/Silver/Gold/Rare quotas first, then seed around targetRating
        // Track both item instance ID (`used`) and player identity (`usedDefs`) so duplicate storage copies are never placed together.
        const used = new Set();
        const usedDefs = new Set(keptDefs);
        const seedPool = hints.targetRating > 0
            ? [...pool].sort((a, b) => Math.abs(a.rating - hints.targetRating) - Math.abs(b.rating - hints.targetRating) || playerCost(a, settings) - playerCost(b, settings))
            : pool;

        const wantedTiers = [
            ...Array(hints.minSilver).fill(1),
            ...Array(hints.minBronze).fill(0),
            ...Array(hints.minGold).fill(2),
        ];

        const canPickSeed = p => !used.has(p.id) && !usedDefs.has(p.assetKey);

        const assign = slots.map((slot, idx) => {
            const wantTier = idx < wantedTiers.length ? wantedTiers[idx] : null;
            let pick = null;
            if (wantTier !== null) {
                pick = hints.targetChem > 0
                    ? pool.find(p => canPickSeed(p) && tierOf(p.rating) === wantTier && fitsSlot(p, slot))
                    : null;
                if (!pick) pick = pool.find(p => canPickSeed(p) && tierOf(p.rating) === wantTier);
            }
            if (!pick && hints.targetChem > 0) {
                pick = seedPool.find(p => canPickSeed(p) && fitsSlot(p, slot));
            }
            if (!pick) pick = seedPool.find(canPickSeed);
            if (pick) {
                used.add(pick.id);
                usedDefs.add(pick.assetKey);
            }
            return pick || null;
        });

        applyAssignment(squad, slots, assign);
        let cur = evaluate(challenge, squad);
        let curScore = score(cur, assign);

        const tryMove = (i, cand) => {
            const old = assign[i];
            if (usedDefs.has(cand.assetKey) && cand.assetKey !== old?.assetKey) return false;
            assign[i] = cand;
            placeSilently(squad, slots[i], cand.item);
            const e = evaluate(challenge, squad);
            const s = score(e, assign);
            if (s > curScore) {
                if (old) {
                    used.delete(old.id);
                    usedDefs.delete(old.assetKey);
                }
                used.add(cand.id);
                usedDefs.add(cand.assetKey);
                cur = e;
                curScore = s;
                return true;
            }
            assign[i] = old;
            placeSilently(squad, slots[i], old ? old.item : null);
            return false;
        };

        // 2) Local search until EA says the squad is valid
        const started = Date.now();
        let evals = 0;
        const MAX_MS = 12000;

        for (let round = 0; round < 40 && !cur.ok && Date.now() - started < MAX_MS; round++) {
            let improved = false;
            const order = slots.map((_, i) => i).sort((a, b) => (assign[a] ? assign[a].rating : 0) - (assign[b] ? assign[b].rating : 0));

            for (const i of order) {
                if (cur.ok || Date.now() - started > MAX_MS) break;
                const curP = assign[i];
                const inSquad = assign.filter(Boolean);

                // Candidates: needed quality tiers, higher rated, position-fitting, sharing league/nation/club, plus random sample
                const free = pool.filter(p => !used.has(p.id) && (!usedDefs.has(p.assetKey) || (curP && p.assetKey === curP.assetKey)));
                const bNow = assign.filter(p => p && tierOf(p.rating) === 0).length;
                const sNow = assign.filter(p => p && tierOf(p.rating) === 1).length;
                const gNow = assign.filter(p => p && tierOf(p.rating) === 2).length;
                const rNow = assign.filter(p => p && p.rare >= 1).length;
                const tierCands = [
                    ...(bNow < hints.minBronze ? free.filter(p => tierOf(p.rating) === 0).slice(0, 8) : []),
                    ...(sNow < hints.minSilver ? free.filter(p => tierOf(p.rating) === 1).slice(0, 8) : []),
                    ...(gNow < hints.minGold ? free.filter(p => tierOf(p.rating) === 2).slice(0, 8) : []),
                    ...(rNow < hints.minRare ? free.filter(p => p.rare >= 1).slice(0, 8) : []),
                ];
                const needHigher = hints.targetRating > 0 && cur.rating < hints.targetRating;
                const higher = needHigher
                    ? free.filter(p => !curP || p.rating > curP.rating).slice(0, 20)
                    : [];
                const posMatch = free.filter(p => fitsSlot(p, slots[i])).slice(0, 12);
                const linked = free.filter(p => inSquad.some(q =>
                    q.leagueId === p.leagueId || q.nationId === p.nationId || q.teamId === p.teamId)).slice(0, 20);
                const random = [];
                for (let k = 0; k < 12 && free.length; k++) random.push(free[Math.floor(Math.random() * free.length)]);

                const seenC = new Set();
                for (const cand of [...tierCands, ...higher, ...posMatch, ...linked, ...random]) {
                    if (!cand || seenC.has(cand.id) || used.has(cand.id)) continue;
                    seenC.add(cand.id);
                    evals++;
                    if (tryMove(i, cand)) { improved = true; break; }
                }
                if (onTick && evals % 25 === 0) {
                    onTick(cur);
                    await sleep(0);
                }
            }
            if (!improved && !cur.ok) {
                // Kick: swap a random slot with a random eligible non-duplicate player to escape plateaus
                const i = Math.floor(Math.random() * slots.length);
                const curP = assign[i];
                const free = pool.filter(p => !used.has(p.id) && (!usedDefs.has(p.assetKey) || (curP && p.assetKey === curP.assetKey)));
                if (!free.length) break;
                const cand = free[Math.floor(Math.random() * Math.min(free.length, 60))];
                if (curP) {
                    used.delete(curP.id);
                    usedDefs.delete(curP.assetKey);
                }
                assign[i] = cand;
                used.add(cand.id);
                usedDefs.add(cand.assetKey);
                placeSilently(squad, slots[i], cand.item);
                cur = evaluate(challenge, squad);
                curScore = score(cur, assign);
            }
        }

        if (!cur.ok) {
            // Restore what was there before
            slots.forEach((slot, i) => placeSilently(squad, slot, original[i]));
            return { ok: false, best: cur, evals };
        }

        // 3) Cost-reduction passes: try cheaper players (starting from highest-rated slots) while staying valid
        for (let pass = 0; pass < 3 && Date.now() - started < MAX_MS + 4000; pass++) {
            let reduced = false;
            const byHighest = slots.map((_, i) => i).sort((a, b) => assign[b].rating - assign[a].rating);
            for (const i of byHighest) {
                if (Date.now() - started >= MAX_MS + 4000) break;
                const curP = assign[i];
                const cheaper = pool.filter(p =>
                    !used.has(p.id) &&
                    (!usedDefs.has(p.assetKey) || p.assetKey === curP.assetKey) &&
                    playerCost(p, settings) < playerCost(curP, settings)
                ).slice(0, 25);
                for (const cand of cheaper) {
                    assign[i] = cand;
                    placeSilently(squad, slots[i], cand.item);
                    const e = evaluate(challenge, squad);
                    if (e.ok) {
                        used.delete(curP.id);
                        usedDefs.delete(curP.assetKey);
                        used.add(cand.id);
                        usedDefs.add(cand.assetKey);
                        cur = e;
                        reduced = true;
                        break;
                    }
                    assign[i] = curP;
                    placeSilently(squad, slots[i], curP.item);
                }
            }
            if (!reduced) break;
        }
        cur = evaluate(challenge, squad);

        return { ok: cur.ok, best: cur, evals, slots, assign };
    }

    // ---------------------------------------------------------------------
    // Softban / Pace Guard (no artificial slowdown; warns only when needed)
    // ---------------------------------------------------------------------
    function getSolveHistory() {
        const now = Date.now();
        const dayAgo = now - 24 * 60 * 60 * 1000;
        try {
            const list = JSON.parse(localStorage.getItem(LS_HISTORY) || '[]')
                .map(Number)
                .filter(t => Number.isFinite(t) && t >= dayAgo);
            return list;
        } catch (e) {
            return [];
        }
    }

    function recordSolve() {
        const list = getSolveHistory();
        list.push(Date.now());
        localStorage.setItem(LS_HISTORY, JSON.stringify(list));
        updatePaceLabel();
    }

    function getPaceCounts() {
        const now = Date.now();
        const hourAgo = now - 60 * 60 * 1000;
        const list = getSolveHistory();
        return {
            hourly: list.filter(t => t >= hourAgo).length,
            daily: list.length,
        };
    }

    function updatePaceLabel() {
        const el = document.getElementById('fcs-pace');
        if (!el) return;
        const { hourly, daily } = getPaceCounts();
        el.textContent = `Pace: ${hourly}/hr · ${daily}/24h`;
        el.style.color = (hourly >= WARN_HOURLY || daily >= WARN_DAILY) ? '#fbbf24' : '#64748b';
    }

    function isSoftbanResponse(res) {
        if (!res) return false;
        const code = Number(res.status ?? res.error?.code);
        return Number.isFinite(code) && SOFTBAN_CODES.has(code);
    }

    function showDialog({ title, message, confirmText, cancelText }) {
        return new Promise(resolve => {
            document.getElementById('fcs-modal')?.remove();
            const overlay = document.createElement('div');
            overlay.id = 'fcs-modal';
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(2,6,23,.75);display:flex;align-items:center;justify-content:center;font-family:inherit;';
            overlay.innerHTML = `
                <div style="background:#0f172a;border:1px solid #f59e0b;border-radius:10px;padding:16px 18px;max-width:360px;width:90%;color:#f8fafc;box-shadow:0 16px 40px rgba(0,0,0,.6);">
                    <div style="font-weight:700;font-size:14px;color:#fbbf24;margin-bottom:8px;">${title}</div>
                    <div style="font-size:12px;line-height:1.45;color:#cbd5e1;margin-bottom:14px;">${message}</div>
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        ${cancelText ? `<button id="fcs-modal-cancel" style="padding:7px 12px;background:#334155;color:#e2e8f0;border:none;border-radius:5px;cursor:pointer;font-weight:600;">${cancelText}</button>` : ''}
                        <button id="fcs-modal-ok" style="padding:7px 12px;background:#d97706;color:#fff;border:none;border-radius:5px;cursor:pointer;font-weight:600;">${confirmText || 'OK'}</button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);
            overlay.querySelector('#fcs-modal-ok').addEventListener('click', () => { overlay.remove(); resolve(true); });
            const cancelBtn = overlay.querySelector('#fcs-modal-cancel');
            if (cancelBtn) cancelBtn.addEventListener('click', () => { overlay.remove(); resolve(false); });
        });
    }

    async function checkPaceWarning() {
        const { hourly, daily } = getPaceCounts();
        if (hourly < WARN_HOURLY && daily < WARN_DAILY) return true;
        const snoozeUntil = Number(localStorage.getItem(LS_SNOOZE_UNTIL) || 0);
        if (Date.now() < snoozeUntil) return true;

        const proceed = await showDialog({
            title: 'High SBC Pace Warning',
            message: `You have solved <b>${hourly}</b> SBCs in the last hour and <b>${daily}</b> in the last 24 hours. Submitting too fast can trigger an EA SBC softban.<br><br>Do you want to continue? (Continuing snoozes this warning for 1 hour.)`,
            confirmText: 'Continue anyway',
            cancelText: 'Take a break',
        });
        if (proceed) {
            localStorage.setItem(LS_SNOOZE_UNTIL, String(Date.now() + 60 * 60 * 1000));
        }
        return proceed;
    }

    // ---------------------------------------------------------------------
    // Commit: notify UI + save via EA
    // ---------------------------------------------------------------------
    async function commit(challenge, controller, slots) {
        const squad = challenge.squad;
        try {
            if ('_modified' in squad) squad._modified = true;
            if (squad.onDataUpdated && typeof squad.onDataUpdated.notify === 'function') {
                squad.onDataUpdated.notify({
                    slots,
                    chemistry: callSafe(squad, 'getChemistry'),
                    rating: callSafe(squad, 'getRating'),
                    type: callSafe(squad, 'getType'),
                });
            }
        } catch (e) { console.warn(TAG, 'notify failed', e); }

        const S = eaServices();
        let res = await fromObservable(S.SBC.saveChallenge(challenge));
        if (isSoftbanResponse(res)) {
            return { ...res, softban: true };
        }
        const statusNum = Number(res?.status);
        if (!res || (!res.success && statusNum !== 400 && statusNum !== 404)) {
            // One retry after brief wait (handles 409 conflicts / transient timeouts; 400/404 are handled by full refresh in autoSolve)
            await sleep(1200);
            res = await fromObservable(S.SBC.saveChallenge(challenge));
            if (isSoftbanResponse(res)) {
                return { ...res, softban: true };
            }
        }
        if (!res || !res.success) {
            console.warn(TAG, 'saveChallenge failed', res);
        }

        for (const ctrl of [controller, controller?.leftController, controller?._overviewController]) {
            try { callSafe(ctrl, '_pushSquadToView', squad); } catch (e) { /* ignore */ }
        }
        return res;
    }

    // ---------------------------------------------------------------------
    // Diagnose (no F12 needed): downloads a JSON report to your Downloads folder
    // ---------------------------------------------------------------------
    function describe(o) {
        if (!o || typeof o !== 'object') return o;
        const out = {};
        for (const k of Object.keys(o).slice(0, 60)) {
            let v;
            try { v = o[k]; } catch (e) { continue; }
            if (v == null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
            else if (Array.isArray(v)) out[k] = `Array(${v.length})`;
            else out[k] = typeof v === 'function' ? 'fn' : (v.constructor && v.constructor.name) || 'object';
        }
        return out;
    }

    async function diagnose() {
        const report = { at: new Date().toISOString(), href: location.href };
        const S = eaServices();
        report.servicesFound = !!S;
        report.serviceKeys = S ? Object.keys(S) : [];
        report.sbcMethods = S && S.SBC ? Object.getOwnPropertyNames(Object.getPrototypeOf(S.SBC)) : [];
        report.appMainFound = !!getAppMain();
        report.controllers = controllerTree().map(c => (c.constructor && c.constructor.name) || '?');
        const found = findActiveChallenge();
        report.challengeFound = !!found;
        if (found) {
            const ch = found.challenge;
            report.controllerWithChallenge = found.controller.constructor && found.controller.constructor.name;
            report.challenge = describe(ch);
            report.requirements = (ch.eligibilityRequirements || []).map(r => {
                let kv = null;
                try { kv = r.kvPairs && (r.kvPairs._collection || r.kvPairs); } catch (e) { /* ignore */ }
                return { type: r.type, scope: r.scope, count: r.count, kv: kv ? JSON.parse(JSON.stringify(kv)) : null };
            });
            if (ch.squad) {
                report.slots = (callSafe(ch.squad, 'getSlots') || []).slice(0, 11).map(s => ({
                    index: slotIndex(s),
                    brick: callSafe(s, 'isBrick'),
                    pos: slotPositionKeys(s),
                    hasItem: !!(s.item || callSafe(s, 'getItem')),
                }));
            }
            report.evaluate = ch.squad ? evaluate(ch, ch.squad) : null;
        } else {
            const tree = controllerTree();
            report.controllerProps = tree.slice(-6).map(c => ({
                name: (c.constructor && c.constructor.name) || '?',
                props: describe(c),
            }));
            const oneClickCtrls = tree.filter(c => /OneClickSBC/i.test((c.constructor && c.constructor.name) || ''));
            if (oneClickCtrls.length) {
                report.oneClickInspect = oneClickCtrls.map(c => {
                    const vm = c.viewModel || c._viewModel || null;
                    const vmProto = vm ? Object.getPrototypeOf(vm) : null;
                    const ch = vm && (vm.challenge || vm._challenge || vm.sbcChallenge || vm._sbcChallenge);
                    const fnSrc = (obj, names) => {
                        const res = {};
                        if (!obj) return res;
                        for (const n of names) {
                            if (typeof obj[n] === 'function') res[n] = obj[n].toString().slice(0, 1200);
                        }
                        return res;
                    };
                    return {
                        ctrlName: c.constructor?.name,
                        ctrlMethods: Object.getOwnPropertyNames(Object.getPrototypeOf(c)),
                        ctrlSrc: fnSrc(c, ['_eAutoSelect', '_eReviewTap', '_refreshSelectionControls', '_updateProgressBar', 'reviewSelection']),
                        vmName: vm?.constructor?.name || null,
                        vmProps: vm ? describe(vm) : null,
                        vmMethods: vmProto ? Object.getOwnPropertyNames(vmProto) : null,
                        vmSrc: fnSrc(vm, ['selectItem', 'deselectItem', 'isItemSelectable', 'getSelectionLimit', 'autoSelectCurrentPage', '_recalculateSelectedScore', '_fetchBatch', 'getCurrentPageEntries', 'getSelectedScore', 'loadInitialPage']),
                        vmChallenge: ch ? describe(ch) : null,
                        vmChallengeReqs: ch && Array.isArray(ch.eligibilityRequirements) ? ch.eligibilityRequirements.map(r => describe(r)) : null,
                    };
                });
                report.oneClickSbcSrc = {
                    initiate: typeof S?.SBC?.initiateOneClickChallenge === 'function' ? S.SBC.initiateOneClickChallenge.toString().slice(0, 800) : null,
                    submit: typeof S?.SBC?.submitOneClickChallenge === 'function' ? S.SBC.submitOneClickChallenge.toString().slice(0, 800) : null,
                    apply: typeof S?.SBC?._applyOneClickSubmission === 'function' ? S.SBC._applyOneClickSubmission.toString().slice(0, 800) : null,
                };
            }
        }
        report.hints = readRequirementHints();
        try {
            const players = await loadPlayers(true);
            report.playerCount = players.length;
            report.storageCount = players.filter(p => p.inStorage).length;
            report.samplePlayer = players[0] ? { normalized: { ...players[0], item: undefined }, raw: describe(players[0].item) } : null;
        } catch (e) {
            report.playerError = String(e && e.message || e);
        }

        const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fc-sbc-diagnose.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setStatus(`Diagnose saved to Downloads (services:${report.servicesFound} challenge:${report.challengeFound} players:${report.playerCount ?? 'err'})`);
    }

    // ---------------------------------------------------------------------
    // One-Click / Points-Based SBC Solver (UTOneClickSBCWorkAreaViewModel)
    // ---------------------------------------------------------------------
    async function waitVmIdle(vm, maxMs = 4000) {
        const start = Date.now();
        while (Date.now() - start < maxMs) {
            const inFlight = (vm.requests?.length || 0) + (vm.blockingRequests?.length || 0);
            if (!inFlight) break;
            await sleep(80);
        }
    }

    async function fetchOneClickTabBatches(vm, tab, hasEnough) {
        if (callSafe(vm, 'getActiveTab') !== tab) {
            callSafe(vm, 'setActiveTab', tab);
            await sleep(120);
            await waitVmIdle(vm);
        }
        for (let page = 0; page < 25; page++) {
            const st = callSafe(vm, '_currentState');
            if (!st || st.retrievedAll || (hasEnough && hasEnough())) break;
            if (typeof vm._fetchBatch !== 'function') break;
            setStatus(`Loading ${tab} pool... (${vm._itemEntityMap?.size || 0} items)`);
            await new Promise(resolve => {
                let done = false;
                const t = setTimeout(() => { if (!done) { done = true; resolve(); } }, 6000);
                try {
                    vm._fetchBatch(() => { if (!done) { done = true; clearTimeout(t); resolve(); } });
                } catch (e) {
                    if (!done) { done = true; clearTimeout(t); resolve(); }
                }
            });
            await sleep(100);
        }
    }

    async function solveOneClick(oneClick, settings) {
        const { controller, viewModel: vm } = oneClick;
        const ch = callSafe(vm, 'getChallenge') || vm._challenge;
        if (!ch) throw new Error('One-Click SBC challenge not found.');
        if (callSafe(ch, 'hasExpired') === true) throw new Error('This SBC challenge has expired.');

        const scoreReq = Number(ch.scoreRequirement) || 0;
        const submittedScore = Number(ch.submittedScore) || 0;
        const remainingScore = Math.max(0, scoreReq - submittedScore);
        if (scoreReq > 0 && remainingScore === 0) {
            throw new Error('Points requirement is already fulfilled.');
        }
        if (!(await checkPaceWarning())) {
            setStatus('Paused to avoid softban.');
            return;
        }

        const view = callSafe(controller, 'getView');
        if (!settings.keepSquad) {
            callSafe(vm, 'clearSelection');
            if (view && typeof view.setItemSelected === 'function') {
                for (const it of (callSafe(vm, 'getCurrentPageItems') || [])) {
                    callSafe(view, 'setItemSelected', it, false);
                }
            }
            callSafe(controller, '_refreshSelectionControls');
        }

        const limit = Number(callSafe(vm, 'getSelectionLimit')) || 30;
        const alreadySelected = Number(callSafe(vm, 'getSelectedCount')) || 0;
        const needCount = Math.max(0, limit - alreadySelected);
        if (needCount === 0) {
            throw new Error(`Selection limit reached (${limit}/${limit}). Click Review Selection or uncheck "Keep squad players".`);
        }

        const S = eaServices();
        const locked = getLocked();
        const activeIds = settings.excludeActiveSquad ? await getActiveSquadIds(false) : new Set();

        const getCandidates = () => {
            const list = [];
            const entities = vm._itemEntityMap ? Array.from(vm._itemEntityMap.values()) : [];
            for (const it of entities) {
                if (!it || it.id == null) continue;
                const tab = vm._itemTabMap?.get(it.id) ?? vm._itemTabMap?.get(Number(it.id)) ?? 'club';
                const p = normalizeItem(it, tab === 'storage', tab);
                if (!p) continue;
                if (locked.has(p.id) || isRecentlySubmitted(p.id)) continue;
                if (callSafe(vm, 'isItemSelected', it) === true) continue;
                if (callSafe(vm, 'isItemSelectable', it) === false) continue;
                if (settings.excludeActiveSquad && (activeIds.has(p.id) || callSafe(S?.SBC, 'isItemInSquad', Number(p.id)) === true)) continue;
                if (p.isLoan || p.isEvo || p.isConcept) continue;
                if (settings.protectIconsHeroes && (p.isIcon || p.isHero)) continue;
                if (settings.protectTotw && p.isTotw) continue;
                if (p.rating < settings.minRating || p.rating > settings.maxRating) continue;
                if (!settings.allowSpecials && p.isSpecial) continue;
                if (settings.untradeableOnly && !p.untradeable) continue;
                const pts = Number(vm._itemScoreMap?.get(it.id) ?? vm._itemScoreMap?.get(Number(it.id)) ?? it.sbsScore) || 0;
                if (pts <= 0) continue;
                p.sbsScore = pts;
                list.push(p);
            }
            return list.sort((a, b) => playerCost(a, settings) - playerCost(b, settings));
        };

        const isAsc = callSafe(vm, 'getSortDirection') !== 'desc';
        const hasEnoughCandidates = () => {
            if (!isAsc) return false;
            const cands = getCandidates();
            if (cands.length >= needCount) {
                if (scoreReq <= 0) return true;
                // Check if top candidates can already cover remainingScore (or we hit limit)
                const curSelScore = Number(callSafe(vm, 'getSelectedScore')) || 0;
                let sum = curSelScore;
                for (let i = 0; i < Math.min(cands.length, needCount); i++) sum += cands[i].sbsScore;
                if (sum >= remainingScore || cands.length >= needCount * 2) return true;
            }
            return false;
        };

        const TAB_CLUB = W.OneClickSBCWorkAreaTab?.CLUB || 'club';
        const TAB_STORAGE = W.OneClickSBCWorkAreaTab?.STORAGE || 'storage';
        const origTab = callSafe(vm, 'getActiveTab') || TAB_CLUB;
        const tabOrder = settings.storageFirst ? [TAB_STORAGE, TAB_CLUB] : [TAB_CLUB, TAB_STORAGE];

        for (const tab of tabOrder) {
            if (hasEnoughCandidates()) break;
            await fetchOneClickTabBatches(vm, tab, hasEnoughCandidates);
        }

        if (callSafe(vm, 'getActiveTab') !== origTab) {
            callSafe(vm, 'setActiveTab', origTab);
            await sleep(100);
            await waitVmIdle(vm);
        }

        const cands = getCandidates();
        if (!cands.length) {
            throw new Error('No eligible players found matching your filters (check Rating range or protections).');
        }

        let batchScore = Number(callSafe(vm, 'getSelectedScore')) || 0;
        let added = 0;
        for (const p of cands) {
            if (callSafe(vm, 'getSelectedCount') >= limit) break;
            if (scoreReq > 0 && batchScore >= remainingScore) break;
            if (callSafe(vm, 'selectItem', p.item)) {
                batchScore += p.sbsScore;
                added++;
            }
        }

        if (!added && !alreadySelected) {
            throw new Error('Could not select any players for this One-Click SBC.');
        }

        callSafe(controller, '_refreshCurrentPage');
        const curView = callSafe(controller, 'getView');
        if (curView && typeof curView.setItemSelected === 'function') {
            for (const it of (callSafe(vm, 'getCurrentPageItems') || [])) {
                callSafe(curView, 'setItemSelected', it, !!callSafe(vm, 'isItemSelected', it));
            }
        }
        callSafe(controller, '_refreshSelectionControls');

        const selectedScore = Number(callSafe(vm, 'getSelectedScore')) || 0;
        const selectedCount = Number(callSafe(vm, 'getSelectedCount')) || 0;
        const totalAfter = submittedScore + selectedScore;
        setStatus(`Selected ${selectedCount} players (+${selectedScore.toLocaleString()} pts → ${totalAfter.toLocaleString()}/${scoreReq.toLocaleString()}). Click Review Selection.`);
    }

    // ---------------------------------------------------------------------
    // Main action
    // ---------------------------------------------------------------------
    let busy = false;
    async function autoSolve() {
        if (busy) return;
        busy = true;
        const btn = document.getElementById('fcs-solve');
        if (btn) btn.disabled = true;
        try {
            const S = eaServices();
            if (!S || !S.SBC) {
                throw new Error(`EA services not ready (W.services:${!!W?.services} win:${!!window?.services} appMain:${!!getAppMain()}). Check @grant none in Tampermonkey or click Diagnose.`);
            }
            const found = findActiveChallenge();
            if (!found) {
                const oneClick = findActiveOneClick();
                if (oneClick) {
                    await solveOneClick(oneClick, getSettings());
                    return;
                }
                throw new Error('Open an SBC challenge first.');
            }
            if (callSafe(found.challenge, 'hasExpired') === true) throw new Error('This SBC challenge has expired.');
            if (!(await checkPaceWarning())) {
                setStatus('Paused to avoid softban.');
                return;
            }
            if (!(await ensureChallengeLoaded(found.challenge))) throw new Error('Could not load the challenge squad.');

            setStatus('Solving...');
            let result = await solve(found.challenge, getSettings(), e => setStatus(`Solving... ${e.met}/${e.total} reqs, ${e.rating} OVR, ${e.chem} chem`));

            if (!result.ok) {
                const b = result.best;
                throw new Error(`No valid squad found from your club (best ${b.met}/${b.total} reqs, ${b.rating} OVR, ${b.chem} chem). Try allowing specials/tradeables or widen the rating range.`);
            }

            setStatus('Saving squad...');
            let res = await commit(found.challenge, found.controller, result.slots);

            // Auto-recover once on HTTP 400 / 404 (common on repeatable SBCs when itemRepo or challenge state is stale)
            const errStatus = Number(res?.status);
            if (res && !res.success && !res.softban && (errStatus === 400 || errStatus === 404)) {
                setStatus(`EA returned ${errStatus} — refreshing club & repeatable SBC...`);
                await loadPlayers(true);
                await getActiveSquadIds(true);
                if (typeof S.SBC.loadChallenge === 'function') {
                    const reloaded = await fromObservable(S.SBC.loadChallenge(found.challenge));
                    try { if (reloaded && reloaded.success && reloaded.data) Object.assign(found.challenge, reloaded.data); } catch (e) { /* ignore */ }
                }
                result = await solve(found.challenge, getSettings(), e => setStatus(`Re-solving... ${e.met}/${e.total} reqs, ${e.rating} OVR, ${e.chem} chem`));
                if (result.ok) {
                    setStatus('Saving refreshed squad...');
                    res = await commit(found.challenge, found.controller, result.slots);
                }
            }

            if (res && res.softban) {
                const code = res.status ?? res.error?.code ?? 'rate-limit';
                setStatus(`EA rate-limit detected (HTTP ${code}). Stop solving for a bit!`, true);
                await showDialog({
                    title: 'EA Softban / Rate-Limit Detected',
                    message: `EA returned status <b>${code}</b>. Stop submitting SBCs on the Web App for 30–60 minutes (or switch to console/companion app) so your softban doesn't get extended.`,
                    confirmText: 'Got it',
                });
            } else if (res && res.success) {
                recordSolve();
                setStatus(`Done: ${result.best.rating} OVR, ${result.best.chem} chem. Review and press Submit.`);
            } else {
                setStatus(`Players placed but EA save failed (status ${res ? res.status : 'timeout'}). Click Refresh or leave & re-open the SBC.`, true);
            }
        } catch (e) {
            console.error(TAG, e);
            setStatus(String(e && e.message || e), true);
        } finally {
            busy = false;
            if (btn) btn.disabled = false;
        }
    }

    // ---------------------------------------------------------------------
    // UI: injected into the SBC sidebar (never covers Submit)
    // ---------------------------------------------------------------------
    function findSidebarAnchor() {
        // Prefer EA's own sidebar buttons, then FUTGenie/Paletools ones. Ignore buttons inside popup modals.
        const order = [/^Exchange Players/i, /^Review Selection/i, /^Auto Complete/i, /^Use Squad Builder/i];
        const els = Array.from(document.querySelectorAll('button, .btn-standard, [role="button"]'))
            .filter(b => b.offsetParent !== null && !b.closest('[role="dialog"], .ut-modal-dialog, #fcs-modal, #fcs-lock-modal'));
        for (const re of order) {
            const hit = els.find(b => re.test((b.textContent || '').trim()));
            if (hit) return hit;
        }
        return null;
    }

    function buildPanel() {
        const s = getSettings();
        const lockedCount = getLocked().size;
        const box = document.createElement('div');
        box.id = 'fcs-box';
        box.style.cssText = 'margin:8px 0;padding:8px 10px;background:rgba(15,23,42,.9);border:1px solid #38bdf8;border-radius:6px;color:#e6edf3;font-size:11px;font-family:inherit;';
        box.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:10px;color:#94a3b8;">
                <span>developed by : <strong style="color:#e2e8f0;">nazri.syahmi</strong></span>
                <span style="color:#38bdf8;font-weight:600;">v${VERSION}</span>
            </div>
            <button id="fcs-solve" style="width:100%;padding:9px;background:#0284c7;color:#fff;border:none;border-radius:4px;font-weight:700;font-size:13px;cursor:pointer;">Auto Solve (Free)</button>
            <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;">
                <label><input type="checkbox" id="fcs-storage" ${s.storageFirst ? 'checked' : ''}> Storage first</label>
                <label><input type="checkbox" id="fcs-untrade" ${s.untradeableOnly ? 'checked' : ''}> Untradeables only</label>
                <label><input type="checkbox" id="fcs-special" ${s.allowSpecials ? 'checked' : ''}> Allow specials</label>
                <label><input type="checkbox" id="fcs-protect-ih" ${s.protectIconsHeroes ? 'checked' : ''}> Protect Icons/Heroes</label>
                <label><input type="checkbox" id="fcs-protect-totw" ${s.protectTotw ? 'checked' : ''}> Protect TOTW</label>
                <label><input type="checkbox" id="fcs-active" ${s.excludeActiveSquad ? 'checked' : ''}> Exclude 1st team</label>
                <label><input type="checkbox" id="fcs-unassigned" ${s.useUnassigned ? 'checked' : ''}> Unassigned dupes</label>
                <label><input type="checkbox" id="fcs-transfer" ${s.useTransfer ? 'checked' : ''}> Transfer list dupes</label>
                <label><input type="checkbox" id="fcs-keep" ${s.keepSquad ? 'checked' : ''}> Keep squad players, fill rest</label>
            </div>
            <div style="display:flex;gap:6px;align-items:center;margin-top:6px;">
                Rating <input id="fcs-min" type="number" value="${s.minRating}" style="width:44px;"> to
                <input id="fcs-max" type="number" value="${s.maxRating}" style="width:44px;">
                <a href="#" id="fcs-lock-btn" style="margin-left:auto;color:#fbbf24;">Lock Players (${lockedCount})</a>
                <a href="#" id="fcs-refresh" style="color:#38bdf8;" title="Reload club & storage">Refresh</a>
                <a href="#" id="fcs-diag" style="color:#38bdf8;">Diagnose</a>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;gap:8px;">
                <div id="fcs-status" style="color:#94a3b8;line-height:1.3;">Ready.</div>
                <div id="fcs-pace" style="color:#64748b;white-space:nowrap;font-size:10px;"></div>
            </div>`;

        const persist = () => saveSettings({
            storageFirst: box.querySelector('#fcs-storage').checked,
            untradeableOnly: box.querySelector('#fcs-untrade').checked,
            allowSpecials: box.querySelector('#fcs-special').checked,
            protectIconsHeroes: box.querySelector('#fcs-protect-ih').checked,
            protectTotw: box.querySelector('#fcs-protect-totw').checked,
            excludeActiveSquad: box.querySelector('#fcs-active').checked,
            useUnassigned: box.querySelector('#fcs-unassigned').checked,
            useTransfer: box.querySelector('#fcs-transfer').checked,
            keepSquad: box.querySelector('#fcs-keep').checked,
            minRating: Number(box.querySelector('#fcs-min').value) || DEFAULTS.minRating,
            maxRating: Number(box.querySelector('#fcs-max').value) || DEFAULTS.maxRating,
        });
        box.querySelectorAll('input').forEach(i => i.addEventListener('change', persist));
        box.querySelector('#fcs-solve').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); autoSolve(); });
        box.querySelector('#fcs-lock-btn').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openLockManager(); });
        box.querySelector('#fcs-refresh').addEventListener('click', async e => {
            e.preventDefault(); e.stopPropagation();
            try {
                recentlySubmitted.clear();
                setStatus('Refreshing club...');
                const list = await loadPlayers(true);
                await getActiveSquadIds(true);
                setStatus(`Refreshed: ${list.length} players loaded.`);
            } catch (err) {
                setStatus(String(err?.message || err), true);
            }
        });
        box.querySelector('#fcs-diag').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); diagnose(); });
        return box;
    }

    function ensureUI() {
        const existing = document.getElementById('fcs-box');
        if (existing && document.body.contains(existing) && existing.offsetParent !== null) return;
        const anchor = findSidebarAnchor();
        if (!anchor || !anchor.parentElement) return;
        if (existing) existing.remove();
        anchor.parentElement.insertBefore(buildPanel(), anchor);
        updatePaceLabel();
        installSubmitHook();
        console.log(TAG, 'panel injected');
    }

    console.log(TAG, 'script loaded');

    let scheduled = false;
    new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; ensureUI(); }, 300);
    }).observe(document.body, { childList: true, subtree: true });

    // Handy for testing from anywhere
    W.fcSbcSolver = { autoSolve, diagnose, loadPlayers, findActiveChallenge };
})();
