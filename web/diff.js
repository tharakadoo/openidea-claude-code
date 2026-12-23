// Line comparison for diff.html. Above this many cells the changed part is shown as one replacement.
const MAX_CELLS = 4_000_000;

/** Returns [{ type: "same" | "del" | "add", text, oldLine?, newLine? }], with 1-based line numbers. */
function diffLines(oldText, newText) {
  const split = (text) => (text === "" ? [] : text.split("\n"));
  const a = split(oldText);
  const b = split(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) endA--, endB--;

  const out = [];
  const same = (i, j) => out.push({ type: "same", text: a[i], oldLine: i + 1, newLine: j + 1 });
  const del = (i) => out.push({ type: "del", text: a[i], oldLine: i + 1 });
  const add = (j) => out.push({ type: "add", text: b[j], newLine: j + 1 });

  for (let i = 0; i < start; i++) same(i, i);
  let i = start;
  let j = start;
  const width = endB - start + 1;
  if ((endA - start + 1) * width <= MAX_CELLS) {
    // common[x * width + y]: the longest common subsequence of a[start + x..endA] and b[start + y..endB]
    const common = new Uint32Array((endA - start + 1) * width);
    for (let x = endA - start - 1; x >= 0; x--) {
      for (let y = width - 2; y >= 0; y--) {
        common[x * width + y] =
          a[start + x] === b[start + y]
            ? common[(x + 1) * width + y + 1] + 1
            : Math.max(common[(x + 1) * width + y], common[x * width + y + 1]);
      }
    }
    while (i < endA && j < endB) {
      const at = (i - start) * width + (j - start);
      if (a[i] === b[j]) same(i++, j++);
      else if (common[at + width] >= common[at + 1]) del(i++);
      else add(j++);
    }
  }
  while (i < endA) del(i++);
  while (j < endB) add(j++);
  while (i < a.length) same(i++, j++);
  return out;
}

/** Replaces unchanged lines more than `context` lines away from a change with { type: "gap", count }. */
function withContext(lines, context) {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, at) => {
    if (line.type !== "same") keep.fill(1, Math.max(0, at - context), at + context + 1);
  });
  const out = [];
  lines.forEach((line, at) => {
    if (keep[at]) out.push(line);
    else if (out.at(-1)?.type === "gap") out.at(-1).count++;
    else out.push({ type: "gap", count: 1 });
  });
  return out;
}

/** A text field changes every line break to "\n", so text with mixed line breaks cannot be edited safely. */
function canEdit(text) {
  const crlf = text.split("\r\n").length - 1;
  const all = text.split(/\r\n|\r|\n/).length - 1;
  return crlf === all || !text.includes("\r");
}

/** The value of the text field, with the line breaks of the original text. */
function fromTextarea(value, original) {
  return original.includes("\r\n") ? value.replaceAll("\n", "\r\n") : value;
}
