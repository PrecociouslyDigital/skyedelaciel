import { describe, expect, test } from "vitest";
import { readPdf } from "~/components/mdx/links/pdf";

interface Line {
    text: string;
    size: number;
}

/**
 * A one-page PDF in Helvetica, one line of text per entry, top to bottom,
 * with `info` as its document metadata.
 */
function pdf(lines: Line[], info: Record<string, string> = {}): Uint8Array {
    const escape = (s: string) => s.replace(/[\\()]/g, "\\$&");
    const content = lines
        .map(
            ({ text, size }, i) =>
                `BT /F1 ${size} Tf 72 ${720 - i * 30} Td (${escape(text)}) Tj ET`,
        )
        .join("\n");
    const infoDict = Object.entries(info)
        .map(([key, value]) => `/${key} (${escape(value)})`)
        .join(" ");
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        `<< ${infoDict} >>`,
    ];

    let body = "%PDF-1.4\n";
    const offsets = objects.map((object, i) => {
        const offset = body.length;
        body += `${i + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    body += offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join("");
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\n`;
    body += `startxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(body);
}

const URL = "https://example.com/papers/On%20Things.pdf";

const paper = [
    { text: "A Study of Things", size: 20 },
    { text: "Things are studied here. They are found to be things.", size: 10 },
    { text: "Further work is needed.", size: 10 },
];

describe("readPdf", () => {
    test("prefers the document's own metadata", async () => {
        const doc = await readPdf(
            URL,
            pdf(paper, {
                Title: "Things, Studied",
                Author: "A. Person",
                CreationDate: "D:20261120125248Z",
            }),
        );
        expect(doc.title).toBe("Things, Studied");
        expect(doc.author).toBe("A. Person");
        expect(doc.issued).toEqual({ "date-parts": [[2026, 11, 20]] });
    });

    test("takes the largest type for a title when the metadata is blank", async () => {
        const doc = await readPdf(URL, pdf(paper, { Title: "", Author: "" }));
        expect(doc.title).toBe("A Study of Things");
        expect(doc.author).toBeUndefined();
    });

    test("opens with the body text, leaving out the heading", async () => {
        const doc = await readPdf(URL, pdf(paper));
        expect(doc.opening).toBe(
            "Things are studied here. They are found to be things. Further work is needed.",
        );
    });

    test("falls back to the file's name when nothing stands out", async () => {
        const doc = await readPdf(URL, pdf(paper.slice(1)));
        expect(doc.title).toBe("On Things");
    });
});
