---
name: feishu-collab
description: Operate the agy-feishu multi-user Feishu bridge: open the management console, grant or revoke member permissions via natural language, ask interactive Feishu Q&A cards, and send local files/images to bound Feishu chats.
---

# agy-feishu Collaboration Skill

Use the `agy-feishu_bridge` MCP tools to collaborate with Feishu/Lark teams:

- **`open_console`**: Opens the `agy-feishu` visual management console in the Antigravity App (configure multiple Feishu bots via 1-click QR scan, visually pick Feishu groups/threads without copying IDs, manage RBAC permissions, monitor queues). When opening from an active conversation to bind it, pass `{ tab: "bindings", conversationId: "<current-conversation-id>" }`.
- **`feishu_quick_actions`**: Renders a compact inline quick-action card directly inside the conversation flow (bind current session + deep links to Feishu Open Platform permissions, events, and version publish pages) without opening the right side pane.
- **`feishu_manage_permission`**: Grant or revoke `collaborator` / `admin` permissions for a mentioned Feishu user (`open_id` from `[mentions: ...]`). Only Owners and Admins can execute changes; caller identity is verified against the active Feishu turn on the server.
- **`feishu_ask_question`**: Send an interactive single/multi-select Feishu Q&A card to the bound chat/thread and wait for an authorized respondent (Owner, Admin, or the turn initiator).
- **`feishu_send_file`**: Upload and deliver a local image or file to the Feishu chat/thread bound to the current conversation.
