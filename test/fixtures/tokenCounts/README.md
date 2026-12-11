# Recorded token counts

Each `*.json` file here is one text and the number of tokens a real server
said it was. `test/unit/tokens.test.ts` loads every file and requires that the
estimator (`src/providers/tokens.ts`) never falls below a recorded count by
more than `MAX_UNDERCOUNT_SHARE`.

## What is here, and what is not

- `latin-prose.json` is real: it comes from a response recorded against the
  Anthropic Messages API (see `source` in the file and
  `test/fixtures/native/anthropic/SOURCE.txt`).
- **There is no recording for Chinese, Japanese or Korean text, and none for
  code.** For those the estimator follows rules of thumb only. A count for
  them must be taken on a real server; none was reachable where this was
  built, and a made-up count would be worse than none. The test lists both
  as outstanding (`todo`) until a file exists.

## Adding a recording

Send the text to a real server, read the count it reports (for example
`usage.input_tokens`, a `/tokenize` answer, or `prompt_eval_count`), and write
a file in this shape:

```json
{
  "id": "cjk-zh-news",
  "script": "cjk",
  "source": {
    "kind": "recorded",
    "service": "the server or service that counted",
    "model": "the exact model id",
    "recordedOn": "2027-01-15",
    "how": "one line: which request, which field the count was read from"
  },
  "counts": "text",
  "text": "the exact text that was counted",
  "serverTokens": 123
}
```

- `script` is `latin`, `cjk`, `code` or `mixed`.
- `counts` says what the server's number covers: `text` (the text alone, as a
  tokenise route answers) or `messages` (a whole chat request: then give
  `messages` in place of `text`, and the number includes the chat template's
  own markers).
- `source.kind` must be `recorded`. The loader refuses anything else, and
  refuses a file without a `source`, so an estimate or a guess cannot be
  filed as a measurement.
- Do not put personal or business text in a sample.
