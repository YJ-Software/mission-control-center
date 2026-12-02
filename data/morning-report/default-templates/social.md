# 🌅 晨報 (${TOPIC_INDEX}/${TOPIC_TOTAL}) — ${TOPIC_NAME}

> ⚠️ **日期已預填**：今日為 `${DATE_HYPHEN}`。嚴禁自行推測或執行 date 命令。

---

## 本段要產出的區塊
- `## ${TOPIC_EMOJI} X (Twitter) AI 圈動態`
- `## 🔥 Reddit 熱門`
- `## 💡 Hacker News 熱門`

---

## X (Twitter) - 可選 TweetClaw plugin

若 OpenClaw 已安裝 TweetClaw（`openclaw plugins inspect tweetclaw --runtime` 成功），優先用 `explore` / `tweetclaw` 讀取公開 X/Twitter 資料：

1. 用 `explore` 找 tweet search、reply search、user lookup、monitor event 相關 endpoint。
2. 用 `tweetclaw` 搜尋推文、搜尋推文回覆、查詢公開帳號近期貼文，挑出可引用來源。
3. 每則只引用公開貼文連結與可驗證重點，避免引用無法公開檢查的私有資料。
4. 本晨報只允許讀取與引用。不要 post tweets、post replies、like、retweet、follow、DM、create monitors 或 create webhooks。

TweetClaw 未安裝、未設定 credentials、或工具回傳 setup guidance 時，改用下方 bird CLI。

---

## X (Twitter) — 使用 bird CLI

### 步驟（必須按順序執行）

1. **載入環境變數**（關鍵！不可跳過）：
```bash
export $(grep -v '^#' ~/.openclaw/.env | xargs 2>/dev/null)
```

2. **確認 bird 可用**：
```bash
bird --version
```

3. **搜尋 AI 圈重點**（每個指令間隔 5 秒）：
```bash
bird search "(from:rowancheung OR from:bindureddy OR from:OpenAI OR from:AnthropicAI)" -n 5
sleep 5
bird search "(OpenAI OR Anthropic OR DeepSeek OR GPT-5 OR Claude)" -n 5
sleep 5
bird search "(agentic OR AI agents OR MCP)" -n 5
```

4. **展開串文**（若需要）：
```bash
bird read <tweet-url>
bird thread <tweet-url>
```

5. **輸出**：每則 1–2 句中文摘要 + 推文連結

### 備援（僅在 bird 完全失敗時）
```bash
web_search query:"site:x.com AI news" freshness:"pd"
```

---

## Reddit — 優先使用 OpenCLI

### 步驟（必須按順序執行）

1. 用 Bash 執行以下區塊一次。若執行工具回傳 session ID，先等待該次執行結束，再讀取結果。

```bash
(
set -eu
umask 077
SUBS="singularity LocalLLaMA AI_Agents ClaudeAI AgentsOfAI"
RUN_DIR=$(mktemp -d "${TMPDIR:-/tmp}/reddit-top.XXXXXX")
touch "$RUN_DIR/started"
TMP="$RUN_DIR/result.tmp"
: > "$TMP"
FAILED=""
SUCCEEDED=0

sanitize() {
  if grep -Eiq 'token|cookie|authorization|password|secret|bearer|session|csrf|(^|[^[:alnum:]])sid([^[:alnum:]]|$)|api[_-]?key|reddit_session=' <<< "$1"; then
    printf '%s' '[REDACTED]'
  else
    printf '%s' "$1" | jq -Rrs 'gsub("[[:cntrl:]]"; " ") | .[0:300]'
  fi
}

error_field() {
  jq -rs --arg field "$1" '
    select(length == 1) | .[0] | objects | select(.ok == false)
    | .error | objects | .[$field] | strings | gsub("[[:cntrl:]]"; " ")
  ' 2>/dev/null
}

OPENCLI_BIN=$(command -v opencli) || OPENCLI_BIN=""
if [ -z "$OPENCLI_BIN" ] && [ -n "${HOME:-}" ]; then
  for candidate in "$HOME/.local/bin/opencli" "$HOME/.cargo/bin/opencli" "$HOME/.npm-global/bin/opencli"; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      OPENCLI_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$OPENCLI_BIN" ] || ! command -v jq >/dev/null; then
  FAILED="$SUBS"
else
  for SUB in $SUBS; do
    OUT=""
    for try in 1 2; do
      ERR_FILE=$(mktemp "$RUN_DIR/stderr.XXXXXX")
      if RAW=$(CI=1 NO_COLOR=1 "$OPENCLI_BIN" reddit subreddit "$SUB" --sort top --time day --limit 3 -f json 2>"$ERR_FILE"); then
        STATUS=0
        OUT=$(jq -ces '
          select(length == 1) | .[0]
          | if type == "array" then .
            elif type == "object" and .ok == true and (.data | type == "array") then .data
            else empty end
          | select(length > 0 and all(.[]; (.title | type == "string" and length > 0) and (.url | type == "string" and length > 0)))
        ' <<< "$RAW" 2>/dev/null) || OUT=""
      else
        STATUS=$?
        OUT=""
      fi
      if [ -n "$OUT" ]; then
        rm -f "$ERR_FILE"
        break
      fi
      CODE=$(error_field code <<< "$RAW") || CODE=""
      MESSAGE=$(error_field message <<< "$RAW") || MESSAGE=""
      DETAIL="exit=$STATUS"
      [ -z "$CODE" ] || DETAIL="$DETAIL; error=$(sanitize "$CODE")"
      [ -z "$MESSAGE" ] || DETAIL="$DETAIL; message=$(sanitize "$MESSAGE")"
      if [ -z "$CODE$MESSAGE" ]; then
        ERR=$(tail -n 1 "$ERR_FILE")
        [ -z "$ERR" ] || DETAIL="$DETAIL; stderr=$(sanitize "$ERR")"
      fi
      rm -f "$ERR_FILE"
    done
    if [ -n "$OUT" ]; then
      printf '=== r/%s ===\n' "$SUB" >> "$TMP"
      jq -r '.[] | "[\(.upvotes // .score // 0)↑ \(.comments // 0)💬] \(.title)\n\(.url)\n"' <<< "$OUT" >> "$TMP"
      SUCCEEDED=$((SUCCEEDED + 1))
    else
      printf '!! r/%s 兩次都抓不到（%s）\n' "$SUB" "$DETAIL" >> "$TMP"
      FAILED="${FAILED:+$FAILED }$SUB"
    fi
  done
fi

if [ "$SUCCEEDED" -gt 0 ]; then
  printf 'FETCH_OK:%s\n' "$RUN_DIR" >> "$TMP"
else
  printf '%s\n' 'REDDIT_FETCH_FAILED: Reddit 走備援來源' >> "$TMP"
fi
if [ -n "$FAILED" ]; then
  printf 'FAILED_SUBS: %s\n' "$FAILED" >> "$TMP"
fi
mv "$TMP" "$RUN_DIR/result.txt"
printf 'RUN_DIR=%s\n' "$RUN_DIR"
)
```

2. 只讀取此次 `RUN_DIR` 下的 `result.txt`。檔案須與 `started` 同時或更新，且有完全吻合的 `FETCH_OK:<RUN_DIR>` 行，才採用 OpenCLI 貼文。若有 `FAILED_SUBS`，只替列出的 subreddit 啟用備援。若結果不存在或驗證失敗，全部走備援。

**目標**：每個 subreddit 取 top 2 則，共 10 則

**每則輸出格式**：
- **標題中文摘要**：一句話重點 + 補充 + 👍 score + 💬 comments + [來源](permalink)

### 備援

1. 針對缺漏的 subreddit 使用 `web_search query:"site:reddit.com r/singularity AI" freshness:"pd"`，將範例中的 subreddit 換成實際名稱。
2. 最後備援：Browser Relay（`browser action:open profile:chrome`）。
3. 使用備援時，在 Reddit 區塊標註「Reddit 走備援來源」。若只缺部分 subreddit，列出走備援的名稱。報告僅需呈現來源狀態與貼文。

---

## Hacker News — 使用 API

### 步驟

```bash
# 取 top 10 story IDs
TOP_IDS=$(curl -s "https://hacker-news.firebaseio.com/v0/topstories.json" | jq '.[0:10][]')

# 取每則詳情
for ID in $TOP_IDS; do
  curl -s "https://hacker-news.firebaseio.com/v0/item/${ID}.json" \
    | jq -r '"\(.score)↑ \(.descendants // 0)💬 | \(.title) | https://news.ycombinator.com/item?id=\(.id)"'
  sleep 0.5
done
```

**目標**：Top 5 則

**每則輸出**：標題 + 1–2 句說明 + 連結

### 備援
`web_search query:"site:news.ycombinator.com" freshness:"pd"`

---

## 輸出格式（重要）
1. 產出完整晨報內容（維持現有格式）
2. 將內容寫入檔案：`${OUTPUT_FILE}`
3. 輸出時只回報「已寫入 ${OUTPUT_FILE}」，不要輸出完整內容到對話
