# 墨嵐-總覽模組

給 Orca bot 用的總覽 panel：Orca 右側欄的 HTML panel，唯讀，由上到下：

- 頂列：資料新鮮度、工作區排法切換（混在同一張圖／分開列）、停滯 item 開關（隱藏／畫成灰色），兩個切換都用 `localStorage` 記住；圖例、重新整理。
- 計數：等你、異常、執行中；點一下跳到下一個對應的節點並移動焦點。
- 月台：所有在等你的事，等最久的在最上面。三種來源：item 的 `needs_you`、bot 或工作區有未讀回覆（`worktree.unread`）、worker 的 `waitingOnHuman` 有值。
- 派工路線圖：一個 root 一條線。bot 是圓形起點加 bot 顏色，它在 Orca 還開著的對話（分頁）是主線上的站（粗體），站的形狀表示對話狀態；該對話派的 item（方形）與 worker 依層級縮排掛在底下，點分頁或其中的 item 開那個分頁。停滯的 item（沒在等你，底下也沒有執行中或一小時內結束的 worker）預設不畫，打開頂列開關才以灰色方形畫出，不算進任何計數。對話已關掉的 worker 與 item 直接掛在 bot 底下；worker 顯示任務標題與 agent；你直接開的對話是方形起點加灰色，旁邊一顆燈表示它自己的狀態（執行中、等你、完成），它派的 worker 掛在底下。
- 記憶：最近 24 小時的改動，依檔案分組直接展開；來源是各本機 bot 的記憶檔，加上設定的共用記憶資料夾。
- 額度（5 小時 ≥80%、每週與每月 ≥90% 標黃，滿 100% 標紅）、排程。

狀態列項目 `墨嵐 N` 的 N 是 panel 上「等你」加「異常」的數量（有異常時紅色、只有等你時黃色），tooltip 列出等你、異常、執行中三個計數；額度只在 panel 上標色，不算進狀態列。command `墨嵐-總覽模組：重新整理` 立刻重讀全部。

## 載入

```sh
pnpm install                     # 只裝型別檢查要用的 typescript 與 @types/node，plugin 本身不需要
orca plugin validate .
orca plugin dev load .           # 第一次會印出 fingerprint，確認權限後：
orca plugin dev load . --approve <fingerprint>
orca plugin open local.ink-mist-overview
orca plugin shot local.ink-mist-overview --width 380 --out shots/panel.png   # shots/ 已列入 .gitignore：截圖含帳號資訊，不進版控
```

## 設定

| 設定 | 說明 |
|---|---|
| `sharedMemoryRoot` | 共用記憶資料夾的絕對路徑，例如 `/home/alice/shared-memory`；預設空值，空值時記憶區只顯示 bot 自己的記憶。在 Orca 的 Settings 裡改，改完下一次重讀就生效。 |

改檔存檔後 Orca 自動重載，worker 重啟後約 1 分鐘內各區陸續載完（額度與 gh 較慢）。

## 權限

`execution: trusted-worker`：worker 是 Orca 主機上的獨立 Node 行程，擁有使用者帳號對這台機器的權限，所以 `dev load` 需要 `--approve`。Capability 只要 `workspace:write`、`settings:own`、`agent:read` 與 `workspace:read`：第一個用在點擊導覽（`terminal.focus`、`workspace.open`、`editor.open`），第二個用來讀 `sharedMemoryRoot`，後兩個用來收 `agent.status.changed` 與 `workspace.changed`。實際做的事：

| 動作 | 對象 |
|---|---|
| 執行（唯讀指令） | `orca bot list`、`orca bot item list`、`orca bot work list`、`orca bot chats`、`orca worktree ps`、`orca orchestration inbox`（含 `--full`）、`worker-list`、`worker-show`、`dispatch-show --task`、`orca automations list`／`runs`、`agent-quota --check <claude\|codex> --all`、`gh pr view <url> --json state,statusCheckRollup` |
| 讀檔 | 每個本機 bot 的 `MEMORY.md` 與 `memory/**/*.md`；設定了 `sharedMemoryRoot` 才讀該資料夾的 `**/*.md`，不含 `history/`、`reports/`、`_injection-log` |
| 導覽 | 點 worker：`terminal.focus`，沒有終端機改 `workspace.open`；點工作區：`workspace.open`；點記憶條目與檔組標題：`editor.open`（路徑為 workspace 內的相對路徑）；點 bot 或分頁外的 item：`orca bot chats open <home chat> --focus`；點分頁或分頁裡的 item：開那個分頁；點 PR：panel 內 `shell.openExternal`（只開 https，點擊才會開） |
| 寫入 | 只有記憶快照 `<Orca 資料夾>/plugins-data/ink-mist-overview/memory-snapshots.json`；不寫記憶資料夾與 bot home，不呼叫會修改資料的指令 |

排程列沒有點擊動作：Orca 的 host 與 CLI 都沒有開啟某個 automation 的方法，只顯示 tooltip。

bot 名稱取自 `orca bot list`，遠端主機上的 bot 用 `--environment <server>`；遠端 bot 沒有本機檔案，不納入記憶。

## 記憶改動怎麼算

記憶檔通常不在 git 裡，worker 每天存一份所有記憶檔的快照，拿現在的檔案和最近一份已滿一天的快照逐行比對（前幾天只有一份時用最早那份）。第一次載入只存快照，沒有改動可看。檔案時間是整檔的最後修改時間，只列最近 24 小時內改過的檔；快照後被刪掉的檔沒有時間，算成現在改的，直到快照輪替。front matter 不算內容。

## 派工的對應

- bot 的 worker 來自 `orca bot work list`，item 連結來自 `orca bot item list`；item 連結重派過時用 `latest` 對到 worker。item 連到的 worker 掛在 item 底下，其餘依 `source.title` 掛到同名的對話分頁；item 跟著它第一個 worker 所屬的分頁走。分頁的點擊用 `orca bot chats open <chat id> --focus`，chat id 就是 `worktree ps` 裡那個對話的 id。
- worker 旁的標籤是它所在 workspace 的名稱；工作區那條線上，跟起點同一個 workspace 的 worker 不標。
- 你直接開的對話與 bot 的對話來自 `orca worktree ps` 每個工作區的 `agents`：Orca 還列著（`activity.listed`）或還沒結束的才算，worker 自己的對話與 subagent 不算。bot 的對話名稱就是 bot 名，所以改用最後一則提示當標題，轉來的訊息則用 Orca 的 activity 標題。
- 你的對話派的 worker 來自 `orca orchestration worker-list` 扣掉 bot 的，用 `dispatch-show --task` 的 `creator_orca_session_id` 對到開它的對話。那個對話已經不在列表時，歸給 worker 所在工作區的 parent，沒有 parent 就歸給它所在的工作區。`worker-list` 沒有標題與時間，時間取自 `worktree ps` 該終端機 agent 的 `stateStartedAt`，沒有時間又不在跑的就不畫。
- 角色從 worker 標題的關鍵字推斷（審查、實作、調查、測試）；推斷不出就只顯示 agent。
- 交辦的時間取自 `orchestration inbox --full` 的 `created_at`，精簡輸出沒有時間。

## 結構

```
panel/index.html  畫面：把 view 轉成 HTML，點擊轉給 worker；中性色讀 --orca-*；圖例與地圖共用同一組圖形函式
src/env.ts        唯一碰機器的檔案：子行程（含 timeout）、讀記憶檔、快照檔
src/parse.ts      純函式：CLI JSON → 型別化資料
src/memory.ts     純函式：快照挑選與逐行比對
src/loaders.ts    每個區塊一個 loader；一個失敗只讓自己的區塊報錯
src/overview.ts   資料層：snapshot、refresh、tick、快取與 PR 狀態快取
src/view.ts       純函式：snapshot → ViewModel（月台、路線圖每條線的列與圖形、計數、記憶、額度、排程）
src/nav.ts        點擊導覽：terminal.focus／workspace.open／editor.open／開 bot 聊天
src/status.ts     狀態列文字
src/worker.ts     接線：view.get、view.refresh、nav.open、狀態列、command、定時刷新
test/fixtures/    各 CLI 的輸出範例（皆為虛構資料）
```

刷新：每 15 秒檢查一次，區塊超過 2 分鐘（額度 5 分鐘）就重讀；任何 agent 狀態改變（`agent.status.changed`）或切換工作區（`workspace.changed`，打開對話後未讀回覆才會消掉）時，等 2 秒收齊同一波變化後重讀派工區；gh 的 PR 狀態開啟中快取 5 分鐘，已合併或關閉的不再查。畫面沒變時不重畫，重畫時鍵盤焦點會留在原位置。

## 開發

```sh
orca plugin test .      # 解析、資料層、畫面決策與導覽的測試
orca plugin validate .
pnpm typecheck
```
