use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{Value, json};
use url::Url;

use super::{
    http::{client, endpoint, request, validate_base},
    store::nonempty,
};

pub struct JiraClient {
    http: Client,
    site: Url,
    email: String,
    project_keys: Vec<String>,
}

pub(super) fn validate_config(site: &Url, email: &str, project_keys: &[String]) -> CoreResult<()> {
    validate_base(site)?;
    nonempty(email)?;
    if email.contains(':')
        || email.chars().any(char::is_whitespace)
        || !email
            .split_once('@')
            .is_some_and(|(user, host)| !user.is_empty() && !host.is_empty() && !host.contains('@'))
    {
        return Err(CoreError::invalid_argument("Invalid Jira account email"));
    }
    if project_keys.iter().any(|key| !valid_project_key(key)) {
        return Err(CoreError::invalid_argument("Invalid Jira project key"));
    }
    Ok(())
}

fn valid_project_key(key: &str) -> bool {
    (1..=255).contains(&key.len())
        && key.as_bytes()[0].is_ascii_alphabetic()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

impl JiraClient {
    pub fn new(site: Url, email: String, project_keys: Vec<String>) -> CoreResult<Self> {
        validate_config(&site, &email, &project_keys)?;
        Ok(Self {
            http: client()?,
            site,
            email,
            project_keys,
        })
    }

    fn request(&self, token: &str, method: Method, path: &[&str]) -> CoreResult<RequestBuilder> {
        let mut segments = vec!["rest", "api", "3"];
        segments.extend_from_slice(path);
        Ok(self
            .http
            .request(method, endpoint(&self.site, &segments)?)
            .basic_auth(&self.email, Some(token))
            .header("Accept", "application/json"))
    }

    fn project_allowed(&self, key: &str) -> bool {
        self.project_keys
            .iter()
            .any(|project| project.eq_ignore_ascii_case(key))
    }

    fn issue_allowed(&self, key: &str) -> bool {
        key.rsplit_once('-').is_some_and(|(project, number)| {
            valid_project_key(project)
                && !number.is_empty()
                && number.bytes().all(|byte| byte.is_ascii_digit())
                && self.project_allowed(project)
        })
    }

    fn issue_request(
        &self,
        token: &str,
        method: Method,
        key: &str,
        suffix: &[&str],
    ) -> CoreResult<RequestBuilder> {
        if !self.issue_allowed(key) {
            return Err(CoreError::forbidden(
                "Jira issue is outside the configured projects",
            ));
        }
        let mut path = vec!["issue", key];
        path.extend_from_slice(suffix);
        self.request(token, method, &path)
    }

    fn check_issue(&self, issue: &Value) -> CoreResult<()> {
        if !issue["key"]
            .as_str()
            .is_some_and(|key| self.issue_allowed(key))
        {
            return Err(CoreError::forbidden(
                "Jira issue is outside the configured projects",
            ));
        }
        Ok(())
    }

    pub async fn search_issues(&self, token: &str, jql: &str) -> CoreResult<Value> {
        self.search_issues_page(token, jql, None).await
    }

    /// Return a Jira search page, preserving its cursor even if all hits on this
    /// page were outside the configured projects.
    pub async fn search_issues_page(
        &self,
        token: &str,
        jql: &str,
        next_page: Option<&str>,
    ) -> CoreResult<Value> {
        if jql.trim().is_empty() {
            return Err(CoreError::invalid_argument("Jira search requires JQL"));
        }
        if self.project_keys.is_empty() {
            return Ok(json!({"issues": [], "isLast": true}));
        }
        let mut payload = json!({"jql": jql, "fields":["summary","description","status","issuetype","project"], "maxResults":50});
        if let Some(cursor) = next_page {
            payload["nextPageToken"] = json!(cursor);
        }
        let response = request(
            self.request(token, Method::POST, &["search", "jql"])?
                .json(&payload),
        )
        .await?;
        let issues: Vec<&Value> = response["issues"]
            .as_array()
            .ok_or_else(|| {
                CoreError::new(ErrorCode::ProtocolError, "Invalid Jira search response")
            })?
            .iter()
            .filter(|issue| self.check_issue(issue).is_ok())
            .collect();
        let mut page = json!({"issues": issues});
        if let Some(cursor) = response["nextPageToken"].as_str() {
            page["nextPageToken"] = json!(cursor);
        }
        if let Some(last) = response["isLast"].as_bool() {
            page["isLast"] = json!(last);
        }
        Ok(page)
    }

    pub async fn get_issue(&self, token: &str, key: &str) -> CoreResult<Value> {
        let issue = request(self.issue_request(token, Method::GET, key, &[])?).await?;
        self.check_issue(&issue)?;
        Ok(issue)
    }

    pub async fn create_issue(
        &self,
        token: &str,
        project_key: &str,
        summary: &str,
        description: &str,
        issue_type: &str,
    ) -> CoreResult<Value> {
        if !self.project_allowed(project_key) {
            return Err(CoreError::forbidden(
                "Jira project is outside the configured projects",
            ));
        }
        nonempty(summary)?;
        nonempty(issue_type)?;
        request(self.request(token, Method::POST, &["issue"])?.json(&json!({"fields": {
            "project": {"key":project_key}, "summary":summary, "description":adf(description),
            "issuetype": {"name":issue_type}
        }}))).await
    }

    pub async fn add_comment(
        &self,
        token: &str,
        key: &str,
        body: &str,
        internal_note: Option<bool>,
    ) -> CoreResult<Value> {
        if body.trim().is_empty() {
            return Err(CoreError::invalid_argument("Jira comment cannot be empty"));
        }
        let mut payload = json!({"body": adf(body)});
        if let Some(internal) = internal_note {
            payload["properties"] =
                json!([{"key":"sd.public.comment","value":{"internal":internal}}]);
        }
        self.verify_current_key(token, key).await?;
        request(
            self.issue_request(token, Method::POST, key, &["comment"])?
                .json(&payload),
        )
        .await
    }

    pub async fn list_transitions(&self, token: &str, key: &str) -> CoreResult<Value> {
        self.verify_current_key(token, key).await?;
        request(self.issue_request(token, Method::GET, key, &["transitions"])?).await
    }

    pub async fn transition_issue(
        &self,
        token: &str,
        key: &str,
        transition_id: &str,
    ) -> CoreResult<()> {
        nonempty(transition_id)?;
        self.verify_current_key(token, key).await?;
        request(
            self.issue_request(token, Method::POST, key, &["transitions"])?
                .json(&json!({"transition":{"id":transition_id}})),
        )
        .await?;
        Ok(())
    }

    async fn verify_current_key(&self, token: &str, key: &str) -> CoreResult<()> {
        // Jira resolves old keys for moved issues. Check the current project
        // before using a key for endpoints that don't return the issue itself.
        let issue = request(
            self.issue_request(token, Method::GET, key, &[])?
                .query(&[("fields", "project")]),
        )
        .await?;
        self.check_issue(&issue)
    }
}

fn adf(text: &str) -> Value {
    let paragraphs: Vec<_> = text
        .split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.is_empty() {
                json!({"type":"paragraph","content":[]})
            } else {
                json!({"type":"paragraph","content":[{"type":"text","text":line}]})
            }
        })
        .collect();
    json!({"version":1,"type":"doc","content":paragraphs})
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, body::to_bytes, extract::Request, response::IntoResponse};
    use serde_json::json;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn uses_jira_v3_routes_and_wire_formats() {
        let router = Router::new().fallback(|request: Request| async move {
            let (parts, body) = request.into_parts();
            assert_eq!(parts.headers["authorization"], "Basic dUBleGFtcGxlLnRlc3Q6dG9rZW4=");
            let bytes = to_bytes(body, 16384).await.unwrap();
            let payload: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let response = match (parts.method.as_str(), parts.uri.path()) {
                ("POST", "/rest/api/3/search/jql") => {
                    assert_eq!(payload["jql"], "summary ~ \"a+b \\\"你好\\\"\" ORDER BY key");
                    assert_eq!(payload["nextPageToken"], "next");
                    json!({"issues":[{"key":"APP-1"},{"key":"OTHER-2"}],"nextPageToken":"later","isLast":false})
                }
                ("GET", "/rest/api/3/issue/APP-1") => json!({"key":"APP-1"}),
                ("GET", "/rest/api/3/issue/APP-2") => json!({"key":"OTHER-1"}),
                ("POST", "/rest/api/3/issue") => {
                    assert_eq!(payload["fields"]["description"], adf("first\n\nsecond"));
                    assert_eq!(payload["fields"]["issuetype"]["name"], "Task");
                    json!({"key":"APP-3"})
                }
                ("POST", "/rest/api/3/issue/APP-1/comment") => {
                    assert_eq!(payload["properties"], json!([{"key":"sd.public.comment","value":{"internal":true}}]));
                    assert_eq!(payload["body"], json!({"version":1,"type":"doc","content":[
                        {"type":"paragraph","content":[{"type":"text","text":"internal\u{0020}note"}]}
                    ]}));
                    json!({"id":"7"})
                }
                ("GET", "/rest/api/3/issue/APP-1/transitions") => json!({"transitions":[{"id":"31"}]}),
                ("POST", "/rest/api/3/issue/APP-1/transitions") => {
                    assert_eq!(payload, json!({"transition":{"id":"31"}}));
                    return axum::http::StatusCode::NO_CONTENT.into_response();
                }
                _ => panic!("unexpected request {parts:?}"),
            };
            axum::Json(response).into_response()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut jira = JiraClient::new(
            "https://jira.example.test".parse().unwrap(),
            "u@example.test".into(),
            vec!["APP".into()],
        )
        .unwrap();
        jira.site = format!("http://{address}").parse().unwrap();
        let page = jira
            .search_issues_page(
                "token",
                "summary ~ \"a+b \\\"你好\\\"\" ORDER BY key",
                Some("next"),
            )
            .await
            .unwrap();
        assert_eq!(
            page,
            json!({"issues":[{"key":"APP-1"}],"nextPageToken":"later","isLast":false})
        );
        assert_eq!(
            jira.get_issue("token", "APP-1").await.unwrap()["key"],
            "APP-1"
        );
        assert!(jira.get_issue("token", "OTHER-1").await.is_err());
        assert!(
            jira.add_comment("token", "APP-2", "never posted", Some(true))
                .await
                .is_err()
        );
        assert_eq!(
            jira.create_issue(
                "token",
                "APP",
                "Implement feature",
                "first\n\nsecond",
                "Task"
            )
            .await
            .unwrap()["key"],
            "APP-3"
        );
        assert_eq!(
            jira.add_comment("token", "APP-1", "internal note", Some(true))
                .await
                .unwrap()["id"],
            "7"
        );
        assert_eq!(
            jira.list_transitions("token", "APP-1").await.unwrap()["transitions"][0]["id"],
            "31"
        );
        jira.transition_issue("token", "APP-1", "31").await.unwrap();
        server.abort();
    }

    #[test]
    fn accepts_https_sites_without_embedded_credentials() {
        for (site, expected) in [
            ("https://team.atlassian.net", true),
            ("https://jira.example.test/jira", true),
            ("http://team.atlassian.net", false),
            ("https://user:password@team.atlassian.net", false),
            ("https://team.atlassian.net/?token=secret", false),
        ] {
            assert_eq!(
                validate_config(&site.parse().unwrap(), "u@example.test", &["APP".into()]).is_ok(),
                expected
            );
        }
    }
}
