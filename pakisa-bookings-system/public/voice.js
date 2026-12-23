// Voice / quick-text booking for the Pakisa dashboard.
// Turns "please book Msiza and Happy with LR" into form selections.
// It only fills in the form. A person still checks it and taps Submit.

(function (root) {
    // Words that are never a person's name or a vehicle on their own.
    const STOP = new Set(("a an and the please book booking for with using in on at to from of is are be i we you me my our us it " +
        "can could want need like would driver drivers assistant assistants helper helpers vehicle truck bakkie car reg registration " +
        "shift depot also plus then his her their as by or hi hello hey thanks thank go going driving primary").split(" "));

    // How speech recognition often writes spoken letters.
    const LETTERS = { el: "l", ell: "l", are: "r", ar: "r", our: "r", bee: "b", be: "b", see: "c", sea: "c", dee: "d", ef: "f",
        gee: "g", aitch: "h", jay: "j", kay: "k", em: "m", en: "n", pee: "p", queue: "q", ess: "s", tee: "t", you: "u", why: "y" };

    const norm = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
    const words = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").match(/[a-z0-9]+/g) || [];

    function distance(a, b) {
        let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const row = [i];
            for (let j = 1; j <= b.length; j++) {
                row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            }
            prev = row;
        }
        return prev[b.length];
    }

    // 1 = same, 0 = nothing alike. Short words must match exactly.
    function similarity(a, b) {
        if (a === b) return 1;
        if (Math.min(a.length, b.length) < 4) return 0;
        return 1 - distance(a, b) / Math.max(a.length, b.length);
    }

    function findVehicle(tokens, vehicles) {
        const regs = vehicles.map(v => ({ v, reg: norm(v.registration) })).filter(r => r.reg);
        const joins = [];
        for (let i = 0; i < tokens.length; i++) {
            for (let n = 1; n <= 8 && i + n <= tokens.length; n++) {
                const part = tokens.slice(i, i + n);
                if (part.every(t => STOP.has(t))) continue;
                const plain = part.join("");
                const spelt = part.map(t => LETTERS[t] || t).join("");
                for (const text of new Set([plain, spelt])) {
                    if (text.length >= 2) joins.push({ text, i, n });
                }
            }
        }

        // The start of a registration: "LR", "LR48", or all of it. Longest wins.
        let best = [];
        for (const j of joins) {
            const hits = regs.filter(r => r.reg.startsWith(j.text));
            if (!hits.length) continue;
            if (!best.length || j.text.length > best[0].text.length) best = [{ ...j, hits }];
            else if (j.text.length === best[0].text.length) best.push({ ...j, hits });
        }
        if (best.length) {
            const { i, n, text } = best[0];
            const options = [...new Set(best.flatMap(b => b.hits.map(h => h.v)))];
            let end = i + n;
            // "LR 49..." when the only LR is LR48: the numbers disagree, so ask.
            const clash = end < tokens.length && /\d/.test(tokens[end]);
            if (clash) end++;
            return { said: text.toUpperCase(), options, sure: options.length === 1 && !clash, start: i, end };
        }

        // Whole registration with a letter or two misheard. The digits must agree.
        const digits = s => s.replace(/\D/g, "");
        const close = [];
        for (const j of joins) {
            if (j.text.length < 6 || !/\d/.test(j.text)) continue;
            for (const r of regs) {
                const d = distance(j.text, r.reg);
                if (d <= 2 && digits(j.text) === digits(r.reg)) close.push({ ...j, v: r.v, d });
            }
        }
        if (!close.length) return null;
        close.sort((a, b) => a.d - b.d);
        const options = [...new Set(close.map(c => c.v))];
        return { said: close[0].text.toUpperCase(), options, sure: options.length === 1, start: close[0].i, end: close[0].i + close[0].n };
    }

    function findPeople(tokens, drivers) {
        const list = drivers.map(d => {
            const first = words(d.name), last = words(d.surname);
            const full = [...first, ...last].join(""), flipped = [...last, ...first].join("");
            return { d, single: [...first, ...last, first.join(""), last.join("")], whole: [full, flipped] };
        });
        const people = [], unknown = [];
        let i = 0;
        while (i < tokens.length) {
            if (tokens[i] === null || STOP.has(tokens[i])) { i++; continue; }
            let pick = null;
            for (let n = 4; n >= 1; n--) {
                const part = tokens.slice(i, i + n);
                if (part.length < n || part.some(t => t === null || t === "and")) continue;
                const text = part.join("");
                const scored = list.map(p => ({
                    d: p.d,
                    s: Math.max(0, ...(n > 1 ? p.whole : []).concat(p.single).filter(Boolean).map(x => similarity(text, x)))
                }));
                const top = Math.max(0, ...scored.map(x => x.s));
                const need = n > 1 ? 0.82 : 0.72;
                if (top >= need && (!pick || top > pick.top + 0.1)) {
                    // An exact match only competes with other exact matches.
                    const slack = top === 1 ? 0 : 0.08;
                    pick = { top, n, said: part.join(" "), options: scored.filter(x => x.s >= top - slack).map(x => x.d) };
                }
            }
            if (!pick) { unknown.push(tokens[i]); i++; continue; }
            i += pick.n;
            const already = pick.options.length === 1 && people.some(p => p.options.length === 1 && p.options[0] === pick.options[0]);
            if (!already) people.push({ said: pick.said, options: pick.options, sure: pick.options.length === 1 });
        }
        return { people, unknown };
    }

    // The same record saved twice is one choice, not a question.
    function unique(list, key) {
        const seen = new Set();
        return list.filter(x => !seen.has(key(x)) && seen.add(key(x)));
    }

    function parseBooking(text, data) {
        const vehicles = unique(data.vehicles, v => norm(v.registration));
        const drivers = unique(data.drivers, d => [norm(d.name), norm(d.surname), norm(d.idNumber)].join("|"));
        let s = " " + words(text).join(" ") + " ";
        const take = re => { const hit = re.test(s); s = s.replace(new RegExp(re.source, "g"), " | "); return hit; };

        take(/ good (morning|evening|night|day) /);
        const fedex = take(/ (fedex|fed ex|fedx|federal express) /);
        const brima = take(/ (brima|brimer|breema|brema|bremer|prima) /);
        const night = take(/ (night|nights|tonight|evening|nightshift)( shift)? /);
        const morning = take(/ (morning|mornings|day|dayshift)( shift)? /);

        const tokens = s.trim().split(/\s+/).filter(Boolean).map(t => t === "|" ? null : t);
        const vehicleTokens = tokens.map(t => t ?? "|");
        const vehicle = findVehicle(vehicleTokens, vehicles);
        if (vehicle) for (let i = vehicle.start; i < vehicle.end; i++) tokens[i] = null;

        const { people, unknown } = findPeople(tokens, drivers);
        return {
            text,
            depot: fedex !== brima ? (fedex ? "FedEx" : "Brima") : null,
            shift: night !== morning ? (night ? "Night" : "Morning") : null,
            bothDepots: fedex && brima,
            bothShifts: night && morning,
            vehicle, people, unknown
        };
    }

    // Speech recognition offers several guesses. Keep the one that fits our lists best.
    function parseBest(texts, data) {
        const score = r => (r.vehicle ? (r.vehicle.sure ? 2 : 1) : 0) + (r.depot ? 1 : 0) + (r.shift ? 1 : 0) +
            r.people.reduce((t, p) => t + (p.sure ? 2 : 1), 0) - r.unknown.length * 0.5;
        return texts.map(t => parseBooking(t, data)).reduce((a, b) => (score(b) > score(a) ? b : a));
    }

    root.PakisaVoice = { parseBooking, parseBest };
})(typeof window === "undefined" ? globalThis : window);
