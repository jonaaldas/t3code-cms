# Editing a Nuxt site's text in the preview

In the desktop app you can click text on your running Nuxt site in the preview and change it in place. The change is written to the Vue file it came from, as a normal one-line edit in your worktree, so it shows up in the diff, the agent sees it on its next turn, and you commit it like any other change.

Only literal text written in a template can be edited this way. Text that comes from data, translations or code offers **Ask about this element** instead, which adds the element and its source file and line to the chat so the agent can change it. Layout and styling changes also go through the chat.

## Set up a site

Add the dev-only module to the site's `nuxt.config.ts`, pointing at this checkout:

```ts
export default defineNuxtConfig({
  modules: ["<path to t3code>/packages/site-edit/src/nuxt.ts"],
});
```

The module does nothing in production builds. In development it marks each element with the file and line that rendered it. Pages need Vue 3.4 or newer.

## Edit text

1. Start the site's dev server in the thread's worktree (for example `npm run dev` in a terminal) and open it in the preview.
2. Click **Edit page text** in the preview toolbar. The button appears once the page has loaded with the module.
3. Click a heading, a paragraph, a link or a button label. Type the new text, then press Enter to save or Escape to cancel. The panel shows the source file, and says when the same text appears more than once on the page because it comes from a shared component.

4. When you're happy with the page, click **Save** in the preview toolbar. It records every change in the site's folder, yours and the agent's, as one commit with a written summary. The button reads **Saved** when nothing is left to save. Publishing the site is a separate step.

Things to know:

- While an agent is working in the same folder, your save waits and the panel says so. It is written as soon as the turn finishes.
- If the file changed after the page loaded, for example because the agent edited it, nothing is overwritten. Your text stays in the panel: check the page, then choose **Save my text** to apply it to the new version.
- For links and buttons only the wording changes. To change where a link goes or what a button does, ask the agent.
- New text is saved as plain text. Characters like `<` or `{{` are written so that they show literally.
