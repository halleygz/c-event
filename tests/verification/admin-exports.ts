import assert from "node:assert/strict";

/**
 * Decode the export without losing leading apostrophes, commas, quotes, or
 * embedded line breaks. Comparing raw lines or calling trim() on fields can
 * mask malformed CSV and spreadsheet-formula regressions.
 */
export function csvCells(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let quoteClosed = false;

  const endField = () => {
    row.push(field);
    field = "";
    quoteClosed = false;
  };
  const endRecord = () => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') {
        field += char;
      } else if (source[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        quoteClosed = true;
      }
    } else if (char === ",") {
      endField();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && source[i + 1] === "\n") i++;
      endRecord();
    } else if (char === '"' && !quoteClosed && !field.length) {
      quoted = true;
    } else {
      assert.ok(char !== '"' && !quoteClosed, "Malformed CSV: expected separator after quoted field");
      field += char;
    }
  }
  assert.ok(!quoted, "Malformed CSV: unterminated quoted field");
  if (field || row.length || quoteClosed) endRecord();
  return rows;
}

/** This exact attacker-controlled test value must be present, but inert as a spreadsheet cell. */
export function assertFormulaCellEscaped(rows: string[][], input: string) {
  const cells = rows.flat();
  assert.ok(!cells.includes(input), "CSV emitted an unescaped spreadsheet formula");
  assert.ok(cells.includes(`'${input}`), "CSV omitted the fixture or did not prefix an apostrophe");
}

/** Extract real rendered PDF text without writing an export file to the worktree. */
export async function pdfText(file: Uint8Array): Promise<string> {
  assert.equal(new TextDecoder().decode(file.subarray(0, 5)), "%PDF-", "Export is not a PDF");
  const tool = Bun.spawn(["pdftotext", "-layout", "-enc", "UTF-8", "-", "-"], {
    stdin: new Blob([Uint8Array.from(file)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [text, stderr, status] = await Promise.all([
    new Response(tool.stdout).text(), new Response(tool.stderr).text(), tool.exited,
  ]);
  assert.equal(status, 0, `pdftotext failed: ${stderr}`);
  const normalized = text.replace(/\f/g, "\n")
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  assert.ok(normalized, "PDF export contained no extractable text");
  return normalized;
}
