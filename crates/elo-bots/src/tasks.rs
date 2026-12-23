use std::collections::HashSet;

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::require_text;

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskPriority {
    Low,
    #[default]
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraft {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub completed: bool,
    #[serde(default = "plan")]
    pub stage: String,
    #[serde(default)]
    pub priority: TaskPriority,
    #[serde(default)]
    pub checklist: Vec<ChecklistItem>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

fn plan() -> String {
    "plan".into()
}

impl TaskDraft {
    pub fn validate(&self) -> CoreResult<()> {
        require_text(&self.title, "Task title", 2000)?;
        require_text(&self.stage, "Task stage", 200)?;
        if self.checklist.len() > 200 {
            return Err(CoreError::invalid_argument("Task checklist is too long"));
        }
        let mut ids = HashSet::new();
        for item in &self.checklist {
            require_text(&item.id, "Checklist item ID", 200)?;
            require_text(&item.title, "Checklist item title", 2000)?;
            if !ids.insert(&item.id) {
                return Err(CoreError::invalid_argument("Repeated checklist item ID"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    #[serde(flatten)]
    pub draft: TaskDraft,
    pub created_at: String,
    pub updated_at: String,
    pub revision: u64,
}

impl TaskRecord {
    /// A content revision equivalent to TaskStore's display-edit token.
    pub fn edit_revision(&self) -> CoreResult<String> {
        let draft = &self.draft;
        let items: Vec<_> = draft
            .checklist
            .iter()
            .map(|item| (&item.id, &item.title, item.done))
            .collect();
        let value = serde_json::to_vec(&(
            &self.id,
            &self.created_at,
            &self.updated_at,
            &draft.title,
            draft.description.as_deref().unwrap_or(""),
            draft.repo.as_deref().unwrap_or(""),
            draft.completed,
            draft.priority,
            &draft.stage,
            draft.session_id.as_deref().unwrap_or(""),
            items,
        ))
        .map_err(|error| CoreError::internal(error.to_string()))?;
        Ok(hex::encode(Sha256::digest(value)))
    }
}
