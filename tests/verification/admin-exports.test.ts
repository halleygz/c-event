import { expect, test } from "bun:test";
import { assertFormulaCellEscaped, csvCells } from "./admin-exports";

test("CSV normalization preserves the escaped formula and exact text", () => {
  const input = '=2+3, "Tea Counter"';
  const rows = csvCells('\uFEFFName,Count,Note\r\n"\'=2+3, ""Tea Counter""",2,"one\r\ntwo"\r\n');
  expect(rows).toEqual([["Name", "Count", "Note"], [`'${input}`, "2", "one\r\ntwo"]]);
  assertFormulaCellEscaped(rows, input);
  expect(() => assertFormulaCellEscaped(csvCells('"=2+3, ""Tea Counter""",2\r\n'), input)).toThrow();
});

test("CSV normalization rejects malformed quoting", () => {
  expect(() => csvCells('"never closed')).toThrow();
  expect(() => csvCells('"closed"junk,3')).toThrow();
  expect(() => csvCells('quote"unescaped,3')).toThrow();
});
