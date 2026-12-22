import { describe, expect, it } from "vitest";
import oracleRows from "./engine.oracle.json";
import { initialState, press, selectionRange, type Layout, type Mode, type Result } from "./engine.ts";

type Row = [string, string, number, string, string, number, string];
// Recorded from Neovim 0.13: [group, text, cursor, keys, text after, cursor after, mode after].
const oracle = oracleRows as Row[];

/** Greedy wrapping at `width` columns, breaking after a space. */
function wrap(text: string, width: number): Layout {
	const rows: number[] = [];
	let offset = 0;
	for (const paragraph of text.split("\n")) {
		let start = 0;
		rows.push(offset);
		while (paragraph.length - start > width) {
			const space = paragraph.lastIndexOf(" ", start + width - 1);
			start = space >= start ? space + 1 : start + width;
			if (start >= paragraph.length) break;
			rows.push(offset + start);
		}
		offset += paragraph.length + 1;
	}
	const rowOf = (o: number) => rows.findLastIndex((start) => start <= o);
	return {
		rows,
		x: (o) => o - rows[rowOf(o)],
		at: (row, x) => Math.min(rows[row] + x, row + 1 < rows.length ? rows[row + 1] - 1 : text.length),
	};
}

const splitKeys = (keys: string) =>
	(keys.match(/<Esc>|./gsu) ?? []).map((k) => (k === "<Esc>" ? "Escape" : k));

function run(text: string, cursor: number, keys: string, width = Infinity) {
	let state = { ...initialState(), mode: "normal" as Mode };
	let last: Partial<Result> = {};
	for (const key of splitKeys(keys)) {
		if (state.mode === "insert" && key !== "Escape") {
			text = text.slice(0, cursor) + key + text.slice(cursor);
			cursor += key.length;
			continue;
		}
		const shown = text;
		const r = press(state, { text, cursor, layout: () => wrap(shown, width) }, key);
		for (const e of r.edits) text = text.slice(0, e.from) + e.text + text.slice(e.to);
		({ state, cursor } = r);
		last = r;
	}
	return { text, cursor, mode: state.mode, state, effect: last.effect, copy: last.copy };
}

const short = (mode: Mode) => ({ normal: "n", insert: "i", visual: "v", "visual-line": "V" })[mode];

function matchesNeovim(group: string) {
	it.each(oracle.filter(([g]) => g === group))(
		"%s %j @%i %s",
		(_group, text, cursor, keys, textAfter, cursorAfter, modeAfter) => {
			const r = run(text, cursor, keys);
			expect([r.text, r.cursor, short(r.mode)]).toEqual([textAfter, cursorAfter, modeAfter]);
		},
	);
}

// At width 8 the rows are "aaa bbb " 0, "ccc ddd " 8, "eee" 16 and "next" 20.
const P = "aaa bbb ccc ddd eee\nnext";
const FAMILY = "👩‍👩‍👧";

describe("motions", () => {
	matchesNeovim("motion");

	it.each([
		["j", 1, 9], ["jj", 1, 17], ["3j", 1, 21], ["jk", 1, 1],
		["jjk", 6, 14], // the goal position survives the short row
		["$", 9, 14], ["0", 12, 8], ["G", 0, 20], ["gg", 21, 0], ["2G", 0, 8], ["$j", 0, 14],
	])("rows: %s from %i lands on %i", (keys, from, to) =>
		expect(run(P, from, keys, 8).cursor).toBe(to));

	it("h stops at the start", () => expect(run("abc", 0, "h").cursor).toBe(0));
	it("steps over a whole emoji", () =>
		expect(run(`a${FAMILY}b`, 1, "l").cursor).toBe(1 + FAMILY.length));
	it("Esc cancels a pending count", () =>
		expect(run("one two three four", 0, "3<Esc>w").cursor).toBe(4));
	it("Esc from insert steps left", () => expect(run("abc", 2, "i<Esc>").cursor).toBe(1));
	it("a named key after f cancels instead of searching", () => {
		const view = { text: "a b", cursor: 0, layout: () => wrap("a b", Infinity) };
		const pending = press({ ...initialState(), mode: "normal" }, view, "f").state;
		expect(press(pending, view, "PageDown")).toMatchObject({ cursor: 0, state: { pending: "" } });
	});
});

describe("edits", () => {
	matchesNeovim("edit");

	it.each([
		["dd", 9, "aaa bbb eee\nnext", 8],
		["Vd", 9, "aaa bbb eee\nnext", 8],
		["dd", 17, "aaa bbb ccc ddd \nnext", 15], // the newline stays
		["dd", 21, "aaa bbb ccc ddd eee", 16], // a whole paragraph
		["3dd", 0, "next", 0],
		["dj", 1, "eee\nnext", 0],
		["ddp", 1, "ccc ddd aaa bbb eee\nnext", 8],
		["ddP", 9, P, 8],
		["yyp", 17, "aaa bbb ccc ddd eee eee\nnext", 20], // adds a space between words
		["yyggp", 21, "aaa bbb ccc ddd eee\nnext\nnext", 20],
		["cc", 9, "aaa bbb  eee\nnext", 8],
		["D", 12, "aaa bbb ccc eee\nnext", 11],
		["D", 10, "aaa bbb cc eee\nnext", 9],
		["Ax<Esc>", 9, "aaa bbb ccc dddx eee\nnext", 15],
	])("rows: %s from %i", (keys, from, text, cursor) =>
		expect(run(P, from, keys, 8)).toMatchObject({ text, cursor }));

	it("y copies, d does not", () => {
		expect(run("one two", 0, "yw").copy).toBe("one ");
		expect(run("one two", 0, "dw").copy).toBeUndefined();
	});
	it("x removes a whole emoji", () => expect(run(`a${FAMILY}b`, 1, "x").text).toBe("ab"));
	it("3u asks for three undos", () =>
		expect(run("a", 0, "3u").effect).toEqual({ type: "undo", count: 3 }));
	it("Ctrl+R asks for a redo", () => {
		const view = { text: "a", cursor: 0, layout: () => wrap("a", Infinity) };
		const r = press({ ...initialState(), mode: "normal" }, view, "<C-r>");
		expect(r.effect).toEqual({ type: "redo", count: 1 });
	});
	it("counts stop at 50", () => {
		expect(run("a", 0, "yl99999999999p").text).toBe("a".repeat(51));
		expect(run("a", 0, "999u").effect).toEqual({ type: "undo", count: 50 });
		expect(run("a ".repeat(60), 0, "9d9w").text).toBe("a ".repeat(10));
		const { state } = run("a", 0, "999");
		const r = press(state, { text: "a", cursor: 0, layout: () => wrap("a", Infinity) }, "<C-r>");
		expect(r.effect).toEqual({ type: "redo", count: 50 });
	});
	it("a failed motion keeps the text", () => expect(run("abc", 1, "dfz").text).toBe("abc"));
	it("d$ on a wrapped row's trailing space removes only that space", () =>
		expect(run(P, 15, "d$", 8).text).toBe("aaa bbb ccc dddeee\nnext"));
	it.each([
		["v", 1, "l", [1, 3]],
		["v", 3, "h", [2, 4]],
		["V", 9, "", [8, 16]],
		["V", 21, "", [20, 24]],
	])("selection: %s from %i then %s", (mode, from, keys, range) => {
		const r = run(P, from, mode + keys, 8);
		const view = { text: P, cursor: r.cursor, layout: () => wrap(P, 8) };
		expect(selectionRange(r.state, view)).toEqual(range);
	});
	it.each([
		"x", "X", "dd", "yy", "p", "dw", "D", "rm", "~", "viwd", "Vd", "j", "k", "w", "b", "e", "gg", "G", "fk",
	])("%s on empty text is harmless", (keys) =>
		expect(run("", 0, keys)).toMatchObject({ text: "", cursor: 0 }));
});

describe("text objects, case and join", () => {
	matchesNeovim("extra");

	it("ZZ saves", () => expect(run("a", 0, "ZZ").effect).toEqual({ type: "save" }));
	it("J joins paragraphs, not rows", () =>
		expect(run(P, 9, "J", 8).text).toBe("aaa bbb ccc ddd eee next"));
	it("dip removes everything up to a blank line", () => expect(run(P, 9, "dip", 8).text).toBe(""));
	it("di( without parentheses is harmless", () => expect(run("abc", 1, "di(").text).toBe("abc"));
	it('ci" fills empty quotes', () =>
		expect(run('say "" now', 0, 'ci"hi<Esc>').text).toBe('say "hi" now'));
	it("guu changes only the visible row", () =>
		expect(run(P.toUpperCase(), 9, "guu", 8).text).toBe("AAA BBB ccc ddd EEE\nNEXT"));
	it("visual J joins the selected paragraphs", () =>
		expect(run("a\nb\nc\nd", 0, "VjjJ").text).toBe("a b c\nd"));
	it("vip then d takes the whole block", () =>
		expect(run("a\nb\n\nc", 2, "vipd")).toMatchObject({ text: "\nc", cursor: 0 }));
	it.each(["dis", "das", "dip", "dap", 'di"', "da(", "gUU", "J", "vipJ", "gv", "ZZ"])(
		"%s on empty text is harmless", (keys) =>
			expect(run("", 0, keys)).toMatchObject({ text: "", cursor: 0 }));
});

describe("repeat", () => {
	matchesNeovim("dot");

	it("repeats a change as one edit", () => {
		const first = run("one two", 0, "cwxx<Esc>w");
		const view = { text: first.text, cursor: first.cursor, layout: () => wrap(first.text, Infinity) };
		expect(press(first.state, view, ".").edits).toEqual([{ from: 3, to: 6, text: "xx" }]);
	});
	it("yank and motions do not replace the last change", () =>
		expect(run("abcdef", 0, "xylw.").text).toBe("bcde"));
	it.each([
		["one two three four", 0, "d2w3.", ""],
		["a\nb", 0, "ox<Esc>.", "a\nx\nx\nb"],
		["a\nb", 2, "Ox<Esc>.", "a\nx\nx\nb"],
		["ab", 0, "Ax<Esc>0.", "abxx"],
		["abcdef", 0, "vld.", "ef"], // the same number of characters
		["a\nb\nc\nd\ne", 0, "Vjd.", "e"], // the same number of rows
		["abc", 0, "rx0l.", "xxc"],
		["abc", 0, ".", "abc"],
		["one two", 0, "xu.", "e two"], // undo is not a change; this test's text is not undone
	])("%j @%i %s", (text, cursor, keys, after) => expect(run(text, cursor, keys).text).toBe(after));
	it("forgets the change when what was typed is unknown", () => {
		const typing = run("abc", 0, "i");
		const view = (text: string, cursor: number) => ({ text, cursor, layout: () => wrap(text, Infinity) });
		const done = press(typing.state, view("Xabc!", 5), "Escape");
		expect(done.state.lastChange).toBeNull(); // repeating only the deletion of a cw would lose text
	});
});

// Each of these came out of comparing random commands with Neovim.
describe("matches Neovim: found by fuzzing", () => {
	const S2 = "One. Two.\nFour five.\n\n\nSix.";
	it.each([
		["yk goes up", "ab\ncd", 4, "yk", "ab\ncd", 0],
		["ygg goes to the top", "ab\ncd", 4, "ygg", "ab\ncd", 0],
		["yj stays", "ab\ncd", 1, "yj", "ab\ncd", 1],
		["yip goes to the start", "ab cd", 4, "yip", "ab cd", 0],
		["gUU goes to the start", "ab cd", 4, "gUU", "AB CD", 0],
		["gUj stays", "ab\ncd", 1, "gUj", "AB\nCD", 1],
		["a paragraph pasted over a word", "one two\nx", 8, "yykwviwp", "one \nx\n\nx", 5],
		["das before a blank line", S2, 12, "das", "One. Two.\n\n\nSix.", 10],
		["( stops at the very start", "  one two", 6, "(", "  one two", 0],
	])("%s", (_name, text, from, keys, after, cursor) =>
		expect(run(text, from, keys)).toMatchObject({ text: after, cursor }));
});

describe("rows across a paragraph break", () => {
	// Width 8: "aaa bbb " 0, "ccc ddd " 8, "eee" 16, "fff ggg " 20, "hhh iii" 28.
	const Q = "aaa bbb ccc ddd eee\nfff ggg hhh iii";
	it.each([
		["dj", 17, "aaa bbb ccc ddd \nhhh iii", 17],
		["2dd", 17, "aaa bbb ccc ddd \nhhh iii", 17],
		["Vjd", 17, "aaa bbb ccc ddd \nhhh iii", 17],
		["c2cX<Esc>", 17, "aaa bbb ccc ddd X\nhhh iii", 16],
		["ywVjp", 17, "aaa bbb ccc ddd ee\nhhh iii", 16],
	])("%s from %i keeps the paragraphs apart", (keys, from, text, cursor) =>
		expect(run(Q, from, keys, 8)).toMatchObject({ text, cursor }));
});

describe("a selection ending on a newline", () => {
	const visual = (anchor: number) => ({ ...initialState(), mode: "visual" as Mode, anchor });
	const view = (text: string, cursor: number) => ({ text, cursor, layout: () => wrap(text, Infinity) });
	it("d removes the newline, not the letter before it", () =>
		expect(press(visual(2), view("ab\ncd", 2), "d").edits).toEqual([{ from: 2, to: 3, text: "" }]));
	it("Esc moves back onto a letter", () =>
		expect(press(visual(0), view("ab\ncd", 2), "Escape").cursor).toBe(1));
});
