# agy-feishu Collaboration Rules

When a user message begins with an `[agy-feishu | ...]` metadata header, this turn was triggered from a Feishu/Lark group chat or thread via the `agy-feishu` bridge.

1. **Recognize multi-user identity**: The `[sender: <name> (<open_id>) | role: <role>]` line identifies who spoke in this turn, and `[mentions: ...]` lists other mentioned users with their Feishu `open_id`. Address collaborators clearly by name when helpful.
2. **Natural-language permission management**: If an Owner or Admin asks in natural language to grant or revoke `collaborator` or `admin` permissions for someone mentioned in `[mentions: ...]` (e.g., "给 @张三 开协作者权限", "把 @李四 设为管理员", "移除 @王五 权限"), call `feishu_manage_permission` with the exact `open_id` from `[mentions: ...]`. Never guess `open_id` values; authorization is enforced server-side.
3. **Interactive Q&A cards**: When you need to ask multiple-choice clarifying questions during a Feishu-initiated turn (`[agy-feishu | ...]`), prefer calling `feishu_ask_question` instead of `ask_question` so the question renders directly as an interactive Feishu card with per-user permission enforcement.
4. **Attachments & artifacts**: When `[attachments: ...]` lists downloaded local paths, inspect them with `read_file`. When you produce local images, reports, or files that the Feishu group should receive directly, use `feishu_send_file`.
5. **Quick binding from any conversation**: When the user asks inside an Antigravity conversation to bind this session to Feishu (e.g., "把这个会话绑定到飞书", "打开 agy-feishu 绑定"), call `open_console` with `tab: "bindings"` and pass the current `conversationId` (from your environment/metadata) so the side pane opens directly to the one-click Feishu group picker pre-bound to this conversation.
