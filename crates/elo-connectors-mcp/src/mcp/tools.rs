use elo_protocol::error::{CoreError, CoreResult};
use serde_json::{Value, json};

use super::access::GrantPolicy;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    ListTasks,
    GetTask,
    ListConversations,
    ReadConversation,
    SearchMessages,
    ListExecutions,
    GetExecution,
    ListSessions,
    ReadSession,
    ReadAgentChat,
    TasksOverview,
    ItemList,
    ItemShow,
    ItemAdd,
    ItemSet,
    ItemComment,
    ItemLink,
    ScheduleList,
    ScheduleSave,
    ScheduleToggle,
    ScheduleRunNow,
}

use Tool::*;

type Field = (&'static str, &'static str, bool);
type ToolSpec = (Tool, &'static str, &'static str, &'static [Field]);

const LIMIT: Field = ("limit", "integer", false);
const QUERY: Field = ("query", "string", false);
const CONVERSATION: Field = ("conversationId", "string", false);
const ITEM: Field = ("item", "itemRef", true);
const SCHEDULE: Field = ("scheduleId", "string", true);

pub(crate) const TOOLS: &[ToolSpec] = &[
    (
        ListTasks,
        "list_tasks",
        "List board tasks. 列出看板任务。",
        &[
            QUERY,
            LIMIT,
            ("stage", "string", false),
            ("includeCompleted", "boolean", false),
        ],
    ),
    (
        GetTask,
        "get_task",
        "Read a board task. 查看任务详情。",
        &[("taskId", "string", true)],
    ),
    (
        ListConversations,
        "list_conversations",
        "List accessible conversations. 列出有权访问的对话。",
        &[LIMIT],
    ),
    (
        ReadConversation,
        "read_conversation",
        "Read messages in a conversation. 阅读对话消息。",
        &[CONVERSATION, ("beforeMessageId", "string", false), LIMIT],
    ),
    (
        SearchMessages,
        "search_messages",
        "Search accessible conversation messages. 搜索有权访问的消息。",
        &[("query", "string", true), CONVERSATION, LIMIT],
    ),
    (
        ListExecutions,
        "list_executions",
        "List agent executions. 列出 Agent 执行。",
        &[CONVERSATION, ("activeOnly", "boolean", false), LIMIT],
    ),
    (
        GetExecution,
        "get_execution",
        "Read an agent execution. 查看执行详情。",
        &[("executionId", "string", true)],
    ),
    (
        ListSessions,
        "list_sessions",
        "List accessible terminal sessions. 列出终端会话。",
        &[LIMIT],
    ),
    (
        ReadSession,
        "read_session",
        "Read recent terminal output. 阅读终端输出。",
        &[("sessionId", "string", true), ("lines", "integer", false)],
    ),
    (
        ReadAgentChat,
        "read_agent_chat",
        "Read an agent session transcript. 阅读 Agent 对话记录。",
        &[
            ("sessionId", "string", true),
            ("before", "string", false),
            LIMIT,
            QUERY,
        ],
    ),
    (
        TasksOverview,
        "tasks_overview",
        "Summarize board tasks. 查看任务概况。",
        &[("tasks", "strings", false)],
    ),
    (
        ItemList,
        "item_list",
        "List items owned by your bot. 列出 Bot 的事项。",
        &[("includeClosed", "boolean", false), LIMIT],
    ),
    (
        ItemShow,
        "item_show",
        "Read an item and its activity. 查看事项和活动。",
        &[ITEM],
    ),
    (
        ItemAdd,
        "item_add",
        "Create a bot item. 新建事项。",
        &[
            ("title", "string", true),
            ("description", "string", false),
            ("doneMeans", "string", false),
            ("status", "string", false),
            ("links", "objects", false),
        ],
    ),
    (
        ItemSet,
        "item_set",
        "Update the content or state of an item. 更新事项。",
        &[
            ITEM,
            ("title", "string", false),
            ("description", "string", false),
            ("doneMeans", "string", false),
            ("status", "string", false),
            ("note", "string", false),
            ("reason", "string", false),
            ("waitReason", "string", false),
            ("comment", "string", false),
            ("ask", "object", false),
        ],
    ),
    (
        ItemComment,
        "item_comment",
        "Add an item comment. 评论事项。",
        &[ITEM, ("text", "string", true)],
    ),
    (
        ItemLink,
        "item_link",
        "Link references to an item. 添加事项关联。",
        &[ITEM, ("links", "objects", true)],
    ),
    (
        ScheduleList,
        "schedule_list",
        "List conversation schedules and recent runs. 列出定时计划和执行记录。",
        &[CONVERSATION, LIMIT],
    ),
    (
        ScheduleSave,
        "schedule_save",
        "Create or update a schedule. 保存定时计划。",
        &[
            ("id", "string", false),
            CONVERSATION,
            ("name", "string", true),
            ("prompt", "string", true),
            ("kind", "string", true),
            ("localTime", "string", false),
            ("timeZone", "string", false),
            ("intervalMinutes", "integer", false),
            ("weekdaysOnly", "boolean", false),
            ("enabled", "boolean", false),
            ("misfirePolicy", "string", false),
        ],
    ),
    (
        ScheduleToggle,
        "schedule_toggle",
        "Enable or disable a schedule. 启用或停用定时计划。",
        &[SCHEDULE, ("enabled", "boolean", true)],
    ),
    (
        ScheduleRunNow,
        "schedule_run_now",
        "Queue a manual schedule run. 请求立即执行一次。",
        &[SCHEDULE],
    ),
];

impl Tool {
    pub fn from_name(name: &str) -> Option<Self> {
        TOOLS
            .iter()
            .find(|entry| entry.1 == name)
            .map(|entry| entry.0)
    }

    pub fn name(self) -> &'static str {
        self.spec().1
    }

    pub fn read_only(self) -> bool {
        !matches!(
            self,
            ItemAdd
                | ItemSet
                | ItemComment
                | ItemLink
                | ScheduleSave
                | ScheduleToggle
                | ScheduleRunNow
        )
    }

    pub fn allowed(self, grant: &GrantPolicy) -> bool {
        let item = matches!(
            self,
            ItemList | ItemShow | ItemAdd | ItemSet | ItemComment | ItemLink
        );
        grant.scopes.contains(self.name())
            && (grant.resources.has_boundary() || grant.resources.all_resources)
            && (!grant.read_only || self.read_only())
            && (!item || grant.resources.bot_id.is_some())
            && (self != ItemAdd || grant.resources.conversation_id.is_some())
    }

    fn spec(self) -> &'static ToolSpec {
        TOOLS
            .iter()
            .find(|entry| entry.0 == self)
            .expect("all tools have a specification")
    }

    pub fn definition(self) -> Value {
        let (_, name, description, fields) = self.spec();
        let properties: serde_json::Map<String, Value> = fields
            .iter()
            .map(|&(field, ty, _)| {
                let schema = match ty {
                    "itemRef" => json!({"type": ["string", "integer"]}),
                    "strings" => {
                        json!({"type": "array", "items": {"type": "string"}, "maxItems": 30})
                    }
                    "objects" => {
                        json!({"type": "array", "items": {"type": "object"}, "maxItems": 20})
                    }
                    _ => json!({"type": ty}),
                };
                (field.to_owned(), schema)
            })
            .collect();
        let required: Vec<&str> = fields
            .iter()
            .filter(|field| field.2)
            .map(|field| field.0)
            .collect();
        json!({
            "name": name, "description": description,
            "inputSchema": {"type": "object", "properties": properties, "required": required, "additionalProperties": false},
            "annotations": {"readOnlyHint": self.read_only(), "openWorldHint": false}
        })
    }

    pub(crate) fn validate(self, args: &Value) -> CoreResult<()> {
        let args = args
            .as_object()
            .ok_or_else(|| CoreError::invalid_argument("Expected tool arguments object"))?;
        let fields = self.spec().3;
        for &(field, ty, required) in fields {
            let Some(value) = args.get(field) else {
                if required {
                    return Err(CoreError::invalid_argument(format!("Missing {field}")));
                }
                continue;
            };
            let valid = match ty {
                "string" => value.as_str().is_some_and(|s| s.len() <= 32_768),
                "integer" => value.as_i64().is_some(),
                "boolean" => value.is_boolean(),
                "itemRef" => {
                    value
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 255)
                        || value.as_u64().is_some()
                }
                "strings" => value
                    .as_array()
                    .is_some_and(|a| a.len() <= 30 && a.iter().all(Value::is_string)),
                "objects" => value
                    .as_array()
                    .is_some_and(|a| a.len() <= 20 && a.iter().all(Value::is_object)),
                "object" => value.is_object(),
                _ => false,
            };
            if !valid {
                return Err(CoreError::invalid_argument(format!("Invalid {field}")));
            }
        }
        if args
            .keys()
            .any(|key| !fields.iter().any(|field| field.0 == key))
        {
            return Err(CoreError::invalid_argument("Unexpected tool argument"));
        }
        Ok(())
    }
}

pub fn visible_tools(grant: &GrantPolicy) -> Vec<Value> {
    TOOLS
        .iter()
        .map(|entry| entry.0)
        .filter(|tool| tool.allowed(grant))
        .map(Tool::definition)
        .collect()
}
