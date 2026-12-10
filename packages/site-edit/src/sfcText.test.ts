import * as compiler from "@vue/compiler-sfc";
import { describe, expect, it } from "vite-plus/test";

import {
  annotateSfc,
  applyTextEdit,
  parseTextTarget,
  scanTemplate,
  TEXT_TARGET_ATTRIBUTE,
} from "./sfcText.ts";

const PAGE = `<script setup lang="ts">
const count = ref(1)
const title = 'Buy local'
</script>

<template>
  <section>
    <h1 class="hero">
      Buy from brands made in Ecuador
    </h1>
    <h2>{{ count }} brands</h2>
    <p>Tom &amp; Jerry</p>
    <Button variant="link">Clear filters</Button>
    <Button>Clear filters</Button>
    <span v-text="title" />
    <NuxtLink to="/admin">Back office <ArrowRight class="size-4" /></NuxtLink>
    <a href="/site"><Globe /> {{ title }}</a>
    <p>Hello <strong>world</strong></p>
  </section>
</template>
`;

const textOf = (source: string, needle: string) => {
  const found = scanTemplate(source, compiler, "Page.vue").texts.find(
    (text) => text.text === needle,
  );
  if (!found) throw new Error(`no literal text ${needle}`);
  return found;
};

describe("scanTemplate", () => {
  it("finds only literal text, decoding entities, and keeps identical copies apart", () => {
    const texts = scanTemplate(PAGE, compiler, "Page.vue").texts;
    expect(texts.map((text) => text.text)).toEqual([
      "Buy from brands made in Ecuador",
      "Tom & Jerry",
      "Clear filters",
      "Clear filters",
      "Back office",
      "world",
    ]);
    expect(texts[2]!.start).not.toBe(texts[3]!.start);
  });
});

describe("applyTextEdit beside an icon", () => {
  it("changes only the link text and keeps the icon and destination", () => {
    const target = textOf(PAGE, "Back office");
    const outcome = applyTextEdit(PAGE, compiler, {
      filename: "Page.vue",
      start: target.start,
      end: target.end,
      expectedText: "Back office",
      newText: "Staff area",
    });
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.source).toContain(
      `<NuxtLink to="/admin">Staff area <ArrowRight class="size-4" /></NuxtLink>`,
    );
  });
});

describe("annotateSfc", () => {
  it("marks literal text with its exact range and leaves the template compilable", () => {
    const annotated = annotateSfc(PAGE, compiler, {
      filename: "Page.vue",
      path: "pages/index.vue",
      hash: "abcdef0123456789",
    });
    expect(annotated).not.toBeNull();
    const values = [
      ...annotated!.matchAll(new RegExp(`${TEXT_TARGET_ATTRIBUTE}="([^"]+)"`, "g")),
    ].map((match) => parseTextTarget(match[1]!)!);
    expect(values).toHaveLength(6);
    expect(PAGE.slice(values[0]!.start, values[0]!.end)).toBe("Buy from brands made in Ecuador");
    expect(values[0]!.path).toBe("pages/index.vue");
    // Component text points at the call site, not at the component file.
    expect(values[2]).toMatchObject({ line: 13, column: 5 });
    expect(compiler.parse(annotated!).errors).toEqual([]);
    expect(annotated).toContain('<h2 data-t3-loc="11:5:pages/index.vue">');
  });
});

describe("applyTextEdit", () => {
  const edit = (newText: string, needle = "Buy from brands made in Ecuador", source = PAGE) => {
    const target = textOf(source, needle);
    return applyTextEdit(source, compiler, {
      filename: "Page.vue",
      start: target.start,
      end: target.end,
      expectedText: needle,
      newText,
    });
  };

  it("changes exactly the text on one line and keeps the surrounding formatting", () => {
    const outcome = edit("Shop brands made in Ecuador");
    if (!outcome.ok) throw new Error(outcome.reason);
    const before = PAGE.split("\n");
    const after = outcome.source.split("\n");
    expect(after).toHaveLength(before.length);
    expect(after.filter((line, index) => line !== before[index])).toEqual([
      "      Shop brands made in Ecuador",
    ]);
  });

  it("writes markup and interpolation as plain text", () => {
    const outcome = edit(`<b>{{ secret }}</b> & "quotes" &copy;`);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.rawAfter).toBe(`&lt;b>&#123;{ secret }}&lt;/b> & "quotes" &amp;copy;`);
    expect(textOf(outcome.source, `<b>{{ secret }}</b> & "quotes" &copy;`).tag).toBe("h1");
  });

  it("edits one of two identical texts without touching the other", () => {
    const [first, second] = scanTemplate(PAGE, compiler, "Page.vue").texts.filter(
      (text) => text.text === "Clear filters",
    );
    const outcome = applyTextEdit(PAGE, compiler, {
      filename: "Page.vue",
      start: second!.start,
      end: second!.end,
      expectedText: "Clear filters",
      newText: "Reset",
    });
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.source.slice(first!.start, first!.end)).toBe("Clear filters");
    expect(outcome.source).toContain("<Button>Reset</Button>");
  });

  it.each([
    ["a range that is not literal text", { start: 0, end: 8 }, "not-static-text"],
    [
      "text that differs from what the page showed",
      { expectedText: "Something else" },
      "rendered-text-differs",
    ],
    ["an empty replacement", { newText: "   " }, "empty-text"],
    ["control characters", { newText: "a\u0000b" }, "unsafe-text"],
    ["no change", { newText: "Buy from   brands made in Ecuador" }, "unchanged"],
  ] as const)("rejects %s", (_label, override, reason) => {
    const target = textOf(PAGE, "Buy from brands made in Ecuador");
    const outcome = applyTextEdit(PAGE, compiler, {
      filename: "Page.vue",
      start: target.start,
      end: target.end,
      expectedText: target.text,
      newText: "New",
      ...override,
    });
    expect(outcome).toMatchObject({ ok: false, reason });
  });
});
