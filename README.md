# svimelte

Vim keys for a `<textarea>` in Svelte 5. Covers insert, normal, visual and visual-line modes, plus motions over wrapped rows, operators, text objects, registers, counts, `.` repeat and undo that steps back a whole command at a time. The tests check it against cases recorded from Neovim.

```svelte
<script lang="ts">
	import { vim, type Mode } from "svimelte";

	let enabled = $state(true);
	let mode: Mode = $state("insert");
	const keys = vim({
		onMode: (m) => (mode = m),
		onSave: () => console.log("saved"), // :w
	});
</script>

<textarea {@attach enabled && keys}></textarea>
<p>{mode}</p>
```

The textarea needs `box-sizing: border-box` so its wrapped rows can be measured. Pass a falsy value instead of `keys` to turn vim off. The attachment detaches and leaves the box in insert mode.

Without Svelte: `attachVim(el, { onMode, onSave })` returns a cleanup function. The engine is a pure function, `press(state, view, key)`, with no DOM access.

## Install

```sh
pnpm add github:j-toner/svimelte
```

The package ships its TypeScript source, so it needs a bundler that compiles TypeScript, such as Vite or SvelteKit.

## Develop

`pnpm test` runs the tests, `pnpm check` type-checks and `pnpm package` builds `dist/`.
