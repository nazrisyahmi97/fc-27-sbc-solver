// ==UserScript==
// @name         FC SBC Solver (Club-Only)
// @namespace    fc-companion
// @version      0.3.0
// @description  One-click, club-only SBC solver for the EA FC Web App. Uses EA's own SBC services (no raw HTTP).
// @match        https://www.ea.com/ea-sports-fc/ultimate-team/web-app*
// @match        https://www.ea.com/*/ea-sports-fc/ultimate-team/web-app*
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
    const TAG = '[FC SBC Solver]';
    const LS_SETTINGS = 'fcSbcSolver.settings';
    const LS_LOCKED = 'fcSbcSolver.locked';
    const LS_HISTORY = 'fcSbcSolver.history';
    const LS_SNOOZE_UNTIL = 'fcSbcSolver.snoozeUntil';
    const SOFTBAN_CODES = new Set([426, 429, 512]);
    const WARN_HOURLY = 25;
    const WARN_DAILY = 80;

    const DEFAULTS = {
        storageFirst: true,
        untradeableOnly: false,
        allowSpecials: false,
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

    async function ensureChallengeLoaded(challenge) {
        if (challenge.squad) return true;
        const S = eaServices();
        if (!S || !S.SBC || typeof S.SBC.loadChallenge !== 'function') return false;
        const res = await fromObservable(S.SBC.loadChallenge(challenge));
        try { if (res && res.success && res.data) Object.assign(challenge, res.data); } catch (e) { /* ignore */ }
        return !!challenge.squad;
    }

    // ---------------------------------------------------------------------
    // Club + storage loading
    // ---------------------------------------------------------------------
    const clubCache = { at: 0, players: [] };

    function newPlayerCriteria(count, offset) {
        const DTO = W.UTSearchCriteriaDTO || window.UTSearchCriteriaDTO;
        const ST = W.SearchType || window.SearchType;
        const c = new DTO();
        c.type = (ST && ST.PLAYER != null) ? ST.PLAYER : 'player';
        c.count = count;
        c.offset = offset;
        return c;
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
        const evo = callSafe(it, 'isEnrolledInAcademy');

        const positions = [];
        if (it.preferredPosition != null) positions.push(it.preferredPosition);
        if (Array.isArray(it.possiblePositions)) positions.push(...it.possiblePositions);

        return {
            id: String(it.id),
            item: it,
            rating,
            rare,
            isSpecial: special != null ? !!special : rare > 1,
            untradeable: it.untradeable === true || inStorage,
            inStorage,
            source: source || (inStorage ? 'storage' : 'club'),
            isLoan: loanFn === true || (Number(it.loans) > 0),
            isEvo: evo === true,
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
        if (!force && clubCache.players.length && Date.now() - clubCache.at < 10 * 60 * 1000) {
            return clubCache.players;
        }
        const S = eaServices();
        const DTO = W.UTSearchCriteriaDTO || window.UTSearchCriteriaDTO;
        if (!S || !S.Club || typeof S.Club.search !== 'function' || !DTO) {
            throw new Error('EA club service not found (services.Club.search).');
        }

        const byId = new Map();
        const itemRepo = S.Item && S.Item.itemDao && S.Item.itemDao.itemRepo;

        // Read already-cached club & storage items first if available
        if (!force && itemRepo) {
            for (const it of collectPileItems(itemRepo.storage)) {
                const p = normalizeItem(it, true, 'storage');
                if (p) byId.set(p.id, p);
            }
            for (const it of collectPileItems(itemRepo.club)) {
                const p = normalizeItem(it, false, 'club');
                if (p) byId.set(p.id, p);
            }
        }

        // Club (paged) if cache was empty or forced
        if (force || byId.size < 20) {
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

        // SBC storage
        try {
            if (S.Item && typeof S.Item.searchStorageItems === 'function') {
                const res = await fromObservable(S.Item.searchStorageItems(newPlayerCriteria(100, 0)));
                const list = res && res.response && (res.response.items || res.response.itemData) || [];
                for (const it of list) {
                    const p = normalizeItem(it, true, 'storage');
                    if (p) byId.set(p.id, p);
                }
            }
        } catch (e) { console.warn(TAG, 'storage search failed', e); }
        try {
            const repo = eaRepositories()?.Item || itemRepo;
            const st = repo && typeof repo.getStorageItems === 'function' ? repo.getStorageItems() : null;
            if (st && typeof st[Symbol.iterator] === 'function') {
                for (const it of Array.from(st)) {
                    const p = normalizeItem(it, true, 'storage');
                    if (p) byId.set(p.id, p);
                }
            }
            if (itemRepo && itemRepo.storage) {
                for (const it of collectPileItems(itemRepo.storage)) {
                    const p = normalizeItem(it, true, 'storage');
                    if (p) byId.set(p.id, p);
                }
            }
        } catch (e) { /* ignore */ }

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

    function readRequirementHints(challenge) {
        const text = document.body.innerText || '';
        const hints = { targetRating: 0, targetChem: 0, quality: null };

        const r = text.match(/(?:Team|Squad)\s+Rating:\s*Min\.?\s*(\d+)/i);
        if (r) hints.targetRating = Number(r[1]);

        const c = text.match(/(?:Total\s+)?Chemistry(?:\s+Points)?:\s*Min\.?\s*(\d+)/i);
        if (c) hints.targetChem = Number(c[1]);

        const q = text.match(/Player Quality:\s*(Min\.?|Max\.?|Exactly)\s*(Bronze|Silver|Gold)/i);
        if (q) hints.quality = { mode: q[1].toLowerCase().replace('.', ''), tier: q[2].toLowerCase() };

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

        const reqs = challenge.eligibilityRequirements || [];
        let met = Number(callSafe(challenge, 'getNumberOfRequirementsMet'));
        if (!Number.isFinite(met)) {
            met = 0;
            for (const r of reqs) if (callSafe(challenge, 'isRequirementMet', r)) met++;
        }
        let ok = callSafe(challenge, 'meetsRequirements');
        if (typeof ok !== 'boolean') ok = met >= reqs.length;

        return {
            met,
            total: reqs.length,
            ok,
            rating: Number(callSafe(squad, 'getRating')) || 0,
            chem: Number(callSafe(squad, 'getChemistry')) || 0,
        };
    }

    // ---------------------------------------------------------------------
    // Solver
    // ---------------------------------------------------------------------
    function playerCost(p, settings) {
        let cost = p.rating * 10;
        if (p.source === 'unassigned' || p.source === 'transfer') cost -= 2500; // duplicates go first
        if (p.inStorage && settings.storageFirst) cost -= 2000;
        if (p.untradeable) cost -= 300;
        if (p.isSpecial) cost += 3000;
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
        if (settings.keepSquad) {
            slots = slots.filter(s => {
                const it = s.item || callSafe(s, 'getItem');
                if (it && it.id) { keptIds.add(String(it.id)); return false; }
                return true;
            });
            if (!slots.length) throw new Error('All slots are already filled (Keep squad players is on).');
        }
        if (!slots.length) throw new Error('No open squad slots found on this SBC.');

        const hints = readRequirementHints(challenge);
        const locked = getLocked();
        const all = await loadPlayers(false);

        // Remember the original squad so we can restore it if we fail
        const original = slots.map(s => (s.item || callSafe(s, 'getItem') || null));

        const pool = all.filter(p =>
            !locked.has(p.id) && !keptIds.has(p.id) &&
            (p.source !== 'unassigned' || settings.useUnassigned) &&
            (p.source !== 'transfer' || settings.useTransfer) &&
            !p.isLoan && !p.isEvo && !p.isConcept &&
            p.rating >= settings.minRating && p.rating <= settings.maxRating &&
            (settings.allowSpecials || !p.isSpecial) &&
            (!settings.untradeableOnly || p.untradeable) &&
            passesQuality(p, hints.quality)
        ).sort((a, b) => playerCost(a, settings) - playerCost(b, settings));

        if (pool.length < slots.length) {
            throw new Error(`Only ${pool.length} eligible players for ${slots.length} slots. Loosen the filters.`);
        }

        const totalPitchSlots = Math.max(slots.length, (callSafe(squad, 'getSlots') || []).filter(s => slotIndex(s) <= 10).length || slots.length);
        const score = (e, assign) => {
            const cost = assign.reduce((sum, p) => sum + (p ? playerCost(p, settings) : 0), 0);
            const exactR = exactSquadRating(assign, totalPitchSlots);
            return (e.ok ? 1e9 : 0) + e.met * 1e6
                - Math.max(0, hints.targetRating - exactR) * 5e4
                - Math.max(0, hints.targetChem - e.chem) * 2e4
                - cost;
        };

        // 1) Greedy start: if there's a rating target, seed around targetRating first (cost pass trims excess later)
        const used = new Set();
        const seedPool = hints.targetRating > 0
            ? [...pool].sort((a, b) => Math.abs(a.rating - hints.targetRating) - Math.abs(b.rating - hints.targetRating) || playerCost(a, settings) - playerCost(b, settings))
            : pool;
        const assign = slots.map(slot => {
            let pick = seedPool.find(p => !used.has(p.id) && fitsSlot(p, slot));
            if (!pick) pick = seedPool.find(p => !used.has(p.id));
            if (pick) used.add(pick.id);
            return pick || null;
        });

        applyAssignment(squad, slots, assign);
        let cur = evaluate(challenge, squad);
        let curScore = score(cur, assign);

        const tryMove = (i, cand) => {
            const old = assign[i];
            assign[i] = cand;
            placeSilently(squad, slots[i], cand.item);
            const e = evaluate(challenge, squad);
            const s = score(e, assign);
            if (s > curScore) {
                used.delete(old && old.id);
                used.add(cand.id);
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

                // Candidates: higher rated (if rating is still short), position-fitting, sharing league/nation/club, plus random sample
                const free = pool.filter(p => !used.has(p.id));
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
                for (const cand of [...higher, ...posMatch, ...linked, ...random]) {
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
                // Kick: swap the cheapest slot with a random free player to escape plateaus
                const free = pool.filter(p => !used.has(p.id));
                if (!free.length) break;
                const i = Math.floor(Math.random() * slots.length);
                const cand = free[Math.floor(Math.random() * Math.min(free.length, 60))];
                used.delete(assign[i] && assign[i].id);
                assign[i] = cand;
                used.add(cand.id);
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

        // 3) Cost-reduction pass: try cheaper players while staying valid
        for (let i = 0; i < slots.length && Date.now() - started < MAX_MS + 4000; i++) {
            const curP = assign[i];
            const cheaper = pool.filter(p => !used.has(p.id) && playerCost(p, settings) < playerCost(curP, settings)).slice(0, 15);
            for (const cand of cheaper) {
                assign[i] = cand;
                placeSilently(squad, slots[i], cand.item);
                const e = evaluate(challenge, squad);
                if (e.ok) {
                    used.delete(curP.id);
                    used.add(cand.id);
                    cur = e;
                    break;
                }
                assign[i] = curP;
                placeSilently(squad, slots[i], curP.item);
            }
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
        if (!res || !res.success) {
            // One retry after reloading the challenge (handles 409 conflicts)
            await sleep(1200);
            res = await fromObservable(S.SBC.saveChallenge(challenge));
            if (isSoftbanResponse(res)) {
                return { ...res, softban: true };
            }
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
            if (!found) throw new Error('Open an SBC challenge first.');
            if (callSafe(found.challenge, 'hasExpired') === true) throw new Error('This SBC challenge has expired.');
            if (!(await checkPaceWarning())) {
                setStatus('Paused to avoid softban.');
                return;
            }
            if (!(await ensureChallengeLoaded(found.challenge))) throw new Error('Could not load the challenge squad.');

            setStatus('Solving...');
            const result = await solve(found.challenge, getSettings(), e => setStatus(`Solving... ${e.met}/${e.total} reqs, ${e.rating} OVR, ${e.chem} chem`));

            if (!result.ok) {
                const b = result.best;
                throw new Error(`No valid squad found from your club (best ${b.met}/${b.total} reqs, ${b.rating} OVR, ${b.chem} chem). Try allowing specials/tradeables or widen the rating range.`);
            }

            setStatus('Saving squad...');
            const res = await commit(found.challenge, found.controller, result.slots);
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
                setStatus(`Players placed but EA save failed (status ${res ? res.status : 'timeout'}). Leave and re-open the SBC.`, true);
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
        // Prefer EA's own sidebar buttons, then FUTGenie/Paletools ones. Pick the innermost visible match.
        const order = [/^Exchange Players/i, /^Auto Complete/i, /^Use Squad Builder/i];
        const els = Array.from(document.querySelectorAll('button, .btn-standard, [role="button"]'))
            .filter(b => b.offsetParent !== null);
        for (const re of order) {
            const hit = els.find(b => re.test((b.textContent || '').trim()));
            if (hit) return hit;
        }
        return null;
    }

    function buildPanel() {
        const s = getSettings();
        const box = document.createElement('div');
        box.id = 'fcs-box';
        box.style.cssText = 'margin:8px 0;padding:8px 10px;background:rgba(15,23,42,.9);border:1px solid #38bdf8;border-radius:6px;color:#e6edf3;font-size:11px;font-family:inherit;';
        box.innerHTML = `
            <button id="fcs-solve" style="width:100%;padding:9px;background:#0284c7;color:#fff;border:none;border-radius:4px;font-weight:700;font-size:13px;cursor:pointer;">Auto Solve (Free)</button>
            <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;">
                <label><input type="checkbox" id="fcs-storage" ${s.storageFirst ? 'checked' : ''}> Storage first</label>
                <label><input type="checkbox" id="fcs-untrade" ${s.untradeableOnly ? 'checked' : ''}> Untradeables only</label>
                <label><input type="checkbox" id="fcs-special" ${s.allowSpecials ? 'checked' : ''}> Allow specials</label>
                <label><input type="checkbox" id="fcs-unassigned" ${s.useUnassigned ? 'checked' : ''}> Unassigned dupes</label>
                <label><input type="checkbox" id="fcs-transfer" ${s.useTransfer ? 'checked' : ''}> Transfer list dupes</label>
                <label><input type="checkbox" id="fcs-keep" ${s.keepSquad ? 'checked' : ''}> Keep squad players, fill rest</label>
            </div>
            <div style="display:flex;gap:6px;align-items:center;margin-top:6px;">
                Rating <input id="fcs-min" type="number" value="${s.minRating}" style="width:44px;"> to
                <input id="fcs-max" type="number" value="${s.maxRating}" style="width:44px;">
                <a href="#" id="fcs-diag" style="margin-left:auto;color:#38bdf8;">Diagnose</a>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px;gap:8px;">
                <div id="fcs-status" style="color:#94a3b8;line-height:1.3;">Ready.</div>
                <div id="fcs-pace" style="color:#64748b;white-space:nowrap;font-size:10px;"></div>
            </div>`;

        const persist = () => saveSettings({
            storageFirst: box.querySelector('#fcs-storage').checked,
            untradeableOnly: box.querySelector('#fcs-untrade').checked,
            allowSpecials: box.querySelector('#fcs-special').checked,
            useUnassigned: box.querySelector('#fcs-unassigned').checked,
            useTransfer: box.querySelector('#fcs-transfer').checked,
            keepSquad: box.querySelector('#fcs-keep').checked,
            minRating: Number(box.querySelector('#fcs-min').value) || DEFAULTS.minRating,
            maxRating: Number(box.querySelector('#fcs-max').value) || DEFAULTS.maxRating,
        });
        box.querySelectorAll('input').forEach(i => i.addEventListener('change', persist));
        box.querySelector('#fcs-solve').addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); autoSolve(); });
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
        console.log(TAG, 'panel injected');
    }

    console.log(TAG, 'script loaded v0.3.1');

    let scheduled = false;
    new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; ensureUI(); }, 300);
    }).observe(document.body, { childList: true, subtree: true });

    // Handy for testing from anywhere
    W.fcSbcSolver = { autoSolve, diagnose, loadPlayers, findActiveChallenge };
})();
