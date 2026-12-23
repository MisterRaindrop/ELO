//! Resource descriptors and authorization for calls originating in MCP Apps.

use std::collections::HashSet;

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Deserializer, Serialize, de};

pub const MCP_APP_MIME_TYPE: &str = "application/vnd.mcp.app+html";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAppResource {
    pub id: String,
    pub server_name: String,
    pub tool_name: String,
    #[serde(deserialize_with = "deserialize_resource_uri")]
    pub resource_uri: String,
    pub title: String,
    pub html: String,
    #[serde(default)]
    pub declared_read_only_tools: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

pub fn validate_mcp_app_resource_uri(uri: &str) -> CoreResult<()> {
    let invalid = || CoreError::invalid_argument("Expected a valid ui:// MCP App resource URI");
    let location = uri.strip_prefix("ui://").ok_or_else(invalid)?;
    let authority = location.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || !authority
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte))
        || !uri
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~-:/?#[]@!$&'()*+,;=%".contains(&byte))
    {
        return Err(invalid());
    }
    for (index, _) in uri.match_indices('%') {
        if !uri
            .as_bytes()
            .get(index + 1..index + 3)
            .is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn deserialize_resource_uri<'de, D: Deserializer<'de>>(decoder: D) -> Result<String, D::Error> {
    let uri = String::deserialize(decoder)?;
    validate_mcp_app_resource_uri(&uri).map_err(de::Error::custom)?;
    Ok(uri)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpAppAction<'a> {
    Resize,
    CallTool { tool_name: &'a str },
    PostMessage,
    OpenLink,
    SaveFile,
}

/// Construct from host-verified tools for one connected MCP server.
#[derive(Debug, Clone)]
pub struct McpAppApprovalPolicy {
    server_name: String,
    read_only_tools: HashSet<String>,
}

impl McpAppApprovalPolicy {
    pub fn new(
        server_name: impl Into<String>,
        read_only_tools: impl IntoIterator<Item = String>,
    ) -> Self {
        Self {
            server_name: server_name.into(),
            read_only_tools: read_only_tools.into_iter().collect(),
        }
    }

    pub fn requires_approval(&self, action: McpAppAction<'_>) -> bool {
        match action {
            McpAppAction::Resize => false,
            McpAppAction::CallTool { tool_name } => !self.read_only_tools.contains(tool_name),
            McpAppAction::PostMessage | McpAppAction::OpenLink | McpAppAction::SaveFile => true,
        }
    }

    /// Check before dispatching to the server bound to the app. The caller
    /// supplies the server identity from the connection and approval from the host UI.
    pub fn authorize_tool_call(
        &self,
        resource: &McpAppResource,
        tool_name: &str,
        user_approved: bool,
    ) -> CoreResult<()> {
        validate_mcp_app_resource_uri(&resource.resource_uri)?;
        if self.server_name.is_empty() || resource.server_name != self.server_name {
            return Err(CoreError::forbidden("MCP App belongs to another server"));
        }
        if tool_name.trim().is_empty() || tool_name.chars().any(char::is_control) {
            return Err(CoreError::invalid_argument("Invalid MCP App tool name"));
        }
        if self.requires_approval(McpAppAction::CallTool { tool_name }) && !user_approved {
            return Err(CoreError::forbidden(
                "MCP App tool call requires user approval",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use elo_protocol::error::ErrorCode;
    use serde_json::json;

    fn resource() -> McpAppResource {
        serde_json::from_value(json!({
            "id": "app", "serverName": "weather", "toolName": "dashboard",
            "resourceUri": "ui://weather/forecast.html",
            "title": "Weather", "html": "<p>Weather</p>",
            "declaredReadOnlyTools": ["get_weather", "change_settings"],
            "height": 300,
        }))
        .unwrap()
    }

    #[test]
    fn checks_resource_uri_on_ingress() {
        let resource = resource();
        let mut json = serde_json::to_value(resource).unwrap();
        for uri in [
            "ui://weather",
            "ui://test_app/view%20one.html?tab=2#forecast",
        ] {
            json["resourceUri"] = json!(uri);
            assert!(serde_json::from_value::<McpAppResource>(json.clone()).is_ok());
        }
        for uri in [
            "https://weather/view",
            "ui://",
            "ui://?tab=2",
            "ui://../bad path",
            "ui://weather\\evil",
            "ui://user@weather",
            "ui://weather:1234",
            "ui://weather/view%2x",
            "ui://weather/line\nbreak",
        ] {
            json["resourceUri"] = json!(uri);
            assert!(
                serde_json::from_value::<McpAppResource>(json.clone()).is_err(),
                "{uri}"
            );
        }
    }

    #[test]
    fn uses_trusted_tool_policy_and_checks_server_even_with_approval() {
        let mut resource = resource();
        let policy = McpAppApprovalPolicy::new("weather", ["get_weather".into()]);
        assert!(
            policy
                .authorize_tool_call(&resource, "get_weather", false)
                .is_ok()
        );
        assert_eq!(
            policy
                .authorize_tool_call(&resource, "change_settings", false)
                .unwrap_err()
                .code,
            ErrorCode::Forbidden,
        );
        assert!(
            policy
                .authorize_tool_call(&resource, "change_settings", true)
                .is_ok()
        );
        assert!(policy.authorize_tool_call(&resource, "", true).is_err());

        resource.server_name = "other".into();
        assert_eq!(
            policy
                .authorize_tool_call(&resource, "get_weather", true)
                .unwrap_err()
                .code,
            ErrorCode::Forbidden,
        );
        resource.server_name = "weather".into();
        resource.resource_uri = "file:///view".into();
        assert!(
            policy
                .authorize_tool_call(&resource, "get_weather", true)
                .is_err()
        );
    }

    #[test]
    fn side_effects_always_require_approval() {
        let policy = McpAppApprovalPolicy::new("weather", []);
        assert!(!policy.requires_approval(McpAppAction::Resize));
        assert!(policy.requires_approval(McpAppAction::PostMessage));
        assert!(policy.requires_approval(McpAppAction::OpenLink));
        assert!(policy.requires_approval(McpAppAction::SaveFile));
    }
}
