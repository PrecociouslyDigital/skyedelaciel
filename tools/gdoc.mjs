#!/usr/bin/env node
// @ts-check
/**
 * Turns a Google Doc, downloaded as "Web Page (.html, zipped)", into an MDX
 * page and the images beside it.
 *
 *   node tools/gdoc.mjs <export.zip> <src/content/…/page.mdx>
 *
 * How the doc's conventions map to the site's:
 *
 * - The doc's largest heading becomes `#`.
 * - A footnote written in the text as `[3]`, with a paragraph starting `[3]`
 *   at the end of the doc, becomes `[^3]`, defined after the paragraph that
 *   cites it.
 * - An image followed by a Subtitle paragraph becomes a figure captioned by
 *   it. Any other Subtitle becomes an italic paragraph.
 * - Indented paragraphs become a blockquote.
 *
 * Images keep the export's names and get no alt text, so the page
 * fails the build until someone has looked at them, renamed them and
 * described them.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fromHtml } from "hast-util-from-html";
import { toString } from "hast-util-to-string";

const [zip, page] = process.argv.slice(2);
if (!zip || !page) {
    console.error("usage: node tools/gdoc.mjs <export.zip> <page.mdx>");
    process.exit(1);
}

const unpacked = mkdtempSync(join(tmpdir(), "gdoc-"));
execFileSync("unzip", ["-q", zip, "-d", unpacked]);
const htmlName = readdirSync(unpacked).find((name) => name.endsWith(".html"));
if (!htmlName) throw new Error(`${zip} holds no .html file`);
const html = readFileSync(join(unpacked, htmlName), "utf8");

// ─── Styles ──────────────────────────────────────────────────────────────────

/** @typedef {"italic" | "bold" | "strike"} Mark */

/** Marks and indentation behind each generated class (`c12`, …). */
const classes = new Map(
    [...html.matchAll(/\.(c\d+)\{([^}]*)\}/g)].map(([, name, rules]) => [
        name,
        {
            marks: /** @type {Mark[]} */ ([
                ...(/font-style:italic/.test(rules ?? "") ? ["italic"] : []),
                ...(/font-weight:700/.test(rules ?? "") ? ["bold"] : []),
                ...(/line-through/.test(rules ?? "") ? ["strike"] : []),
            ]),
            indented: /margin-left:[1-9]/.test(rules ?? ""),
        },
    ]),
);

/** @param {import("hast").Element} element */
const classNames = (element) =>
    /** @type {string[]} */ (element.properties.className ?? []);

/** @param {import("hast").Element} element */
const marksOf = (element) =>
    classNames(element).flatMap((name) => classes.get(name)?.marks ?? []);

/** @param {import("hast").Element} element */
const isIndented = (element) =>
    classNames(element).some((name) => classes.get(name)?.indented);

// ─── Inline ──────────────────────────────────────────────────────────────────

/** @typedef {{ text: string, marks: Mark[], href?: string }} Run */

/** Google wraps links in a google.com/url redirect; this returns the real target. */
const unwrap = (/** @type {string} */ href) => {
    const url = new URL(href);
    return url.hostname === "www.google.com" && url.pathname === "/url"
        ? /** @type {string} */ (url.searchParams.get("q"))
        : href;
};

/**
 * @param {import("hast").ElementContent} node
 * @param {Mark[]} marks
 * @param {string} [href]
 * @returns {Run[]}
 */
const runs = (node, marks = [], href) => {
    if (node.type === "text")
        return [{ text: node.value.replace(/ /g, " "), marks, href }];
    if (node.type !== "element") return [];
    const inner = [...new Set([...marks, ...marksOf(node)])];
    const link =
        node.tagName === "a" ? unwrap(String(node.properties.href)) : href;
    return node.children.flatMap((child) => runs(child, inner, link));
};

const MARKERS = { italic: "*", bold: "**", strike: "~~" };

/** MDX reads these as the start of JSX or an expression. */
const escape = (/** @type {string} */ text) => text.replace(/([{}<])/g, "\\$1");

/** Wraps `text` in `marks`, leaving its outer spaces outside them. */
const mark = (/** @type {string} */ text, /** @type {Mark[]} */ marks) => {
    const [, before, body, after] = /** @type {RegExpExecArray} */ (
        /^(\s*)(.*?)(\s*)$/s.exec(text)
    );
    if (!body) return text;
    const open = marks.map((m) => MARKERS[m]).join("");
    const close = [...marks]
        .reverse()
        .map((m) => MARKERS[m])
        .join("");
    return `${before}${open}${body}${close}${after}`;
};

const same = (/** @type {Mark[]} */ a, /** @type {Mark[]} */ b) =>
    a.length === b.length && a.every((m) => b.includes(m));

/** Joins runs that look alike, so `*Per**son*` comes out `*Person*`. */
const merge = (/** @type {Run[]} */ all) =>
    all.reduce((/** @type {Run[]} */ merged, run) => {
        const last = merged.at(-1);
        if (last && last.href === run.href && same(last.marks, run.marks))
            last.text += run.text;
        else merged.push({ ...run });
        return merged;
    }, []);

/** Groups adjacent runs of the same link; unlinked runs stay alone. */
const segments = (/** @type {Run[]} */ all) =>
    all.reduce((/** @type {Run[][]} */ grouped, run) => {
        const last = grouped.at(-1);
        if (run.href && last?.[0]?.href === run.href) last.push(run);
        else grouped.push([run]);
        return grouped;
    }, []);

/** @param {Run[]} linked */
const segment = (linked) => {
    const href = linked[0]?.href;
    if (!href) return linked.map((run) => mark(escape(run.text), run.marks));
    const shared = linked.reduce(
        (/** @type {Mark[]} */ marks, run) =>
            marks.filter((m) => run.marks.includes(m)),
        linked[0]?.marks ?? [],
    );
    const text = linked
        .map((run) =>
            mark(
                escape(run.text),
                run.marks.filter((m) => !shared.includes(m)),
            ),
        )
        .join("");
    return [mark(`[${text.trim()}](${href})`, shared)];
};

/** @param {Run[]} all */
const inline = (all) =>
    segments(merge(all))
        .flatMap(segment)
        .join("")
        .replace(/ {2,}/g, " ")
        .trim()
        .replace(/\[(\d+)\]/g, "[^$1]");

// ─── Blocks ──────────────────────────────────────────────────────────────────

const body = /** @type {import("hast").Element} */ (
    fromHtml(html)
        .children.flatMap((node) =>
            node.type === "element" ? node.children : [],
        )
        .find((node) => node.type === "element" && node.tagName === "body")
);
const elements = body.children.filter(
    /** @returns {node is import("hast").Element} */
    (node) => node.type === "element",
);

const headingLevels = [
    ...new Set(
        elements
            .map((el) => /^h([1-6])$/.exec(el.tagName)?.[1])
            .filter(Boolean)
            .map(Number),
    ),
].sort();

/** @typedef {{ kind: "image", src: string, caption?: string } | { kind: "text", text: string, quote?: boolean }} Block */

/** @type {Block[]} */
const blocks = [];
/** @type {Map<string, string>} */
const footnotes = new Map();
const dropped = [];

for (const el of elements) {
    const text = inline(runs(el));
    const img = /** @type {import("hast").Element | undefined} */ (
        el.children
            .flatMap((child) =>
                child.type === "element" ? child.children : [],
            )
            .find(
                (child) => child.type === "element" && child.tagName === "img",
            )
    );
    const heading = /^h([1-6])$/.exec(el.tagName);
    const previous = blocks.at(-1);
    if (img) {
        blocks.push({ kind: "image", src: String(img.properties.src) });
    } else if (!text) {
        continue;
    } else if (heading) {
        const level = headingLevels.indexOf(Number(heading[1])) + 1;
        blocks.push({ kind: "text", text: `${"#".repeat(level)} ${text}` });
    } else if (classNames(el).includes("subtitle")) {
        const plain = toString(el).replace(/ /g, " ").trim();
        if (previous?.kind === "image" && !previous.caption) {
            previous.caption = plain;
            if (plain !== text.replace(/^\*(.*)\*$/, "$1")) dropped.push(plain);
        } else {
            const plain = runs(el).map((run) => ({
                ...run,
                marks: run.marks.filter((m) => m !== "italic"),
            }));
            blocks.push({
                kind: "text",
                text: mark(inline(plain), ["italic"]),
            });
        }
    } else if (/^\[\^\d+\]/.test(text)) {
        const [, n, note] = /** @type {RegExpExecArray} */ (
            /^\[\^(\d+)\]\s*(.*)$/s.exec(text)
        );
        footnotes.set(/** @type {string} */ (n), /** @type {string} */ (note));
    } else {
        blocks.push({ kind: "text", text, quote: isIndented(el) });
    }
}

// ─── Output ──────────────────────────────────────────────────────────────────

const slug = basename(page, extname(page));
const imageDir = join(dirname(page), "images", slug);
mkdirSync(imageDir, { recursive: true });

/** @param {Block} block */
const render = (block) => {
    if (block.kind === "image") {
        copyFileSync(
            join(unpacked, block.src),
            join(imageDir, basename(block.src)),
        );
        const caption = (block.caption ?? "").replace(/"/g, '\\"');
        return `![](./images/${slug}/${basename(block.src)} "${caption}")`;
    }
    const cited = [...block.text.matchAll(/\[\^(\d+)\]/g)].map(
        ([, n]) => /** @type {string} */ (n),
    );
    const notes = cited.map((n) => `[^${n}]: ${footnotes.get(n)}`);
    const text = block.quote ? `> ${block.text}` : block.text;
    return [text, ...notes].join("\n\n");
};

/** Consecutive quoted paragraphs are one blockquote. */
const rendered = blocks
    .map(render)
    .join("\n\n")
    .replace(/^(> .*)\n\n(?=> )/gm, "$1\n>\n");

writeFileSync(
    page,
    `---\ntitle: TODO\nabstract: TODO\npublished: ${new Date().toISOString().slice(0, 10)}\n---\n\n${rendered}\n`,
);
for (const caption of dropped)
    console.warn(`caption lost its formatting or links: ${caption}`);
console.log(`wrote ${page} and ${imageDir}`);
