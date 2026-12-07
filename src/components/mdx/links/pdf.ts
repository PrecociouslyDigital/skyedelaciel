import { extractTextItems, getDocumentProxy, getMeta } from "unpdf";
import type { StructuredTextItem as Run } from "unpdf";
import type { CslDate } from "./types";

/** What a popover can be built from, read out of a PDF. */
export interface PdfDocument {
    title: string;
    author?: string;
    issued?: CslDate;
    /** The opening sentences of the first page. */
    opening?: string;
}

/** Roughly what a popover shows of an abstract before it starts scrolling. */
const OPENING_LENGTH = 280;

/** LaTeX and Word both write empty strings for fields nobody filled in. */
const filled = (value: string | undefined): string | undefined =>
    value?.trim() || undefined;

/** A PDF date, `D:YYYYMMDDHHmmSS…`, to whatever precision it gives. */
function pdfDate(value: string | undefined): CslDate | undefined {
    const parts = filled(value)
        ?.match(/^D:(\d{4})(\d{2})?(\d{2})?/)
        ?.slice(1)
        .filter((part) => part !== undefined)
        .map(Number);
    return parts && { "date-parts": [parts] };
}

const joined = (runs: Run[]): string =>
    runs
        .map((run) => run.str + (run.hasEOL ? " " : ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim();

function bodySize(runs: Run[]): number {
    const area = new Map<number, number>();
    for (const { fontSize, str } of runs) {
        area.set(fontSize, (area.get(fontSize) ?? 0) + str.length);
    }
    return [...area].reduce((best, next) =>
        next[1] > best[1] ? next : best,
    )[0];
}

/** Whole sentences from the start of `text`, until there are enough. */
function opening(text: string): string | undefined {
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z])/);
    let taken = "";
    for (const sentence of sentences) {
        if (taken.length >= OPENING_LENGTH) break;
        taken = taken === "" ? sentence : `${taken} ${sentence}`;
    }
    return filled(taken);
}

/** `remark` for `https://alpo.ge/remark.pdf`. */
const fileName = (url: string): string =>
    decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "").replace(
        /\.pdf$/i,
        "",
    ) || new URL(url).hostname;

/**
 * What a PDF says about itself. LaTeX leaves the metadata title blank unless
 * the author asks, so the title falls back to the largest type on page 1,
 * then to the file's name. The opening is body-size text only.
 */
export async function readPdf(
    url: string,
    bytes: Uint8Array,
): Promise<PdfDocument> {
    const pdf = await getDocumentProxy(bytes);
    const { info } = await getMeta(pdf);
    const { items } = await extractTextItems(pdf, { pages: [1] });
    const runs = items[0] ?? [];
    // pdf.js reports the spaces between words as runs of their own, with no
    // size, so they have to be kept whatever size is being read.
    const isGap = (run: Run) => run.str.trim() === "";
    const words = runs.filter((run) => !isGap(run));

    const body = words.length > 0 ? bodySize(words) : 0;
    const largest = Math.max(0, ...words.map((run) => run.fontSize));
    const setIn = (size: number) =>
        joined(runs.filter((run) => isGap(run) || run.fontSize === size));
    const heading = largest > body * 1.15 ? setIn(largest) : undefined;

    return {
        title: filled(info.Title) ?? filled(heading) ?? fileName(url),
        author: filled(info.Author),
        issued: pdfDate(info.CreationDate),
        opening: opening(setIn(body)),
    };
}
