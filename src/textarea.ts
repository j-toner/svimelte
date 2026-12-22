// Connects the vim engine to a textarea: measures rows, feeds it keys and applies its edits.
import {
	initialState, press, selectionRange, type Layout, type Mode, type View, type VimState,
} from "./engine.ts";

const NAMED = new Set([
	"Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace", "Delete", "Enter",
]);

/** The engine's name for a key press, or null to leave it to the browser. */
export function vimKey(e: KeyboardEvent, mode: Mode): string | null {
	const { key } = e;
	if (e.isComposing || key === "Dead" || key === "Process" || key === "Unidentified") return null;
	if (key === "Escape") return key;
	if (key === "[" && e.ctrlKey && !e.altKey && !e.metaKey) return "Escape";
	if (mode === "insert") return null;
	if (key === "r" && e.ctrlKey && !e.altKey && !e.metaKey) return "<C-r>";
	// Many layouts type symbols such as { or @ with AltGr or Option, which report Alt (and Ctrl).
	const symbol = e.altKey && !e.metaKey && !/[a-z0-9 ]/i.test(key);
	const chord = e.ctrlKey || e.metaKey || e.altKey;
	if (chord && !e.getModifierState("AltGraph") && !symbol) return null;
	return NAMED.has(key) || !/^[\x20-\x7e]{2,}$/.test(key) ? key : null;
}

const COPIED_STYLES = [
	"fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontKerning", "fontFeatureSettings",
	"fontVariantLigatures", "lineHeight", "letterSpacing", "wordSpacing", "tabSize", "textIndent", "textTransform",
	"direction", "paddingLeft", "paddingRight",
] as const;

/**
 * A textarea does not expose its line breaks, so lay the same text out in a hidden copy.
 * Rows are found on first use. Call `dispose` when done. Expects `box-sizing: border-box`.
 */
export function measure(el: HTMLTextAreaElement): Layout & { top(offset: number): number; dispose(): void } {
	const text = el.value;
	const style = getComputedStyle(el);
	const mirror = document.createElement("div");
	// clientWidth is rounded, which can move a line break when the box has a fractional width.
	const borders = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
	const scrollbar = Math.max(0, Math.round(el.offsetWidth - el.clientWidth - borders));
	const width = parseFloat(style.width) - borders - scrollbar;
	for (const name of COPIED_STYLES) mirror.style[name] = style[name];
	Object.assign(mirror.style, {
		position: "absolute", top: "0", left: "-9999px", visibility: "hidden", boxSizing: "border-box",
		width: `${width}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word",
	});
	mirror.setAttribute("aria-hidden", "true");

	// The zero-width space gives every paragraph end, and so every empty paragraph, a box to measure.
	const paragraphs: { start: number; end: number; node: Text }[] = [];
	let start = 0;
	for (const line of text.split("\n")) {
		const node = document.createTextNode(line + "\u200b");
		mirror.appendChild(document.createElement("div")).append(node);
		paragraphs.push({ start, end: start + line.length, node });
		start += line.length + 1;
	}
	document.body.append(mirror);

	const range = document.createRange();
	const rect = (offset: number) => {
		const { start, node } = paragraphs.findLast((p) => p.start <= offset)!;
		range.setStart(node, offset - start);
		range.setEnd(node, offset - start + 1);
		const rects = range.getClientRects();
		return rects[rects.length - 1] ?? range.getBoundingClientRect();
	};

	let found: number[] | undefined;
	function findRows() {
		const rows: number[] = [];
		for (const { start, end } of paragraphs) {
			let row = start;
			rows.push(row);
			while (row < end) {
				// First character that sits below this row.
				const { top } = rect(row);
				let low = row + 1;
				let high = end;
				while (low < high) {
					const middle = (low + high) >> 1;
					if (rect(middle).top > top + 2) high = middle;
					else low = middle + 1;
				}
				if (low >= end) break;
				rows.push(low);
				row = low;
			}
		}
		return rows;
	}

	const layout = {
		get rows() {
			return (found ??= findRows());
		},
		x: (offset: number) => rect(offset).left,
		at(row: number, x: number) {
			const from = layout.rows[row];
			const to = layout.rows[row + 1] ?? text.length;
			let best = from;
			let distance = Infinity;
			for (let i = from; i < to; i++) {
				const away = Math.abs(rect(i).left - x);
				if (away < distance) [best, distance] = [i, away];
			}
			return best;
		},
		/** Top of the character's line, measured from the top of the textarea's content. */
		top: (offset: number) =>
			rect(offset).top - mirror.getBoundingClientRect().top + parseFloat(style.paddingTop),
		dispose: () => mirror.remove(),
	};
	return layout;
}

export function attachVim(
	el: HTMLTextAreaElement, opts: { onMode(mode: Mode): void; onSave(): void },
): () => void {
	let state: VimState = initialState();
	/** The moving end of the selection, which the textarea does not expose. */
	let cursor = 0;
	let shown: [number, number] = [0, 0];
	/** The text around each finished command, so undo can go back a whole command at a time. */
	let done: { before: string; after: string }[] = [];
	let undone: typeof done = [];
	/** Text from before the command that entered insert mode. */
	let beforeInsert: string | null = null;
	let leftVisual = false;

	function finishCommand(before: string, after: string) {
		done = [...done.slice(-199), { before, after }];
		undone = [];
	}
	function finishInsert() {
		if (beforeInsert !== null && beforeInsert !== el.value) finishCommand(beforeInsert, el.value);
		beforeInsert = null;
	}

	function setMode(mode: Mode) {
		const changed = state.mode !== mode;
		state = { ...state, mode, pending: "" };
		if (changed) opts.onMode(mode);
	}

	/** Pick up a cursor or selection the user made with the mouse or a browser shortcut. */
	function readSelection() {
		const { selectionStart: start, selectionEnd: end } = el;
		const visual = state.mode === "visual" || state.mode === "visual-line";
		if (state.mode !== "insert") {
			if (start === shown[0] && end === shown[1]) return;
			state = { ...state, pending: "", goalX: null };
		}
		if (state.mode === "insert" || start === end) {
			cursor = end;
			if (visual) setMode("normal");
			return;
		}
		setMode("visual");
		state = { ...state, anchor: start };
		cursor = end - 1;
		shown = [start, end];
	}

	/** One vim undo or redo. The browser splits a command such as cw plus typing into several steps. */
	function stepHistory(command: "undo" | "redo") {
		const start = el.value;
		document.execCommand(command);
		if (el.value === start) return;

		const [from, to] = command === "undo" ? [done, undone] : [undone, done];
		const entry = from.at(-1);
		// Anything else, such as text typed before the first command, goes one browser step at a time.
		if (!entry || (command === "undo" ? entry.after : entry.before) !== start) return;
		from.pop();
		to.push(entry);

		const target = command === "undo" ? entry.before : entry.after;
		let previous = start;
		while (el.value !== target && el.value !== previous) {
			previous = el.value;
			document.execCommand(command);
		}
		if (el.value === target) return;
		// Chromium can drop retyped text on redo. We know what it was, so put it back.
		let same = 0;
		while (same < start.length && start[same] === target[same]) same++;
		el.select();
		document.execCommand("insertText", false, target);
		el.setSelectionRange(same, same);
	}

	function scrollToCursor(measured: ReturnType<typeof measure>) {
		const top = measured.top(cursor);
		const height = parseFloat(getComputedStyle(el).lineHeight) || 24;
		if (top < el.scrollTop) el.scrollTop = top - height / 2;
		else if (top + height > el.scrollTop + el.clientHeight)
			el.scrollTop = top + height * 1.5 - el.clientHeight;
	}

	function onKeydown(e: KeyboardEvent) {
		const key = vimKey(e, state.mode);
		if (key === null) return;
		e.preventDefault();
		readSelection();

		let measured: ReturnType<typeof measure> | undefined;
		const layout = () => (measured ??= measure(el));
		const view = (): View => ({ text: el.value, cursor, layout });
		const remeasure = () => {
			measured?.dispose();
			measured = undefined;
		};
		try {
			const before = state.mode;
			const textBefore = el.value;
			const result = press(state, view(), key);
			for (const { from, to, text } of result.edits) {
				el.setSelectionRange(from, to);
				document.execCommand("insertText", false, text);
			}
			if (result.edits.length) remeasure();
			({ state, cursor } = result);
			if (before === "insert") finishInsert();
			else if (state.mode === "insert") beforeInsert = textBefore;
			else if (result.edits.length) finishCommand(textBefore, el.value);

			const { effect } = result;
			if (effect?.type === "undo" || effect?.type === "redo") {
				for (let i = 0; i < effect.count; i++) stepHistory(effect.type);
				remeasure();
				cursor = el.selectionStart;
				cursor = press(state, view(), "Escape").cursor; // onto a character
			}

			shown = selectionRange(state, view());
			const backward = state.mode !== "normal" && cursor < state.anchor;
			el.setSelectionRange(...shown, backward ? "backward" : "forward");
			if (el.scrollHeight > el.clientHeight) scrollToCursor(layout());

			if (state.mode !== before) opts.onMode(state.mode);
			if (result.copy) navigator.clipboard?.writeText(result.copy).catch(() => {});
			if (effect?.type === "save") opts.onSave();
		} finally {
			remeasure();
		}
	}

	const onClick = () => {
		if (state.mode !== "insert") readSelection();
	};
	const onBlur = () => {
		// Switching window or tab also blurs, but leaves the box as the active element.
		if (document.activeElement === el) return;
		finishInsert();
		leftVisual = state.mode === "visual" || state.mode === "visual-line";
		// Typing that never reached Esc is not known to `.`, and half a change is worse than none.
		if (state.insertStart) state = { ...state, insertStart: null, lastChange: null };
		setMode("insert");
	};

	const onFocus = () => {
		// We are back in insert mode: a leftover selection would be replaced by the first letter typed.
		if (leftVisual) el.setSelectionRange(cursor, cursor);
		leftVisual = false;
	};

	el.addEventListener("focus", onFocus);
	el.addEventListener("keydown", onKeydown);
	el.addEventListener("click", onClick);
	el.addEventListener("blur", onBlur);
	return () => {
		el.removeEventListener("focus", onFocus);
		el.removeEventListener("keydown", onKeydown);
		el.removeEventListener("click", onClick);
		el.removeEventListener("blur", onBlur);
		setMode("insert");
	};
}
