import { expect, it } from "vitest";
import { vimKey } from "./textarea.ts";
import type { Mode } from "./engine.ts";

const event = (key: string, init: Partial<KeyboardEvent> & { altGraph?: boolean } = {}) =>
	({
		key, ctrlKey: false, metaKey: false, altKey: false, isComposing: false,
		getModifierState: (name: string) => name === "AltGraph" && !!init.altGraph,
		...init,
	}) as unknown as KeyboardEvent;

it.each<[string, KeyboardEvent, Mode, string | null]>([
	["a letter while typing", event("a"), "insert", null],
	["Escape while typing", event("Escape"), "insert", "Escape"],
	["Ctrl+[ while typing", event("[", { ctrlKey: true }), "insert", "Escape"],
	["Ctrl+[ in normal", event("[", { ctrlKey: true }), "normal", "Escape"],
	["Ctrl+R while typing", event("r", { ctrlKey: true }), "insert", null],
	["Ctrl+R in normal", event("r", { ctrlKey: true }), "normal", "<C-r>"],
	["Ctrl+Shift+R in normal", event("R", { ctrlKey: true, shiftKey: true }), "normal", null],
	["Ctrl+C", event("c", { ctrlKey: true }), "normal", null],
	["Cmd+V", event("v", { metaKey: true }), "normal", null],
	["Tab", event("Tab"), "normal", null],
	["F5", event("F5"), "normal", null],
	["Shift", event("Shift"), "normal", null],
	["{ typed with AltGr", event("{", { ctrlKey: true, altKey: true, altGraph: true }), "normal", "{"],
	["{ typed with Ctrl+Alt", event("{", { ctrlKey: true, altKey: true }), "normal", "{"],
	["{ typed with Option on a Mac", event("{", { altKey: true }), "normal", "{"],
	["Alt+D", event("d", { altKey: true }), "normal", null],
	["a dead key", event("Dead"), "normal", null],
	["an IME key", event("Process"), "normal", null],
	["Escape while composing", event("Escape", { isComposing: true }), "insert", null],
	["a letter while composing", event("x", { isComposing: true }), "normal", null],
	["ArrowLeft", event("ArrowLeft"), "normal", "ArrowLeft"],
	["Backspace", event("Backspace"), "normal", "Backspace"],
	["Enter", event("Enter"), "normal", "Enter"],
	["Delete", event("Delete"), "normal", "Delete"],
	["é", event("é"), "normal", "é"],
])("%s", (_name, e, mode, expected) => expect(vimKey(e, mode)).toBe(expected));
