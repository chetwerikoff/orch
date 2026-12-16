# Formats a Claude worker's `claude -p --output-format stream-json` journal for
# its Orca pane: `journalctl -o cat` lines in, one readable line per event out.
# Non-JSON lines (systemd notices, lines journald split) pass through truncated.
def clip($n): if length > $n then .[0:$n] + "…" else . end;
def oneline: gsub("\\s+"; " ");
def text_of: if type == "string" then . elif type == "array" then map(.text? // empty) | join(" ") else tostring end;
def tool_arg: .command // .file_path // .pattern // .path // .url // .description // (tojson);

. as $line
| try (
    fromjson
    | if .type == "system" and .subtype == "init" then "[init] model=\(.model) session=\(.session_id)"
      elif .type == "assistant" then
        .message.content[]?
        | if .type == "text" then .text
          elif .type == "tool_use" then "→ \(.name) \(.input | tool_arg | tostring | oneline | clip(200))"
          else empty end
      elif .type == "user" then
        .message.content[]? | select(.type? == "tool_result")
        | "  \(if .is_error then "✗" else "←" end) \(.content | text_of | oneline | clip(160))"
      elif .type == "result" then "[result \(.subtype)] turns=\(.num_turns) cost=$\(.total_cost_usd * 100 | round / 100)"
      else empty end
  ) catch ($line | clip(300))
