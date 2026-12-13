// SPDX-License-Identifier: AGPL-3.0-or-later
// Evaluator for the subset of OrcaSlicer's PlaceholderParser boolean expressions that preset compatibility
// conditions use (compatible_printers_condition, compatible_prints_condition): `and`/`or`/`not` (also
// `&&`/`||`/`!`), parentheses, comparisons (== != < > <= >=), regex matches (=~ /re/, !~ /re/), and operands
// that are config keys (optionally indexed, `nozzle_diameter[0]`), numbers, quoted strings and true/false.
// Anything else throws; the caller then treats the condition as Orca does on a parse error: compatible.

const TOKEN = /\s*(?:(\/(?:[^/\\]|\\.)*\/)|("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)|(=~|!~|==|!=|<=|>=|&&|\|\||[<>!()[\]])|([A-Za-z_][A-Za-z0-9_]*))/y;

function tokenize(text) {
    const tokens = [];
    let pos = 0;
    while (!/^\s*$/.test(text.slice(pos))) {
        TOKEN.lastIndex = pos;
        const m = TOKEN.exec(text);
        if (!m) throw new Error(`condition: unexpected text at ${pos}`);
        pos = TOKEN.lastIndex;
        if (m[1]) tokens.push({ kind: "regex", value: m[1].slice(1, -1) });
        else if (m[2]) tokens.push({ kind: "string", value: JSON.parse(m[2]) });
        else if (m[3]) tokens.push({ kind: "number", value: Number(m[3]) });
        else if (m[4]) tokens.push({ kind: "op", value: m[4] });
        else tokens.push({ kind: "ident", value: m[5] });
    }
    return tokens;
}

function lookup(name, index, config, extra) {
    // A key the preset chain never sets holds Orca's default; the conditions only read string keys
    // (printer_notes, print_settings_id, ...) that way, whose default is empty.
    let raw = Object.hasOwn(extra, name) ? extra[name] : (config[name] ?? "");
    if (index !== null) {
        const items = Array.isArray(raw) ? raw : String(raw).split(",");
        if (index < 0 || index >= items.length) throw new Error(`condition: ${name}[${index}] out of range`);
        raw = items[index];
    } else if (Array.isArray(raw)) raw = raw.join(";");
    return raw;
}

const numeric = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

function compare(op, a, b) {
    const na = numeric(a);
    const nb = numeric(b);
    const both = na !== null && nb !== null;
    const x = both ? na : String(a);
    const y = both ? nb : String(b);
    switch (op) {
        case "==": return both ? Math.abs(x - y) < 1e-9 : x === y;
        case "!=": return both ? Math.abs(x - y) >= 1e-9 : x !== y;
        case "<": return x < y;
        case ">": return x > y;
        case "<=": return x <= y;
        default: return x >= y;
    }
}

const truthy = (v) => (typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : v === "1" || v === "true");

/** Evaluates `text` against a flattened preset config (values as JSON-profile text) plus extra keys. */
export function evaluateCondition(text, config = {}, extra = {}) {
    const tokens = tokenize(text);
    let i = 0;
    const peek = () => tokens[i];
    const isOp = (v) => peek()?.kind === "op" && peek().value === v;
    const isWord = (v) => peek()?.kind === "ident" && peek().value === v;
    const expect = (v) => {
        if (!isOp(v)) throw new Error(`condition: expected ${v}`);
        i++;
    };

    const operand = () => {
        const t = tokens[i++];
        if (!t) throw new Error("condition: unexpected end");
        if (t.kind === "number" || t.kind === "string") return t.value;
        if (t.kind === "ident") {
            if (t.value === "true") return true;
            if (t.value === "false") return false;
            let index = null;
            if (isOp("[")) {
                i++;
                const n = tokens[i++];
                if (n?.kind !== "number" || !Number.isInteger(n.value)) throw new Error("condition: index must be an integer");
                index = n.value;
                expect("]");
            }
            return lookup(t.value, index, config, extra);
        }
        if (t.kind === "op" && t.value === "(") {
            const v = or();
            expect(")");
            return v;
        }
        throw new Error(`condition: unexpected ${t.value}`);
    };

    const comparison = () => {
        const left = operand();
        const t = peek();
        if (t?.kind !== "op") return left;
        if (t.value === "=~" || t.value === "!~") {
            i++;
            const re = tokens[i++];
            if (re?.kind !== "regex") throw new Error("condition: expected /regex/");
            // PlaceholderParser uses regex_match (the whole string), where `.` also matches newlines.
            const hit = new RegExp(`^(?:${re.value})$`, "s").test(String(left));
            return t.value === "=~" ? hit : !hit;
        }
        if (["==", "!=", "<", ">", "<=", ">="].includes(t.value)) {
            i++;
            return compare(t.value, left, operand());
        }
        return left;
    };

    const not = () => {
        if (isOp("!") || isWord("not")) {
            i++;
            return !truthy(not());
        }
        return comparison();
    };
    const and = () => {
        let v = truthy(not());
        while (isOp("&&") || isWord("and")) {
            i++;
            const r = truthy(not());
            v = v && r;
        }
        return v;
    };
    function or() {
        let v = and();
        while (isOp("||") || isWord("or")) {
            i++;
            const r = and();
            v = v || r;
        }
        return v;
    }

    const result = or();
    if (i !== tokens.length) throw new Error(`condition: unexpected ${tokens[i].value}`);
    return truthy(result);
}
