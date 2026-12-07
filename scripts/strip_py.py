"""Strip comments and docstrings from Python files in place (release builds).

    python strip_py.py file1.py file2.py ...

Only cuts text at the positions Python's own tokenizer and parser report, so the
code itself is never rewritten and runs the same on any Python 3 the user has
(unlike .pyc, which only loads on the exact version that made it). The shebang
and the coding line stay. Every result is compiled before it is written; a file
that would not compile fails the build instead of shipping broken.
"""
import ast
import io
import re
import sys
import tokenize

CODING = re.compile(r"^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)")


def docstring_spans(tree, lines):
    """(start, end) positions of every module, class and function docstring.
    ast gives columns in UTF-8 bytes; they become characters here, since a
    docstring can end after Khmer text on its last line."""
    def chars(row, byte_col):
        return len(lines[row - 1].encode("utf-8")[:byte_col].decode("utf-8"))

    spans = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                spans.append(((first.lineno, chars(first.lineno, first.col_offset)),
                              (first.end_lineno, chars(first.end_lineno, first.end_col_offset))))
    return spans


def strip(source):
    # Split on \n only, like the tokenizer's readline (splitlines would also
    # split on form feeds and other separators Python does not count as lines).
    lines = re.findall(r"[^\n]*\n|[^\n]+$", source)
    # Line/column (columns in characters, as both tokenize and ast report them
    # for str input) -> offset into the source.
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(line))

    def offset(pos):
        return starts[pos[0] - 1] + pos[1]

    cuts = []  # (start offset, end offset, replacement)
    for start, end in docstring_spans(ast.parse(source), lines):
        cuts.append((offset(start), offset(end), "pass"))

    for tok in tokenize.generate_tokens(io.StringIO(source).readline):
        if tok.type != tokenize.COMMENT:
            continue
        row, col = tok.start
        if row <= 2 and (CODING.match(tok.line) or (row == 1 and tok.string.startswith("#!"))):
            continue
        if not tok.line[:col].strip():
            # A line with only a comment: drop the whole line, newline included.
            cuts.append((starts[row - 1], starts[row], ""))
        else:
            # A comment after code: drop it and the spaces before it.
            text = tok.line[:col]
            cut_from = offset(tok.start) - (len(text) - len(text.rstrip()))
            cuts.append((cut_from, offset(tok.end), ""))

    out = source
    for start, end, repl in sorted(cuts, reverse=True):
        out = out[:start] + repl + out[end:]
    return out


def main(paths):
    for path in paths:
        with open(path, encoding="utf-8") as f:
            source = f.read()
        result = strip(source)
        compile(result, path, "exec")  # raises (and fails the build) on a broken result
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(result)


if __name__ == "__main__":
    main(sys.argv[1:])
