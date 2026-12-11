# Recorded OpenAI-style streams

Fifteen server-sent-event recordings used by `test/unit/sseFixtures.test.ts`.

- Server software: vLLM 0.27 (OpenAI-compatible chat completions, streaming).
- Model family: a Qwen 3.x 27B reasoning model.
- `text_only`, `single_tool_call`, `parallel_tool_calls`, `reasoning_then_text`,
  `truncated_by_max_tokens` are recordings of real traffic. The others
  (`empty_tool_args`, `error_event`, `late_tool_name`, `malformed_tool_args`,
  `mid_stream_disconnect`, `reasoning_text_and_tool`, `truncated_tool_args`,
  `two_calls_one_chunk`, `unparseable_line`, `usage_final_chunk`) are hand-made
  mutations of those recordings that exercise one failure each.

Before they were added here every file was checked for addresses, host names
and personal paths, and the `model`, `id` and `system_fingerprint` values were
replaced with neutral ones (`recorded-model`, `chatcmpl-0001`, ...). Nothing
else in the bytes was changed, including the chunk boundaries.
