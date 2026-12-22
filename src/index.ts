import type { Attachment } from "svelte/attachments";
import { attachVim } from "./textarea.ts";

export * from "./engine.ts";
export { attachVim, measure, vimKey } from "./textarea.ts";

export type VimOptions = Parameters<typeof attachVim>[1];

/** Vim keys for a textarea: `<textarea {@attach vim({ onMode, onSave })}>`. */
export const vim = (opts: VimOptions): Attachment<HTMLTextAreaElement> => (el) => attachVim(el, opts);
