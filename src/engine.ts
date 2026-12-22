// Vim engine: a pure function from (state, view, key) to a new state, cursor and edits.
// "Paragraph" is the text between newlines; "row" is one line as it appears on screen.
// The DOM side lives in textarea.ts.

export type Mode = "insert" | "normal" | "visual" | "visual-line";

export interface Layout {
	/** Start offset of every visible row; the first is 0. */
	rows: number[];
	/** Horizontal position of an offset. */
	x(offset: number): number;
	/** Offset in `row` closest to `x`. */
	at(row: number, x: number): number;
}

export interface View {
	text: string;
	cursor: number;
	/** Lazy because measuring is slow: only row commands call it. */
	layout: () => Layout;
}

export interface Edit {
	from: number;
	to: number;
	text: string;
}

export interface VimState {
	mode: Mode;
	/** Fixed end of the visual selection. */
	anchor: number;
	/** Horizontal position j and k try to keep. */
	goalX: number | null;
	/** Keys of a half-typed command. */
	pending: string;
	find: { key: "f" | "F" | "t" | "T"; char: string } | null;
	/** "lines" is whole paragraphs; "rows" is visible rows cut from inside one. */
	register: { text: string; kind: "chars" | "rows" | "lines" };
	lastVisual: { mode: "visual" | "visual-line"; anchor: number; cursor: number } | null;
	/** Text and cursor when insert mode was entered by a command. */
	insertStart: { text: string; cursor: number } | null;
	lastChange: { keys: string[]; inserted: string } | null;
}

export interface Result {
	state: VimState;
	cursor: number;
	/** Applied in order. */
	edits: Edit[];
	effect?: { type: "undo" | "redo"; count: number } | { type: "save" };
	/** Text for the system clipboard. */
	copy?: string;
}

export const initialState = (): VimState => ({
	mode: "insert",
	anchor: 0,
	goalX: null,
	pending: "",
	find: null,
	register: { text: "", kind: "chars" },
	lastVisual: null,
	insertStart: null,
	lastChange: null,
});

// ---- Text ----

const paraStart = (t: string, i: number) => (i <= 0 ? 0 : t.lastIndexOf("\n", i - 1) + 1);
const paraEnd = (t: string, i: number) => {
	const end = t.indexOf("\n", i);
	return end < 0 ? t.length : end;
};
const isEmptyPara = (t: string, i: number) => paraStart(t, i) === i && paraEnd(t, i) === i;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
let segmented = { text: "", segments: segmenter.segment("") };

/** The grapheme covering offset `i`, which must be inside a paragraph (not on its newline). */
function grapheme(t: string, i: number) {
	const start = paraStart(t, i);
	const text = t.slice(start, paraEnd(t, i));
	if (segmented.text !== text) segmented = { text, segments: segmenter.segment(text) };
	const found = segmented.segments.containing(i - start)!;
	return { from: start + found.index, to: start + found.index + found.segment.length };
}

const next = (t: string, i: number) =>
	i >= t.length ? t.length : t[i] === "\n" ? i + 1 : grapheme(t, i).to;
const prev = (t: string, i: number) =>
	i <= 0 ? 0 : t[i - 1] === "\n" ? i - 1 : grapheme(t, i - 1).from;

/** Last cursor position in the half-open range. */
const lastIn = (t: string, from: number, to: number) => (to > from ? Math.max(from, prev(t, to)) : from);

/** Closest offset a normal-mode cursor can sit on: never past the last character of a paragraph. */
function clampCursor(t: string, i: number) {
	i = Math.max(0, Math.min(i, t.length));
	const start = paraStart(t, i);
	const end = paraEnd(t, i);
	return i >= end ? lastIn(t, start, end) : grapheme(t, i).from;
}

const firstNonBlank = (t: string, from: number, to: number) => {
	const blanks = t.slice(from, to).search(/\S/);
	return blanks < 0 ? lastIn(t, from, to) : from + blanks;
};

/** 0 blank, 1 word, 2 everything else. */
function charClass(t: string, i: number, big: boolean) {
	const char = String.fromCodePoint(t.codePointAt(i) ?? 32);
	if (/\s/.test(char)) return 0;
	return big || /[\p{L}\p{N}\p{M}_]/u.test(char) ? 1 : 2;
}

// ---- Rows ----

const rowOf = (layout: Layout, i: number) => layout.rows.findLastIndex((start) => start <= i);

/** Bounds of a visible row. `end` leaves out the newline; `trimmed` also a wrapped row's trailing spaces. */
function rowBounds(t: string, layout: Layout, row: number) {
	const from = layout.rows[row];
	const following = layout.rows[row + 1];
	if (following === undefined) return { from, end: t.length, trimmed: t.length };
	if (t[following - 1] === "\n") return { from, end: following - 1, trimmed: following - 1 };
	return { from, end: following, trimmed: from + t.slice(from, following).trimEnd().length };
}

// ---- Motions ----

interface Motion {
	to: number;
	/** The character at `to` is part of the operated text. */
	inclusive?: boolean;
	linewise?: boolean;
	/** Set by motions that keep a horizontal goal. */
	goalX?: number;
}

function wordForward(t: string, i: number, big: boolean) {
	const start = i;
	const kind = charClass(t, i, big);
	if (kind) while (i < t.length && charClass(t, i, big) === kind) i = next(t, i);
	while (i < t.length && charClass(t, i, big) === 0) {
		if (i !== start && isEmptyPara(t, i)) break;
		i = next(t, i);
	}
	return i;
}

/** End of the word at or after `i` (exclusive). */
function wordEnd(t: string, i: number, big: boolean) {
	while (i < t.length && charClass(t, i, big) === 0) i = next(t, i);
	const kind = charClass(t, i, big);
	while (i < t.length && charClass(t, i, big) === kind) i = next(t, i);
	return i;
}

function wordBack(t: string, i: number, big: boolean) {
	i = prev(t, i);
	while (i > 0 && charClass(t, i, big) === 0) {
		if (isEmptyPara(t, i)) return i;
		i = prev(t, i);
	}
	const kind = charClass(t, i, big);
	while (i > 0 && charClass(t, prev(t, i), big) === kind) i = prev(t, i);
	return i;
}

function wordEndBack(t: string, i: number, big: boolean) {
	const kind = charClass(t, i, big);
	if (kind) while (i > 0 && charClass(t, i, big) === kind) i = prev(t, i);
	else i = prev(t, i);
	while (i > 0 && charClass(t, i, big) === 0 && !isEmptyPara(t, i)) i = prev(t, i);
	return i;
}

/** Offsets where a sentence, or an empty line that separates paragraphs, begins. */
function sentenceStarts(t: string) {
	const starts: number[] = [];
	const boundary = /[.!?][)\]"'”’]*(?=\s|$)[^\S\n]*(?:\n(?!\n))?[^\S\n]*|\n(?=\n)|(?<=\n)\n/g;
	for (const m of t.matchAll(boundary)) starts.push(m.index + m[0].length);
	return starts.filter((i) => i < t.length && (t[i] !== "\n" || isEmptyPara(t, i)));
}

function paragraphForward(t: string, i: number) {
	i = paraStart(t, i);
	while (i < t.length && isEmptyPara(t, i)) i++;
	while (i < t.length && !isEmptyPara(t, i)) i = Math.min(t.length, paraEnd(t, i) + 1);
	return i;
}

function paragraphBack(t: string, i: number) {
	i = paraStart(t, i);
	while (i > 0 && isEmptyPara(t, i)) i = paraStart(t, i - 1);
	while (i > 0 && !isEmptyPara(t, i)) i = paraStart(t, i - 1);
	return i;
}

function findChar(
	t: string, from: number, { key, char }: NonNullable<VimState["find"]>, count: number, repeated: boolean,
): Motion | null {
	const forward = key === "f" || key === "t";
	const till = key === "t" || key === "T";
	const start = paraStart(t, from);
	const end = paraEnd(t, from);
	const step = (i: number) => (forward ? next(t, i) : i > start ? prev(t, i) : -1);
	const inside = (i: number) => i >= start && i < end;
	let i = from;
	// Repeating t or T would otherwise stop at the character it is already next to.
	if (repeated && till && inside(step(i))) i = step(i);
	while (count > 0) {
		i = step(i);
		if (!inside(i)) return null;
		if (t.slice(i, next(t, i)) === char) count--;
	}
	if (till) i = forward ? prev(t, i) : next(t, i);
	return { to: i, inclusive: forward };
}

const flipFind = { f: "F", F: "f", t: "T", T: "t" } as const;

function repeat(times: number, i: number, step: (i: number) => number) {
	for (; times > 0; times--) {
		const to = step(i);
		if (to === i) break;
		i = to;
	}
	return i;
}

/** Where `keys` leads from `from`. Null means it failed; undefined means `keys` is not a motion. */
function motion(
	view: View, from: number, keys: string, given: number | null, state: VimState,
): Motion | null | undefined {
	const t = view.text;
	const count = given ?? 1;
	const start = paraStart(t, from);
	const end = paraEnd(t, from);

	if (/^[fFtT]./su.test(keys)) {
		const find = { key: keys[0] as "f", char: keys.slice(1) };
		return findChar(t, from, find, count, false);
	}

	switch (keys) {
		case "h":
			return from > start ? { to: repeat(count, from, (i) => (i > start ? prev(t, i) : i)) } : null;
		case "l":
			return from < end ? { to: repeat(count, from, (i) => (i < end ? next(t, i) : i)) } : null;
		case "w":
		case "W":
			return { to: repeat(count, from, (i) => wordForward(t, i, keys === "W")) };
		case "b":
		case "B":
			return from > 0 ? { to: repeat(count, from, (i) => wordBack(t, i, keys === "B")) } : null;
		case "e":
		case "E":
			return {
				to: repeat(count, from, (i) => {
					const wordStop = wordEnd(t, next(t, i), keys === "E");
					return isEmptyPara(t, wordStop) ? wordStop : prev(t, wordStop);
				}),
				inclusive: true,
			};
		case "ge":
		case "gE":
			return from > 0
				? { to: repeat(count, from, (i) => wordEndBack(t, i, keys === "gE")), inclusive: true }
				: null;
		case "(": {
			const starts = [0, ...sentenceStarts(t)];
			return from > 0 ? { to: repeat(count, from, (i) => starts.findLast((s) => s < i) ?? i) } : null;
		}
		case ")": {
			const starts = [...sentenceStarts(t), t.length];
			return from < t.length ? { to: repeat(count, from, (i) => starts.find((s) => s > i) ?? i) } : null;
		}
		case "{":
			return from > 0 ? { to: repeat(count, from, (i) => paragraphBack(t, i)) } : null;
		case "}":
			return from < t.length ? { to: repeat(count, from, (i) => paragraphForward(t, i)) } : null;
		case ";":
		case ",": {
			if (!state.find) return null;
			const { key, char } = state.find;
			return findChar(t, from, { key: keys === ";" ? key : flipFind[key], char }, count, true);
		}
	}

	if (!["j", "k", "0", "^", "$", "gg", "G"].includes(keys)) return undefined;

	const layout = view.layout();
	const lastRow = layout.rows.length - 1;
	const row = rowOf(layout, from);
	const bounds = rowBounds(t, layout, row);
	switch (keys) {
		case "0":
			return { to: bounds.from };
		case "^":
			return { to: firstNonBlank(t, bounds.from, bounds.end) };
		case "$": {
			const target = rowBounds(t, layout, Math.min(lastRow, row + count - 1));
			return { to: lastIn(t, target.from, target.trimmed), inclusive: true, goalX: Infinity };
		}
		case "j":
		case "k": {
			const target = Math.max(0, Math.min(lastRow, row + (keys === "j" ? count : -count)));
			if (target === row) return null;
			const goalX = state.goalX ?? layout.x(from);
			const b = rowBounds(t, layout, target);
			const last = lastIn(t, b.from, goalX === Infinity ? b.trimmed : b.end);
			const to = goalX === Infinity ? last : Math.min(last, Math.max(b.from, layout.at(target, goalX)));
			return { to: clampCursor(t, to), linewise: true, goalX };
		}
		default: {
			const wanted = given === null ? (keys === "G" ? lastRow : 0) : given - 1;
			const b = rowBounds(t, layout, Math.min(lastRow, wanted));
			return { to: firstNonBlank(t, b.from, b.end), linewise: true };
		}
	}
}

// ---- Operated text ----

type Operator = "d" | "c" | "y" | "gu" | "gU";

interface Span {
	from: number;
	to: number;
	/** Like `to`, but before a wrapped row's trailing spaces. */
	trimmed: number;
	kind: "chars" | "rows" | "lines";
	/** Yanking or changing the case of this leaves the cursor where it is. */
	keepCursor?: boolean;
}

const chars = (from: number, to: number): Span => ({ from, to, trimmed: to, kind: "chars" });

/** Visible rows; "lines" only when they cover whole paragraphs. */
function rowRange(view: View, firstRow: number, lastRow: number): Span {
	const t = view.text;
	const layout = view.layout();
	const { from } = rowBounds(t, layout, Math.max(0, firstRow));
	const { end, trimmed } = rowBounds(t, layout, Math.min(layout.rows.length - 1, lastRow));
	const whole = from === paraStart(t, from) && end === paraEnd(t, end);
	return { from, to: end, trimmed, kind: whole ? "lines" : "rows" };
}

/** The newline to leave behind when rows from the middle of one paragraph to the middle of another go. */
const seam = (t: string, { from, to, kind }: Span) =>
	kind === "rows" && from !== paraStart(t, from) && to !== paraEnd(t, to) && t.slice(from, to).includes("\n")
		? "\n"
		: "";

const rowsBetween = (view: View, a: number, b: number) =>
	rowRange(view, rowOf(view.layout(), Math.min(a, b)), rowOf(view.layout(), Math.max(a, b)));

/** Text from the cursor to the end of its row, or of the row `count - 1` below. */
function rowTail(view: View, op: Operator, cursor: number, count: number): Span {
	const t = view.text;
	const layout = view.layout();
	const row = Math.min(layout.rows.length - 1, rowOf(layout, cursor) + count - 1);
	const { end, trimmed } = rowBounds(t, layout, row);
	// Taking the trailing spaces too avoids leaving two spaces in a row.
	const takeSpaces = op === "d" && (cursor >= trimmed || t[cursor - 1] === " ");
	return chars(cursor, takeSpaces ? end : Math.max(cursor, trimmed));
}

/** The text an operator covers, or null when the command fails. */
function operand(
	view: View, op: Operator, cursor: number, keys: string, count: number | null, state: VimState,
): Span | null {
	const t = view.text;
	const times = count ?? 1;
	if (keys === op || (op[0] === "g" && keys === op[1])) {
		const row = rowOf(view.layout(), cursor);
		return { ...rowRange(view, row, row + times - 1), keepCursor: op === "y" };
	}
	if (/^[ia]./su.test(keys)) return textObject(view, cursor, keys, times);
	if (keys === "$") return rowTail(view, op, cursor, times);
	if (keys === "w" || keys === "W") {
		const big = keys === "W";
		// cw keeps the space after the word.
		if (op === "c" && charClass(t, cursor, big))
			return chars(cursor, repeat(times, cursor, (i) => wordEnd(t, i, big)));
		// The last w never reaches into the next paragraph.
		const last = repeat(times - 1, cursor, (i) => wordForward(t, i, big));
		const to = wordForward(t, last, big);
		return chars(cursor, t.slice(last, to).includes("\n") ? paraEnd(t, last) : to);
	}

	const moved = motion(view, cursor, keys, count, state);
	if (!moved) return null;
	if (moved.linewise)
		return { ...rowsBetween(view, cursor, moved.to), keepCursor: moved.to >= cursor };
	const from = Math.min(cursor, moved.to);
	const to = Math.max(cursor, moved.to);
	if (moved.inclusive) return chars(from, t[to] === "\n" ? to : next(t, to));
	// Stopping at the start of a later paragraph means the end of the one before (:help exclusive).
	if (to > from && to === paraStart(t, to)) {
		const wholeStart = t.slice(paraStart(t, from), from).trim() === "";
		return wholeStart ? rowsBetween(view, from, to - 1) : chars(from, to - 1);
	}
	return chars(from, to);
}

/** The run of blanks, word characters or punctuation around `i`, inside its paragraph. */
function classRun(t: string, i: number, big: boolean) {
	const start = paraStart(t, i);
	const end = paraEnd(t, i);
	const kind = charClass(t, i, big);
	let from = i;
	let to = i;
	while (from > start && charClass(t, prev(t, from), big) === kind) from = prev(t, from);
	while (to < end && charClass(t, to, big) === kind) to = next(t, to);
	return { from, to, blank: kind === 0 };
}

function wordObject(t: string, cursor: number, around: boolean, big: boolean, count: number): Span | null {
	const start = paraStart(t, cursor);
	const end = paraEnd(t, cursor);
	if (start === end) return null;
	const first = classRun(t, cursor, big);
	let { from, to } = first;
	// iw counts blanks and words alike; aw counts a word together with the blanks beside it.
	for (let left = around ? count * 2 - 1 : count - 1; left > 0 && to < end; left--) {
		const run = classRun(t, to, big);
		// "aw" on the last word before punctuation has no blanks to add.
		if (around && left % 2 === 1 && !first.blank && !run.blank) continue;
		to = run.to;
	}
	if (around && !first.blank && !/\s/.test(t[to - 1])) {
		while (from > start && charClass(t, prev(t, from), big) === 0) from = prev(t, from);
		if (from === start) from = first.from;
	}
	return chars(from, to);
}

function sentenceObject(t: string, cursor: number, around: boolean, count: number): Span | null {
	if (isEmptyPara(t, cursor)) return null;
	const starts = [0, ...sentenceStarts(t)];
	const after = (i: number) => starts.find((s) => s > i) ?? t.length;
	let from = starts.findLast((s) => s <= cursor)!;
	const to = repeat(count, from, after);
	const bodyEnd = from + t.slice(from, to).trimEnd().length;
	if (cursor >= bodyEnd) return chars(bodyEnd, to); // on the blanks between sentences
	if (!around) return chars(from, bodyEnd);
	if (bodyEnd === to) from = Math.max(paraStart(t, from), t.slice(0, from).trimEnd().length);
	return chars(from, to);
}

/** A block of paragraphs that all have text, or are all blank; "ap" adds the blank ones after it. */
function paragraphObject(t: string, cursor: number, around: boolean, count: number): Span {
	const blankAt = (i: number) => t.slice(paraStart(t, i), paraEnd(t, i)).trim() === "";
	let from = paraStart(t, cursor);
	let to = paraEnd(t, cursor);
	const growDown = () => {
		const blank = blankAt(to);
		while (to < t.length && blankAt(to + 1) === blank) to = paraEnd(t, to + 1);
	};
	const growUp = () => {
		const blank = blankAt(from);
		while (from > 0 && blankAt(from - 1) === blank) from = paraStart(t, from - 1);
	};
	growUp();
	growDown();
	for (let left = around ? count * 2 - 1 : count - 1; left > 0; left--) {
		if (to < t.length) {
			to = paraEnd(t, to + 1);
			growDown();
		} else if (around && left === 1 && from > 0 && !blankAt(cursor)) {
			from = paraStart(t, from - 1);
			growUp();
		}
	}
	return { from, to, trimmed: to, kind: "lines" };
}

/** Quotes pair up from the start of the paragraph, as in vim. */
function quoteObject(t: string, cursor: number, around: boolean, quote: string): Span | null {
	const start = paraStart(t, cursor);
	const end = paraEnd(t, cursor);
	let open = t.indexOf(quote, start);
	while (open >= 0 && open < end) {
		const close = t.indexOf(quote, open + 1);
		if (close < 0 || close >= end) return null;
		if (cursor <= close) {
			if (!around) return chars(open + 1, close);
			const blanks = /^\s*/.exec(t.slice(close + 1, end))![0].length;
			const before = blanks ? open : Math.max(start, start + t.slice(start, open).trimEnd().length);
			return chars(before, close + 1 + blanks);
		}
		open = t.indexOf(quote, close + 1);
	}
	return null;
}

function parenObject(t: string, cursor: number, around: boolean): Span | null {
	const closing = (open: number) => {
		let depth = 0;
		for (let i = open; i < t.length; i++) {
			if (t[i] === "(") depth++;
			else if (t[i] === ")" && --depth === 0) return i;
		}
		return -1;
	};
	let open = t[cursor] === "(" ? cursor : -1;
	for (let i = cursor - 1, depth = 0; open < 0 && i >= 0; i--) {
		if (t[i] === ")") depth++;
		else if (t[i] === "(" && depth-- === 0) open = i;
	}
	let close = open < 0 ? -1 : closing(open);
	if (close < 0) {
		// Not inside a pair: use the next one in the paragraph.
		open = t.slice(0, paraEnd(t, cursor)).indexOf("(", cursor);
		close = open < 0 ? -1 : closing(open);
		if (close < 0) return null;
	}
	return around ? chars(open, close + 1) : chars(open + 1, close);
}

function textObject(view: View, cursor: number, keys: string, count: number): Span | null {
	const t = view.text;
	const around = keys[0] === "a";
	const kind = keys.slice(1);
	switch (kind) {
		case "w":
		case "W":
			return wordObject(t, cursor, around, kind === "W", count);
		case "s":
			return sentenceObject(t, cursor, around, count);
		case "p":
			return paragraphObject(t, cursor, around, count);
		case '"':
		case "'":
			return quoteObject(t, cursor, around, kind);
		case "(":
		case ")":
			return parenObject(t, cursor, around);
	}
	return null;
}

// ---- Selection ----

function selectedSpan(state: VimState, view: View, cursor: number): Span {
	const t = view.text;
	if (state.mode === "visual-line") return rowsBetween(view, state.anchor, cursor);
	return chars(Math.min(state.anchor, cursor), next(t, Math.max(state.anchor, cursor)));
}

/** The range to show as selected, half-open. In normal and insert mode it is just the cursor. */
export function selectionRange(state: VimState, view: View): [number, number] {
	if (state.mode === "normal" || state.mode === "insert") return [view.cursor, view.cursor];
	const { from, to } = selectedSpan(state, view, view.cursor);
	return [from, to];
}

// ---- Commands ----

const applyEdits = (t: string, edits: Edit[]) =>
	edits.reduce((text, e) => text.slice(0, e.from) + e.text + text.slice(e.to), t);

/** Every way a command can end. Each clears the half-typed keys. */
function outcomes(state: VimState, view: View, cursor: number) {
	const settle = (changes: Partial<VimState> = {}, to = cursor, edits: Edit[] = []): Result => ({
		state: { ...state, pending: "", goalX: null, ...changes }, cursor: to, edits,
	});
	return {
		settle,
		/** Edit and stay in, or return to, normal mode. */
		edit: (edits: Edit[], to: number, changes: Partial<VimState> = {}) =>
			settle({ mode: "normal", ...changes }, clampCursor(applyEdits(view.text, edits), to), edits),
		/** Edit, then type. */
		insert: (edits: Edit[], to: number, changes: Partial<VimState> = {}) => {
			const insertStart = { text: applyEdits(view.text, edits), cursor: to };
			return settle({ mode: "insert", ...changes, insertStart }, to, edits);
		},
	};
}

function operate(
	op: Operator, span: Span, state: VimState, view: View, cursor: number, changes: Partial<VimState> = {},
): Result {
	const t = view.text;
	const { edit, insert } = outcomes(state, view, cursor);
	const { from, to, kind } = span;
	const text = t.slice(from, to);
	if (op === "gu" || op === "gU") {
		const cased = op === "gu" ? text.toLowerCase() : text.toUpperCase();
		return edit(cased === text ? [] : [{ from, to, text: cased }], span.keepCursor ? cursor : from, changes);
	}
	if (kind !== "chars" || text) changes = { ...changes, register: { text, kind } };

	if (op === "y") {
		return { ...edit([], span.keepCursor ? cursor : from, changes), ...(text && { copy: text }) };
	}
	if (op === "c") {
		const kept = seam(t, span);
		const end = kind === "chars" || kept ? to : span.trimmed;
		return insert(end > from ? [{ from, to: end, text: kept }] : [], from, changes);
	}
	if (kind !== "lines") {
		const kept = seam(t, span);
		return edit(to > from ? [{ from, to, text: kept }] : [], from + kept.length, changes);
	}
	if (to < t.length) return edit([{ from, to: to + 1, text: "" }], blankSkip(t, from, to + 1), changes);
	if (from === 0) return edit(t ? [{ from, to, text: "" }] : [], 0, changes);
	// The last paragraph goes with the newline before it; the cursor moves to the row above.
	const above = rowRange(view, rowOf(view.layout(), from - 1), rowOf(view.layout(), from - 1));
	return edit([{ from: from - 1, to, text: "" }], firstNonBlank(t, above.from, above.to), changes);
}

/** Where the first non-blank of the paragraph after `removedTo` ends up once `from..removedTo` is gone. */
const blankSkip = (t: string, from: number, removedTo: number) =>
	from + firstNonBlank(t, removedTo, paraEnd(t, removedTo)) - removedTo;

function toggleCase(text: string) {
	return Array.from(text, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
}

const replaceEach = (text: string, char: string) =>
	Array.from(segmenter.segment(text), ({ segment }) => (segment === "\n" ? "\n" : char)).join("");

/** Join the paragraphs that touch `from..to`, and at least one more, with single spaces. */
function join(state: VimState, view: View, cursor: number, from: number, extra: number, to: number, changes = {}): Result {
	const t = view.text;
	const { settle, edit } = outcomes(state, view, cursor);
	const first = paraEnd(t, from);
	let end = Math.max(first, paraEnd(t, to));
	for (let i = end > first ? 0 : extra; i > 0 && end < t.length; i--) end = paraEnd(t, end + 1);
	if (end === first) return settle();
	let joined = t.slice(paraStart(t, from), first);
	let seam = 0;
	for (const line of t.slice(first + 1, end).split("\n")) {
		const text = line.trimStart();
		seam = joined.length;
		joined += (text && joined && !/\s$/.test(joined) && text[0] !== ")" ? " " : "") + text;
	}
	const start = paraStart(t, from);
	return edit([{ from: first, to: end, text: joined.slice(first - start) }], start + seam, changes);
}

function paste(state: VimState, view: View, cursor: number, before: boolean, count: number): Result {
	const t = view.text;
	const { settle, edit } = outcomes(state, view, cursor);
	const { text, kind } = state.register;
	if (kind === "chars") {
		if (!text) return settle();
		const at = before || cursor === paraEnd(t, cursor) ? cursor : next(t, cursor);
		const pasted = text.repeat(count);
		const edits = [{ from: at, to: at, text: pasted }];
		const end = at + pasted.length;
		return edit(edits, pasted.includes("\n") ? at : prev(applyEdits(t, edits), end));
	}
	if (kind === "lines") {
		const pasted = Array(count).fill(text).join("\n");
		const at = before ? paraStart(t, cursor) : paraEnd(t, cursor);
		const start = before ? at : at + 1;
		const indent = firstNonBlank(text, 0, paraEnd(text, 0));
		return edit([{ from: at, to: at, text: before ? pasted + "\n" : "\n" + pasted }], start + indent);
	}
	const layout = view.layout();
	const row = rowOf(layout, cursor);
	const bounds = rowBounds(t, layout, row);
	const at = before ? bounds.from : bounds.end;
	const glue = (left: string, right: string) => (/\S$/.test(left) && /^\S/.test(right) ? " " : "");
	let pasted = text;
	for (let i = 1; i < count; i++) pasted += glue(pasted, text) + text;
	const lead = glue(t.slice(0, at), pasted);
	pasted = lead + pasted + glue(pasted, t.slice(at));
	return edit([{ from: at, to: at, text: pasted }], at + lead.length);
}

function visualCommand(
	state: VimState, view: View, cursor: number, keys: string, count: number | null,
): Result | undefined {
	const t = view.text;
	const { settle, edit } = outcomes(state, view, cursor);
	const mode = state.mode as "visual" | "visual-line";
	const leave = { lastVisual: { mode, anchor: state.anchor, cursor } };

	if (keys === "v" || keys === "V") {
		const wanted = keys === "v" ? "visual" : "visual-line";
		return wanted === mode ? settle({ mode: "normal", ...leave }, clampCursor(t, cursor)) : settle({ mode: wanted });
	}
	if (/^[ia]./su.test(keys)) {
		const back = cursor < state.anchor;
		const extend = cursor > state.anchor;
		const at = back ? prev(t, cursor) : extend ? next(t, cursor) : cursor;
		const object = textObject(view, at, keys, count ?? 1);
		if (!object || object.to === object.from) return settle();
		const last = lastIn(t, object.from, object.to);
		return settle(
			{ mode: object.kind === "chars" ? "visual" : "visual-line", ...(!back && !extend && { anchor: object.from }) },
			back ? object.from : last,
		);
	}

	const span = selectedSpan(state, view, cursor);
	const selected = t.slice(span.from, span.to);
	const replace = (text: string) =>
		edit(text === selected ? [] : [{ from: span.from, to: span.to, text }], span.from, leave);
	if (/^r./su.test(keys)) return replace(replaceEach(selected, keys.slice(1)));
	switch (keys) {
		case "d":
		case "x":
			return operate("d", span, state, view, cursor, leave);
		case "c":
		case "s":
			return operate("c", span, state, view, cursor, leave);
		case "y":
			return operate("y", span, state, view, cursor, leave);
		case "u":
		case "U":
			return operate(keys === "u" ? "gu" : "gU", span, state, view, cursor, leave);
		case "gu":
		case "gU":
			return operate(keys, span, state, view, cursor, leave);
		case "J":
			return join(state, view, cursor, span.from, 1, Math.max(state.anchor, cursor), leave);
		case "o":
			return settle({ anchor: cursor }, state.anchor);
		case "~":
			return replace(toggleCase(selected));
		case "p": {
			const { text, kind } = state.register;
			if (!text) return settle();
			// Whole paragraphs replacing part of one stay on lines of their own.
			const split = kind === "lines" && span.kind === "chars";
			const pasted = split ? `\n${text}\n` : kind === "rows" ? text.trimEnd() : text;
			const kept = seam(t, span);
			const edits = [{ from: span.from, to: kept ? span.to : span.trimmed, text: pasted + kept }];
			const inline = kind === "chars" && span.kind === "chars" && !pasted.includes("\n");
			const to = inline ? prev(applyEdits(t, edits), span.from + pasted.length) : span.from + (split ? 1 : 0);
			return edit(edits, to, { ...leave, register: { text: selected, kind: span.kind } });
		}
	}
}

function normalCommand(
	state: VimState, view: View, cursor: number, keys: string, count: number | null,
): Result | undefined {
	const t = view.text;
	const times = count ?? 1;
	const { settle, edit, insert } = outcomes(state, view, cursor);
	const start = paraStart(t, cursor);
	const end = paraEnd(t, cursor);
	const run = (op: Operator, target: string) => {
		const span = operand(view, op, cursor, target, count, state);
		return span ? operate(op, span, state, view, cursor) : settle();
	};
	/** The next `times` characters of the paragraph. */
	const ahead = () => repeat(times, cursor, (i) => (i < end ? next(t, i) : i));

	if (/^r./su.test(keys)) {
		const char = keys.slice(1);
		const to = ahead();
		if (Array.from(segmenter.segment(t.slice(cursor, to))).length < times) return settle();
		const text = char === "\n" ? "\n" : char.repeat(times);
		return edit([{ from: cursor, to, text }], cursor + text.length - (char === "\n" ? 0 : char.length));
	}
	switch (keys) {
		case "v":
		case "V":
			return settle({ mode: keys === "v" ? "visual" : "visual-line", anchor: cursor });
		case "i":
			return insert([], cursor);
		case "a":
			return insert([], cursor < end ? next(t, cursor) : cursor);
		case "I":
		case "A": {
			const layout = view.layout();
			const b = rowBounds(t, layout, rowOf(layout, cursor));
			if (keys === "A") return insert([], b.trimmed);
			const blanks = t.slice(b.from, b.end).search(/\S/);
			return insert([], blanks < 0 ? b.end : b.from + blanks);
		}
		case "o":
			return insert([{ from: end, to: end, text: "\n" }], end + 1);
		case "O":
			return insert([{ from: start, to: start, text: "\n" }], start);
		case "x":
			return run("d", "l");
		case "X":
			return run("d", "h");
		case "s":
			return cursor < end ? run("c", "l") : insert([], cursor);
		case "S":
			return run("c", "c");
		case "C":
			return run("c", "$");
		case "Y":
			return run("y", "$");
		case "D": {
			const layout = view.layout();
			const span = rowTail(view, "d", cursor, times);
			const done = operate("d", span, state, view, cursor);
			// Step back, as at the end of a paragraph, unless the whole row went.
			const stepBack = cursor > layout.rows[rowOf(layout, cursor)];
			return stepBack ? { ...done, cursor: clampCursor(applyEdits(t, done.edits), prev(t, cursor)) } : done;
		}
		case "~": {
			const to = ahead();
			if (to === cursor) return settle();
			const text = toggleCase(t.slice(cursor, to));
			return edit([{ from: cursor, to, text }], cursor + text.length);
		}
		case "p":
		case "P":
			return paste(state, view, cursor, keys === "P", times);
		case "J":
			return join(state, view, cursor, cursor, Math.max(1, times - 1), cursor);
		case "gv": {
			const last = state.lastVisual;
			if (!last) return settle();
			return settle({ mode: last.mode, anchor: clampCursor(t, last.anchor) }, clampCursor(t, last.cursor));
		}
		case "ZZ":
			return { ...settle(), effect: { type: "save" } };
		case "u":
			return { ...settle(), effect: { type: "undo", count: times } };
	}
}

// ---- Repeat ----

/** `.`: replay the last change and what was typed after it, as a single edit. */
function repeatChange(state: VimState, view: View, cursor: number, count: number | null): Result {
	const { settle } = outcomes(state, view, cursor);
	if (!state.lastChange) return settle();
	const { inserted } = state.lastChange;
	let { keys } = state.lastChange;
	if (count && keys[0] !== "v" && keys[0] !== "V") {
		const [, op = "", rest] = /^\d*(?:(gu|gU|[dcy])\d*)?(.*)$/su.exec(keys.join(""))!;
		keys = Array.from(count + op + rest);
	}

	let r = settle({ lastChange: null });
	for (const key of keys) {
		const next = press(r.state, { ...view, cursor: r.cursor }, key);
		r = { ...next, edits: [...r.edits, ...next.edits] };
	}
	const lastChange = { keys, inserted };
	if (r.state.mode !== "insert") return { ...r, state: { ...r.state, mode: "normal", lastChange } };

	const [first = { from: r.cursor, to: r.cursor, text: "" }] = r.edits;
	const at = r.cursor - first.from;
	const text = first.text.slice(0, at) + inserted + first.text.slice(at);
	const edits = text || first.to > first.from ? [{ ...first, text }] : [];
	return {
		state: { ...r.state, mode: "normal", insertStart: null, lastChange },
		cursor: stepLeft(applyEdits(view.text, edits), r.cursor + inserted.length),
		edits,
	};
}

/** Keys that select as much again as the current visual selection, or null if it spans paragraphs. */
function selectAgain(state: VimState, view: View, cursor: number) {
	if (state.mode === "visual-line") {
		const layout = view.layout();
		const rows = Math.abs(rowOf(layout, cursor) - rowOf(layout, state.anchor));
		return rows ? `V${rows}j` : "V";
	}
	const { from, to } = selectedSpan(state, view, cursor);
	const text = view.text.slice(from, to);
	if (text.includes("\n")) return null;
	const more = Array.from(segmenter.segment(text)).length - 1;
	return more > 0 ? `v${more}l` : "v";
}

/** What was typed since insert mode began, or null if it was not one insertion at the cursor. */
function typedSince(start: { text: string; cursor: number }, view: View) {
	const typed = view.text.slice(start.cursor, view.cursor);
	const expected = start.text.slice(0, start.cursor) + typed + start.text.slice(start.cursor);
	return expected === view.text ? typed : null;
}

// ---- Keys ----

const NAMED_KEYS: Record<string, string> = {
	ArrowLeft: "h", ArrowRight: "l", ArrowUp: "k", ArrowDown: "j",
	Home: "0", End: "$", " ": "l", Backspace: "h", Enter: "j", Delete: "x",
};
/** Leaving insert mode moves the cursor back onto a character. */
const stepLeft = (t: string, i: number) => (i > paraStart(t, i) ? prev(t, i) : i);

const isNamed = (key: string) => /^[\x20-\x7e]{2,}$/.test(key);

/** Keys that take the next key as a literal character. */
/** Counts above this are clamped, so a stray long number cannot freeze or crash the page. */
const MAX_COUNT = 50;

const wantsChar = (pending: string) => /[fFtTr]$/.test(pending);

export function press(state: VimState, view: View, key: string): Result {
	const t = view.text;
	if (state.mode === "insert") {
		if (key !== "Escape") return { state, cursor: view.cursor, edits: [] };
		const { insertStart } = state;
		let { lastChange } = state;
		if (insertStart && lastChange) {
			const inserted = typedSince(insertStart, view);
			// Repeating only the deletion of a cw would lose text, so forget the change instead.
			lastChange = inserted === null ? null : { ...lastChange, inserted };
		}
		return outcomes(state, view, stepLeft(t, view.cursor))
			.settle({ mode: "normal", insertStart: null, lastChange });
	}

	const visual = state.mode !== "normal";
	// A mouse selection may end on a newline, where a normal-mode cursor cannot sit.
	const cursor = visual && t[view.cursor] === "\n" ? view.cursor : clampCursor(t, view.cursor);
	const { settle } = outcomes(state, view, cursor);

	if (key === "Escape") {
		if (!visual || state.pending) return settle();
		return visualCommand(state, view, cursor, state.mode === "visual" ? "v" : "V", null)!;
	}
	if (key === "<C-r>") {
		if (visual) return settle();
		const count = Math.min(MAX_COUNT, Number(/^[1-9]\d*$/.exec(state.pending)?.[0] ?? 1));
		return { ...settle(), effect: { type: "redo", count } };
	}
	if (!wantsChar(state.pending)) key = NAMED_KEYS[key] ?? key;
	else if (key === "Enter" && state.pending.endsWith("r")) key = "\n";
	if (isNamed(key)) return settle();

	// [count] [operator [count]] keys. In visual mode an operator acts at once.
	const typed = state.pending + key;
	const [, count1, op, count2, keys] = (
		visual ? /^([1-9]\d*)?()()(.*)$/su : /^([1-9]\d*)?(?:(gu|gU|[dcy])([1-9]\d*)?)?(.*)$/su
	).exec(typed)!;
	const count = count1 || count2 ? Math.min(MAX_COUNT, Number(count1 || 1) * Number(count2 || 1)) : null;

	const incomplete = visual ? /^[gfFtTria]?$/ : op ? /^[gfFtTia]?$/ : /^[gfFtTrZ]?$/;
	if (incomplete.test(keys)) return settle({ pending: typed, goalX: state.goalX });

	if (/^[fFtT]./su.test(keys)) state = { ...state, find: { key: keys[0] as "f", char: keys.slice(1) } };

	if (keys === "." && !visual && !op) return repeatChange(state, view, cursor, count);

	/** Remember a finished command for `.` if it changed something. */
	const record = (result: Result): Result => {
		if (!result.edits.length && result.state.mode !== "insert") return result;
		const selection = visual ? selectAgain(state, view, cursor) : "";
		const lastChange = selection === null ? null : { keys: Array.from(selection + typed), inserted: "" };
		return { ...result, state: { ...result.state, lastChange } };
	};

	if (op) {
		const span = operand(view, op as Operator, cursor, keys, count, state);
		return span
			? record(operate(op as Operator, span, state, view, cursor))
			: outcomes(state, view, cursor).settle();
	}
	const moved = motion(view, cursor, keys, count, state);
	if (moved !== undefined) {
		const { settle } = outcomes(state, view, cursor);
		return moved ? settle({ goalX: moved.goalX ?? null }, clampCursor(t, moved.to)) : settle();
	}
	return record((visual ? visualCommand : normalCommand)(state, view, cursor, keys, count) ?? settle());
}
